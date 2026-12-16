#!/usr/bin/env node
// _更新估值.mjs —— 更新 `历史数据/沪深300估值-蛋卷.json`（v7.7 起为**决策主口径**，与 _回测.mjs 同源）
// 用法：node _更新估值.mjs [--dry]
// 口径：蛋卷 index_eva 官方周频全序列（pb_history / pe_history，day=all）；
//       合并规则＝按日期取并集，同日以接口值覆盖；本地独有日期（早期手工补点）保留。
//       本脚本幂等：无新点时不改文件。写入前逐项校验「同日数值是否被厂商重算」，有差异则拒绝写入。
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = process.env.A_STOCK_DIR
  ? (process.env.A_STOCK_DIR.endsWith('/') ? process.env.A_STOCK_DIR : process.env.A_STOCK_DIR + '/')
  : path.dirname(fileURLToPath(import.meta.url)) + '/';
const F = DIR + '历史数据/沪深300估值-蛋卷.json';
const DRY = process.argv.slice(2).includes('--dry');
const H = { Referer: 'https://danjuanfunds.com/', 'User-Agent': 'Mozilla/5.0' };
// 日期下限：蛋卷 pb_history/pe_history 的 2016 早期日期会**随查询日滚动**（如 12-08 查得 2016-12-08/13、
// 12-09 查得 2016-12-09/14），数值也随之后移 → 属幽灵点，不得并入本地序列（会污染历史分位）。
// 厂商点一律只接受 ≥ 2025-01-01；本地已有的 2016 起真实历史点由合并逻辑原样保留。
const MIN_D = '2025-01-01';

const get = url => new Promise((res, rej) => {
  const req = https.get(url, { headers: H }, r => {
    const b = []; r.on('data', d => b.push(d));
    r.on('end', () => { const s = Buffer.concat(b).toString('utf8'); try { res(JSON.parse(s)); } catch (e) { rej(new Error('parse: ' + s.slice(0, 120))); } });
  });
  req.setTimeout(20000, () => { req.destroy(); rej(new Error('timeout')); });
  req.on('error', rej);
});
// ts(UTC 毫秒) → 北京时间 YYYY-MM-DD
const d8 = ts => new Date(ts + 8 * 3600e3).toISOString().slice(0, 10);
const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });

const local = JSON.parse(fs.readFileSync(F, 'utf8'));
const lpb = new Map((local.pb || []).map(x => [x.d, +x.pb]));
const lpe = new Map((local.pe || []).map(x => [x.d, +x.pe]));

const fetchSeries = async (kind) => {
  const j = await get(`https://danjuanfunds.com/djapi/index_eva/${kind}_history/SH000300?day=all`);
  const arr = j?.data?.[`index_eva_${kind}_growths`];
  if (!Array.isArray(arr) || !arr.length) throw new Error(`${kind} 序列为空：` + JSON.stringify(j).slice(0, 200));
  const all = arr.map(x => ({ d: d8(x.ts), v: +x[kind] })).filter(x => x.d && Number.isFinite(x.v) && x.d <= today);
  const ghost = all.filter(x => x.d < MIN_D).map(x => x.d);
  if (ghost.length) console.log(`  跳过 ${kind.toUpperCase()} 早于 ${MIN_D} 的厂商点 ${ghost.length} 个（首几个 ${ghost.slice(0, 4).join('、')}…，含随查询日滚动的幽灵点；拒绝写入）`);
  return all.filter(x => x.d >= MIN_D);
};

let pbApi, peApi;
try {
  pbApi = await fetchSeries('pb');
  peApi = await fetchSeries('pe');
} catch (e) {
  // 不允许静默、也不抛堆栈：明确告知原因并保持文件不变（退出码 1）
  console.error(`✗ 拉取蛋卷估值序列失败：${e.message}`);
  console.error(`  本地序列保持原样（末点 ${local.pb?.[local.pb.length - 1]?.d ?? '—'}）。下一步：检查 danjuanfunds.com 可达性后重跑；若本地末点距今 >21 天，引擎会在摘要告警（pbLocalStale），不退回蛋卷口径，须尽快重跑本脚本。`);
  process.exit(1);
}

// 厂商重算校验：同日数值必须一致，否则说明历史被回改 → 拒绝写入（会破坏回测可复现性）
const drift = [];
for (const x of pbApi) if (lpb.has(x.d) && Math.abs(lpb.get(x.d) - x.v) > 1e-4) drift.push(`PB ${x.d}: 本地 ${lpb.get(x.d)} → 接口 ${x.v}`);
for (const x of peApi) if (lpe.has(x.d) && Math.abs(lpe.get(x.d) - x.v) > 1e-3) drift.push(`PE ${x.d}: 本地 ${lpe.get(x.d)} → 接口 ${x.v}`);
if (drift.length) {
  console.error(`✗ 检测到厂商重算历史（${drift.length} 处），拒绝写入：\n  ` + drift.slice(0, 10).join('\n  '));
  console.error('  处理方式：人工核对后决定是否接受（接受将改变历史分位与回测结果），不接受则保持现状。');
  process.exit(1);
}

const merge = (lmap, api, key) => {
  const m = new Map(lmap);
  let added = 0;
  for (const x of api) { if (!m.has(x.d)) { m.set(x.d, x.v); added++; } }
  const arr = [...m.entries()].sort((a, b) => a[0] < b[0] ? -1 : 1).map(([d, v]) => ({ d, [key]: v }));
  return { arr, added };
};
const mpb = merge(lpb, pbApi, 'pb');
const mpe = merge(lpe, peApi, 'pe');
const newDated = [...new Set([...mpb.arr, ...mpe.arr].filter(x => !lpb.has(x.d) && !lpe.has(x.d)).map(x => x.d))].sort();
const nNew = Math.max(mpb.added, mpe.added);

if (!nNew) {
  console.log(`已是最新：PB ${mpb.arr.length} 点 / PE ${mpe.arr.length} 点，末点 ${mpb.arr[mpb.arr.length - 1].d}（无新增，文件未改）`);
  process.exit(0);
}

const pctOf = (arr) => { const c = arr[arr.length - 1].pb; return +(arr.filter(x => x.pb < c).length / arr.length * 100).toFixed(1); };
const before = pctOf(local.pb), after = pctOf(mpb.arr);

console.log(`新增 ${nNew} 个交易日：${newDated.join('、')}`);
console.log(`PB 末点 ${local.pb[local.pb.length - 1].d} ${local.pb[local.pb.length - 1].pb} → ${mpb.arr[mpb.arr.length - 1].d} ${mpb.arr[mpb.arr.length - 1].pb}`);
console.log(`全序列分位 ${before}% → ${after}%（点数 ${local.pb.length} → ${mpb.arr.length}）`);

if (DRY) { console.log('--dry：未写入'); process.exit(0); }

local.pb = mpb.arr;
local.pe = mpe.arr;
local.meta = Object.assign({}, local.meta, {
  说明: `蛋卷 index_eva 全序列（周频，2016-11 起）；pb_percentile 由序列本地计算，非官方口径；厂商点只接收 ≥${MIN_D}（2016 早期日期随查询日滚动，属幽灵点，已剔除）`,
  n: mpb.arr.length,
  last: mpb.arr[mpb.arr.length - 1].d,
  updated: today,
  维护: `由 \`_更新估值.mjs\` 拉取并合并（同日以接口覆盖、本地独有早期点保留、厂商点日期下限 ${MIN_D}）；v7.7 起为决策主口径`,
});
fs.writeFileSync(F, JSON.stringify(local));   // 保持原文件的单行紧凑格式，避免 diff 噪声
console.log(`✓ 已写入 ${F}`);
