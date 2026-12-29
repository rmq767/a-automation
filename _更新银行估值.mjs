#!/usr/bin/env node
// _更新银行估值.mjs —— 更新 `历史数据/银行红利低波估值.json` 并回写 `_参数.json` 的 strategy.bankValuation 快照（低波批次分档）
// 用法：node _更新银行估值.mjs [--dry]
// 口径：蛋卷 index_eva 官方周频全序列（pb_history / pe_history，day=all；与 沪深300估值-蛋卷.json 同接口同源）
//       - 中证银行 SZ399986：PB 近 5 年分位（pbPctFen5y）、股息率（detail.yeild）
//       - 红利低波 CSIH30269：PB 近 10 年分位（lowVolPbPctFen10y）
//       - 512890 距 250 日高点回撤：读本地 `历史数据/日K-512890-长历史.json` 自算（正数＝回撤幅度）
//       分位公式与引擎/回测一致：窗口内 < 当前值 的点数 / 窗口点数（窗口＝末点向前 N 年的全部周频点）
// 合并规则：按日期取并集，同日以接口值覆盖；同日数值若与本地不一致（厂商重算）则拒绝写入。
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = process.env.A_STOCK_DIR
  ? (process.env.A_STOCK_DIR.endsWith('/') ? process.env.A_STOCK_DIR : process.env.A_STOCK_DIR + '/')
  : path.dirname(fileURLToPath(import.meta.url)) + '/';
const F = DIR + '历史数据/银行红利低波估值.json';
const PF = DIR + '_参数.json';
const KF = DIR + '历史数据/日K-512890-长历史.json';
const DRY = process.argv.slice(2).includes('--dry');
const H = { Referer: 'https://danjuanfunds.com/', 'User-Agent': 'Mozilla/5.0' };
const IDX = [['SZ399986', '中证银行'], ['CSIH30269', '红利低波']];

const get = url => new Promise((res, rej) => {
  const req = https.get(url, { headers: H }, r => {
    const b = []; r.on('data', d => b.push(d));
    r.on('end', () => { const s = Buffer.concat(b).toString('utf8'); try { res(JSON.parse(s)); } catch (e) { rej(new Error('parse: ' + s.slice(0, 120))); } });
  });
  req.setTimeout(20000, () => { req.destroy(); rej(new Error('timeout')); });
  req.on('error', rej);
});
const d8 = ts => new Date(ts + 8 * 3600e3).toISOString().slice(0, 10);
const today = new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }).slice(0, 10);

const local = JSON.parse(fs.readFileSync(F, 'utf8'));
const cfg = JSON.parse(fs.readFileSync(PF, 'utf8'));

// 1) 拉取并合并两只指数估值序列
let added = 0;
const drift = [];
for (const [code] of IDX) {
  for (const kind of ['pb', 'pe']) {
    let j;
    try {
      j = await get(`https://danjuanfunds.com/djapi/index_eva/${kind}_history/${code}?day=all`);
    } catch (e) {
      console.error(`✗ 拉取 ${code} ${kind} 失败：${e.message}；文件与快照保持原样（退出码 1）`);
      process.exit(1);
    }
    const arr = (j?.data?.[`index_eva_${kind}_growths`] || [])
      .map(x => ({ d: d8(x.ts), [kind]: +x[kind] }))
      .filter(x => x.d && x.d <= today && Number.isFinite(x[kind]));
    if (!arr.length) { console.error(`✗ ${code} ${kind} 序列为空，保持原样`); process.exit(1); }
    const lm = new Map((local[code]?.[kind] || []).map(x => [x.d, +x[kind]]));
    for (const x of arr) {
      if (lm.has(x.d) && Math.abs(lm.get(x.d) - x[kind]) > (kind === 'pb' ? 1e-4 : 1e-3)) drift.push(`${code} ${kind} ${x.d}: 本地 ${lm.get(x.d)} → 接口 ${x[kind]}`);
      if (!lm.has(x.d)) { lm.set(x.d, x[kind]); added++; }
    }
    local[code] = local[code] || { name: IDX.find(i => i[0] === code)[1] };
    local[code][kind] = [...lm.entries()].sort((a, b) => a[0] < b[0] ? -1 : 1).map(([d, v]) => ({ d, [kind]: v }));
  }
}
if (drift.length) {
  console.error(`✗ 检测到厂商重算历史（${drift.length} 处），拒绝写入：\n  ` + drift.slice(0, 10).join('\n  '));
  process.exit(1);
}

// 2) 本地复算分位与 512890 回撤
const pctWin = (arr, years) => {
  const last = arr[arr.length - 1];
  const cut = `${+last.d.slice(0, 4) - years}${last.d.slice(4)}`;
  const w = arr.filter(x => x.d >= cut).map(x => x.pb);
  const cur = last.pb;
  return { pct: +(w.filter(v => v < cur).length / w.length * 100).toFixed(1), n: w.length, cur, last: last.d };
};
const bank5 = pctWin(local.SZ399986.pb, 5);
const low10 = pctWin(local.CSIH30269.pb, 10);
let divYield = null;
try {
  const det = await get('https://danjuanfunds.com/djapi/index_eva/detail/SZ399986');
  if (Number.isFinite(+det?.data?.yeild)) divYield = +(+det.data.yeild * 100).toFixed(2);
} catch (e) { console.error(`⚠️ 股息率拉取失败（保留原值）：${e.message}`); }

const kd = JSON.parse(fs.readFileSync(KF, 'utf8')).data;
const rec = kd.slice(-250);
const hi = Math.max(...rec.map(x => x.c));
const dd512890 = +Math.abs((rec[rec.length - 1].c - hi) / hi).toFixed(4);   // 正数＝距高点回撤幅度（与原快照 0.0165 同号约定）

const snap = {
  pbPctFen5y: +(bank5.pct / 100).toFixed(3),
  divYieldPct: divYield ?? cfg.strategy?.bankValuation?.divYieldPct ?? null,
  lowVolPbPctFen10y: +(low10.pct / 100).toFixed(3),
  ref512890DrawdownFromHigh250d: dd512890,
  asOf: bank5.last,
  source: `蛋卷 index_eva 周频序列本地复算 ${today}（中证银行 PB 近5年分位 ${bank5.pct}%、股息率 ${divYield ?? '—'}%；红利低波 PB 近10年分位 ${low10.pct}%）；512890 距 250 日高点 -${(dd512890 * 100).toFixed(2)}%（本地长历史日K，高点 ${hi}）`,
};
const dsLast = local.SZ399986.pb[local.SZ399986.pb.length - 1].d;
const sameSnap = JSON.stringify(cfg.strategy?.bankValuation || {}) === JSON.stringify(snap);

local.meta = Object.assign({}, local.meta, { updated: today });
console.log(`估值序列：新增 ${added} 个点｜中证银行 PB ${bank5.cur}（5年分位 ${bank5.pct}%，n=${bank5.n}）｜红利低波 PB ${low10.cur}（10年分位 ${low10.pct}%，n=${low10.n}）｜512890 250日回撤 -${(dd512890 * 100).toFixed(2)}%（高点 ${hi}）｜末点 ${dsLast}`);
if (!added && sameSnap) { console.log('已是最新：文件与快照均无变化（未改任何文件）'); process.exit(0); }
if (DRY) { console.log('--dry：未写入'); console.log(JSON.stringify(snap, null, 2)); process.exit(0); }

local.meta.维护 = local.meta.维护 || '由 `_更新银行估值.mjs` 拉取合并（同日以接口覆盖）并回写 _参数.json strategy.bankValuation 快照';
fs.writeFileSync(F, JSON.stringify(local));
cfg.strategy.bankValuation = snap;
fs.writeFileSync(PF, JSON.stringify(cfg, null, 2) + '\n');
console.log('✓ 已写入', F, '与', PF);
console.log(JSON.stringify(snap, null, 2));
