// _盘中引擎.mjs v1.3 —— A股日报 盘中/盘后常驻取数+计算引擎
// 用法：node _盘中引擎.mjs            并行取数 + 全部计算 → 输出 .tmp_calc.json + 人读摘要（净值 3 页＝60 点，盘中快）
//       node _盘中引擎.mjs --no-board  跳过行业/概念资金流榜
//       node _盘中引擎.mjs --navfull   盘后专用：净值串行补翻到 14 页＝280 点（满足 自动化指令.md §1.4「≥250 个净值点」；东财 f10 会限流，故串行+间隔，约 +60s）
// 主源：东财 push2/push2his；**任一环节失败自动切腾讯 qt.gtimg.cn / web.ifzq.gtimg.cn（GBK 数字字段可直接解析）**。
// 板块 f62 无腾讯等价口径 → 失败即标「未获取到（Q4 资金门无法验证）」，不得用近似值冒充。
// 份额/名称一律从 持仓档案.md 解析；「在途/近期委托台账」自动转成屏蔽名单，防止同标的重复动作。
// v1.2（2026-11-04 审计落地）：① 新增 --navfull；② 新增相关矩阵输出（知识库 02 §7 自 2026-10-15 起的建议，纯本地计算零新增请求）。
// v1.3（2026-11-05 20:00 版修洞，**未改任何阈值与公式**）：`[回撤]` 行原把「近 30 交易日窗口内最差（谷值）」打在行首并用作 >10% 只减不加的判据，
//   而报告的头条数与 `[撤销线]`（peak×0.9）用的都是**今日读数** → 两套口径混用会把谷值 −19.07% 抄成当日回撤；现行首＝今日读数、谷值单列并标注禁止抄录，判据改用今日读数，另加 22 交易日对照口径的今日读数 dd22cur。
// 退出码：0 正常｜3 行情两源均失败（报告只能写「未能取到实时行情」，禁止给买卖动作）
import https from 'node:https';
import fs from 'node:fs';

const DIR = 'D:/A股日报/';
// v1.6：阈值/档位/上限/参照映射/兜底β 一律读 _参数.json（单一事实源），引擎内不再写死
const CFG = JSON.parse(fs.readFileSync(DIR + '_参数.json', 'utf8'));
const NO_BOARD = process.argv.slice(2).includes('--no-board');
const NAV_FULL = process.argv.slice(2).includes('--navfull');
const NAV_PAGES = NAV_FULL ? 14 : 3;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const INTRADAY_MODE = () => process.env.INTRADAY === '1';
const T0 = Date.now();
const hhmmss = (d = new Date()) => d.toLocaleTimeString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' });

// ---------- 1. 解析档案 ----------
const arch = fs.readFileSync(DIR + '持仓档案.md', 'utf8');
const holdings = [];
for (const line of arch.split('\n')) {
  const m = line.match(/^\|\s*([^|]+?)\s*\|\s*(\d{6})\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)\s*\|/);
  if (m) holdings.push({ name: m[1].trim(), code: m[2], invest: +m[3], cost: +m[4], shares: +m[5] });
}
if (!holdings.length) { console.error('FATAL: 无法从 持仓档案.md 解析持仓表'); process.exit(2); }
const grab = re => { const m = arch.match(re); return m ? +m[1] : null; };
const CASH = grab(/可用现金\s*\|\s*([\d.]+)/);
const BULLET_CAP = grab(/可动用子弹上限\s*\|\s*([\d.]+)/) ?? CASH;
if (!CASH) { console.error('FATAL: 无法从 持仓档案.md 解析「可用现金」'); process.exit(2); }   // 不再静默兜底 170000

// 台账：| 日期 | 代码 | 方向 | 成交口径 | 金额 | 状态 | 下一笔同标的最早日期 |
const ledger = [];
{
  const i = arch.indexOf('在途/近期委托台账');
  const j = arch.indexOf('\n## ', i);
  if (i > -1) for (const line of arch.slice(i, j > i ? j : i + 12000).split('\n')) {
    const c = line.split('|').map(x => x.trim());
    const d1 = (c[1] || '').replace(/\*/g, ''), d2 = (c[2] || '').replace(/\*/g, '');
    if (c.length >= 8 && /^\d{4}-\d{2}-\d{2}$/.test(d1) && /^\d{6}$/.test(d2))
      ledger.push({ date: d1, code: d2, action: c[3], size: c[4], amount: c[5], status: c[6], next: c[7] });
  }
}

// ---------- 2. 常量 ----------
const TH = CFG.thresholds;
const TECH = CFG.techCodes;
const refOf = CFG.refOf;
const FB = CFG.fallbackBeta;
const MK_SEC = CFG.observe.mkSec;
const K_EM = CFG.observe.kline;
const K_TX = K_EM.map(em => (MK_SEC.find(m => m.em === em) || {}).tx).filter(Boolean);
const BK = CFG.observe.board;   // BK0434（煤炭）已在 参数.observe.boardDisabled 停用，不再占位请求

// ---------- 3. 取数工具 ----------
function get(url, h, isBuf) {
  return new Promise(r => {
    let done = false;
    const req = https.get(url, { headers: Object.assign({ 'User-Agent': 'Mozilla/5.0' }, h || {}) }, res => {
      const b = []; res.on('data', d => b.push(d));
      res.on('end', () => { done = true; r({ status: res.statusCode, body: Buffer.concat(b).toString(isBuf ? 'latin1' : 'utf8') }); });
    });
    req.setTimeout(7000, () => { if (!done) { req.destroy(); r({ status: 0, error: 'timeout' }); } });
    req.on('error', e => { if (!done) r({ status: 0, error: e.message }); });
  });
}
async function jget(url, h, tries = 3) {
  let err = '';
  for (let i = 0; i < tries; i++) {
    const r = await get(url, h);
    if (r.status === 200 && r.body && r.body.length > 30) { try { return { d: JSON.parse(r.body), err: null }; } catch (e) { err = 'parse'; } } else err = r.error || 'http' + r.status;
    await new Promise(x => setTimeout(x, 400 * (i + 1)));
  }
  return { d: null, err };
}
const MK = { Referer: 'https://data.eastmoney.com/' };
const FU = { Referer: 'https://fundf10.eastmoney.com/' };

// 腾讯实时：[1]名 [2]码 [3]现价 [4]昨收 [31]涨跌 [32]涨跌% [33]高 [34]低 [37]成交额(万元) [38]换手
async function txQuotes(codes) {
  const r = await get('https://qt.gtimg.cn/q=' + codes.join(','), { Referer: 'https://gu.qq.com/' }, true);
  if (r.status !== 200 || !r.body || !r.body.includes('~')) return null;
  const out = {};
  for (const line of r.body.split(';')) {
    const m = line.match(/v_(\w+)="(.*)"/); if (!m) continue;
    const f = m[2].split('~'); if (f.length < 40) continue;
    out[m[1]] = { name: f[1], code: f[2], price: +f[3], prevClose: +f[4], chg: +f[31], chgPct: +f[32], high: +f[33], low: +f[34], amountYuan: +f[37] * 1e4, turnover: +f[38], vol: +f[6], ts: f[30] };
  }
  return Object.keys(out).length ? out : null;
}
// 腾讯前复权日K：[date, open, close, high, low, volume(手)]
// v5.6（2026-11-30）：web.ifzq.gtimg.cn 对高频请求返回 501（HTML 拦截页，引擎因此退出码 3），
// 改用同源代理 proxy.finance.qq.com（路径 /ifzqgtimg/...）并加 3 次重试；解析改 utf8。
async function txKline(code) {
  const hosts = [
    `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/fqkline/get?param=${code},day,,,280,qfq`,
    `https://ifzq.gtimg.cn/appstock/app/fqkline/get?param=${code},day,,,280,qfq`,
    `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${code},day,,,280,qfq`,
  ];
  for (let hi = 0; hi < hosts.length; hi++) {
    for (let t = 0; t < 3; t++) {
      const r = await get(hosts[hi], { Referer: 'https://gu.qq.com/' }, false);
      if (r.status === 200 && r.body && r.body.trim().startsWith('{')) {
        try {
          const j = JSON.parse(r.body);
          const arr = j.data[code].qfqday || j.data[code].day;
          if (arr && arr.length) return arr.map(x => ({ d: x[0], c: +x[2], vol: +x[5] * 100, amt: +x[2] * +x[5] * 100 }));
        } catch (e) { /* 落到下一主机 */ }
      }
      await sleep(500 * (t + 1));
    }
  }
  return null;
}

// ---------- 4. 并行取数（主源东财，全部同时发起；净值独立）----------
const jobs = {};
jobs.snapEm = jget(`https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&secids=${MK_SEC.map(x => x.em).join(',')}&fields=f12,f14,f2,f3,f6,f8,f10,f62,f137,f184,f124`, MK);
jobs.bkEm = jget(`https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&secids=${BK.map(b => '90.' + b[0]).join(',')}&fields=f12,f14,f3,f62,f184`, MK);
for (const s of K_EM) jobs['k' + s] = jget(`https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${s}&fields1=f1,f2,f3&fields2=f51,f53,f57&klt=101&fqt=1&end=20500101&lmt=280`, MK);
jobs.trend = jget('https://push2his.eastmoney.com/api/qt/stock/trends2/get?secid=1.512480&fields1=f1,f2,f3,f7&fields2=f51,f53,f55,f56&iscr=0&ndays=1', MK);
// 盘中默认取 1~3 页（60 个净值点）→ β 回归才有 ≥40 对；--navfull 时第 2 页起由下方串行补翻（防限流）
const NAV_INLINE = NAV_FULL ? 1 : NAV_PAGES;
for (const h of holdings) for (let pi = 1; pi <= NAV_INLINE; pi++) jobs[`n${h.code}${pi}`] = jget(`https://api.fund.eastmoney.com/f10/lsjz?fundCode=${h.code}&pageIndex=${pi}&pageSize=20`, FU, 4);
// §1.4 宽基定投：沪深300 估值分位（蛋卷，T-1；失败→报告中定投当日不投）
jobs.evaHs300 = jget('https://danjuanfunds.com/djapi/index_eva/detail/SH000300', { Referer: 'https://danjuanfunds.com/' });
if (!NO_BOARD) {
  jobs.i1 = jget('https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=100&po=1&np=1&fltt=2&invt=2&fid=f62&fs=m:90+t:2+f:!50&fields=f12,f14,f3,f62,f184', MK);
  jobs.i0 = jget('https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=100&po=0&np=1&fltt=2&invt=2&fid=f62&fs=m:90+t:2+f:!50&fields=f12,f14,f3,f62,f184', MK);
  jobs.c1 = jget('https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=100&po=1&np=1&fltt=2&invt=2&fid=f62&fs=m:90+t:3+f:!50&fields=f12,f14,f3,f62,f184', MK);
  jobs.c0 = jget('https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=100&po=0&np=1&fltt=2&invt=2&fid=f62&fs=m:90+t:3+f:!50&fields=f12,f14,f3,f62,f184', MK);
}
const keys = Object.keys(jobs), settled = await Promise.all(keys.map(k => jobs[k]));
const R = Object.fromEntries(keys.map((k, i) => [k, settled[i]]));

// ---------- 4b. 净值历史补翻（--navfull 专用）----------
// 盘中只取第 1 页（20 点）保证快照立即可用；盘后 --navfull 串行补翻到 14 页＝280 点。
// ⚠️ 东财 f10 对连续请求会限流（自动化指令.md §1.4）→ 禁止把 70 个请求一次性并发，必须串行 + 900ms 间隔 + 单页重试 3 次。
let navFullPages = 0;
if (NAV_FULL) {
  for (let pi = 2; pi <= NAV_PAGES; pi++) {
    let allOK = true;
    for (const h of holdings) {
      const k = `n${h.code}${pi}`;
      let got = 0;
      for (let t = 1; t <= 3; t++) {
        const rr = await jget(`https://api.fund.eastmoney.com/f10/lsjz?fundCode=${h.code}&pageIndex=${pi}&pageSize=20`, FU, 4);
        R[k] = rr;
        got = rr.d?.Data?.LSJZList?.length || 0;
        if (got > 0) break;
        await sleep(1200);
      }
      if (got === 0) { allOK = false; break; }
      navFullPages++;
      await sleep(900);
    }
    if (!allOK) break;
  }
}

// ---------- 5. 快照/日K：东财优先，失败自动切腾讯 ----------
const src = { quote: '东财push2', kline: '东财push2' };
const snap = {};   // code -> {price, chg, amount, turnover, liangbi(null), ts, name}
let secIds = {};
if (R.snapEm.d?.data?.diff) for (const x of R.snapEm.d.data.diff) { const m = MK_SEC.find(s => s.em.split('.')[1] === String(x.f12)); secIds[m ? m.em : x.f12] = x; }
else { src.quote = '腾讯(备用)'; src.kline = '东财push2'; }
if (Object.keys(secIds).length < MK_SEC.length) {
  const missTx = MK_SEC.filter(x => !secIds[x.em]).map(x => x.tx);
  if (missTx.length) {
    const tx = await txQuotes(missTx);
    if (tx) {
      src.quote = R.snapEm.d?.data?.diff ? '东财push2+腾讯补' : '腾讯(备用)';
      for (const m of MK_SEC.filter(x => !secIds[x.em])) {
        const t = tx[m.tx]; if (!t) continue;
        // 腾讯返回 GBK，latin1 解析后名称乱码 → 名称一律用本文件常量 nm（可控来源），数字字段不受编码影响
        secIds[m.em] = { f12: (m.em.split('.')[1]), f14: m.nm + '（腾讯备用源）', f2: t.price, f3: t.chgPct, f6: t.amountYuan, f8: t.turnover, f10: null, f124: null, prevClose: t.prevClose, txVol: t.vol };
      }
    }
  }
}
for (const em in secIds) snap[em.split('.')[1]] = secIds[em];

const kl = {};
for (let i = 0; i < K_EM.length; i++) {
  const s = K_EM[i], o = R['k' + s];
  if (o.d?.data?.klines) kl[s] = o.d.data.klines.map(x => { const p = x.split(','); return { d: p[0], c: +p[1], amt: +(p[2] || 0) }; });
}
if (Object.keys(kl).length < K_EM.length) {
  src.kline = Object.keys(kl).length ? '东财push2+腾讯补' : '腾讯(备用)';
  const need = K_EM.filter(s => !kl[s]).map((_, j) => K_TX[K_EM.indexOf(_)]);
  const ks = await Promise.all(need.map(c => txKline(c)));
  need.forEach((code, idx) => { if (ks[idx]) kl['1.' + code.slice(2)] = ks[idx]; });
}
if (!Object.keys(kl).length) { console.error('FATAL: 行情两源均不可达（东财 push2/push2his + 腾讯），本次不得给出任何买卖动作'); process.exit(3); }

if (R.bkEm.d?.data?.diff) for (const x of R.bkEm.d.data.diff) (secIds[x.f12] = x);
const sect = {}; for (const x of (R.bkEm.d?.data?.diff || [])) sect[x.f12] = x;
const boardOK = !!(R.bkEm.d?.data?.diff);

const today = kl['1.510300'] ? kl['1.510300'].slice(-1)[0].d : null;
const refPct = {};
for (const s in kl) { refPct[s] = {}; for (let i = 1; i < kl[s].length; i++) refPct[s][kl[s][i].d] = (kl[s][i].c / kl[s][i - 1].c - 1) * 100; }

// ---------- 5c. f62 连续性台账（机器维护；方向候选池表降为展示）----------
// 此前 Q4「连续 ≥3 日为正」靠人手抄一张 60KB 的 markdown 表 → 时点混用、漏记、乱序。
// 现由引擎逐日写 f62_history.jsonl（intraday/close 两个 session），连续性只用 close 记录计算。
const F62F = DIR + 'f62_history.jsonl';
const f62Session = process.env.INTRADAY === '1' ? 'intraday' : 'close';
let f62Hist = [];
try { f62Hist = fs.readFileSync(F62F, 'utf8').trim().split('\n').filter(Boolean).map(x => JSON.parse(x)); } catch (e) { /* 首次运行 */ }
const dayBoards = {};
for (const b of BK) { const x = sect[b[0]]; if (x && x.f62 !== undefined) dayBoards[b[0]] = { f62: x.f62, f184: x.f184, f3: x.f3 }; }
if (today && Object.keys(dayBoards).length) {
  f62Hist = f62Hist.filter(r => !(r.d === today && r.session === f62Session));
  f62Hist.push({ d: today, session: f62Session, ts: hhmmss(), boards: dayBoards });
  f62Hist = f62Hist.sort((a, b) => a.d < b.d ? -1 : 1).slice(-80);
  fs.writeFileSync(F62F, f62Hist.map(x => JSON.stringify(x)).join('\n') + '\n');
}
const closes = f62Hist.filter(r => r.session === 'close').sort((a, b) => a.d < b.d ? -1 : 1);
const last6 = closes.slice(-6);
const streakOf = (code) => { let n = 0; for (let i = closes.length - 1; i >= 0; i--) { const v = closes[i].boards?.[code]?.f62; if (v > 0) n++; else break; } return n; };
const posLast5 = (code) => last6.slice(-5).filter(r => (r.boards?.[code]?.f62 || 0) > 0).length;
const strongLast5 = (code) => last6.slice(-5).filter(r => Math.abs(r.boards?.[code]?.f184 || 0) > 0.5).length;
const f62 = {
  session: f62Session, closeDays: closes.length, lastClose: closes.length ? closes[closes.length - 1].d : null,
  todayConfirmed: closes.some(r => r.d === today),
  streak: { BK1326: streakOf('BK1326'), BK1325: streakOf('BK1325') },
  pos5: { BK1326: posLast5('BK1326'), BK1325: posLast5('BK1325') },
  strong5: { BK1326: strongLast5('BK1326'), BK1325: strongLast5('BK1325') },
  recent: last6.map(r => `${r.d}:${((r.boards?.BK1326?.f62 ?? 0) / 1e8).toFixed(1)}/${((r.boards?.BK1325?.f62 ?? 0) / 1e8).toFixed(1)}亿`)
};
f62.q4 = (f62.streak.BK1326 >= 3 && f62.strong5.BK1326 >= 2) || (f62.streak.BK1325 >= 3 && f62.strong5.BK1325 >= 2);
f62.q4Partial = !f62.q4 && (f62.streak.BK1326 >= 2 || f62.streak.BK1325 >= 2);

// ---- v1.5.3 量比自算：腾讯备用源没有 f10 字段，用「今日累计量/已交易分钟 ÷ 近5日日均量/240」补齐（近似口径，标注来源）----
function elapsedTradingMin() {
  const d = new Date(), mm = d.getHours() * 60 + d.getMinutes(), T = (h, m) => h * 60 + m;
  if (mm <= T(9, 30)) return 0;
  if (mm <= T(11, 30)) return mm - T(9, 30);
  if (mm <= T(13, 0)) return 120;
  if (mm <= T(15, 0)) return 120 + (mm - T(13, 0));
  return 240;
}
const _elMin = elapsedTradingMin();
if (_elMin > 0) {
  for (const m of MK_SEC) {
    if (!K_TX.includes(m.tx)) continue;                       // 只给 6 个判级参照算，避免多余请求
    const sn = snap[m.em.split('.')[1]];
    if (!sn || (sn.f10 !== null && sn.f10 !== undefined) || !(sn.txVol > 0)) continue;
    let bars = kl[m.em];
    if (!bars || !bars.length || bars[0].vol === undefined) { const tb = await txKline(m.tx); if (tb) bars = tb; }
    if (!bars || bars.length < 2) continue;
    const done = bars[bars.length - 1].d === today ? bars.slice(0, -1) : bars;
    if (done.length < 5) continue;
    const l5 = done.slice(-5).map(b => b.vol / 100);          // kl.vol 已 ×100，还原为手
    const avg5 = l5.reduce((a, b) => a + b, 0) / l5.length;
    if (!(avg5 > 0)) continue;
    const lb = (sn.txVol / _elMin) / (avg5 / 240);
    if (isFinite(lb) && lb > 0) sn.f10 = +lb.toFixed(2);       // 写入 f10，后续 dims.volume / 展示自动生效
  }
}

// ---------- 6. 净值与回归 ----------
const funds = {};
for (const h of holdings) {
  const rows = []; let pageFails = 0;
  for (let pi = 1; pi <= NAV_PAGES; pi++) { const l = R[`n${h.code}${pi}`]?.d?.Data?.LSJZList; if (l && l.length) rows.push(...l); else if (pi === 1 || (NAV_FULL && R[`n${h.code}${pi}`] !== undefined)) pageFails++; }
  const clean = rows.filter(x => x.FSRQ).sort((a, b) => a.FSRQ < b.FSRQ ? 1 : -1);
  funds[h.code] = { latest: clean[0] || null, seq: clean.slice().reverse(), n: clean.length, pageFails };
}
const navOK = holdings.every(h => funds[h.code].latest);
const reg = {};
for (const h of holdings) {
  const s = '1.' + refOf[h.code], pairs = [];
  for (const x of funds[h.code].seq) { if (!x.JZZZL || x.FSRQ === today) continue; if (refPct[s]?.[x.FSRQ] !== undefined) pairs.push([refPct[s][x.FSRQ], +x.JZZZL]); }
  let o = null;
  if (pairs.length >= 40) {
    const n = pairs.length, mx = pairs.reduce((a, p) => a + p[0], 0) / n, my = pairs.reduce((a, p) => a + p[1], 0) / n;
    let sxy = 0, sxx = 0, syy = 0;
    for (const [x, y] of pairs) { sxy += (x - mx) * (y - my); sxx += (x - mx) ** 2; syy += (y - my) ** 2; }
    const beta = sxy / sxx, alpha = my - beta * mx, res = pairs.map(([x, y]) => y - (alpha + beta * x));
    const sigma = Math.sqrt(res.reduce((a, r) => a + r * r, 0) / (n - 2));
    // v5.5.1：α 的 t 值（§1.4f α 闸门必需）。SE(α)=σ·√(1/n + x̄²/Sxx)，α 单位＝日涨跌 %
    const seA = sigma * Math.sqrt(1 / n + (mx * mx) / sxx);
    o = { beta, alpha, sigma, corr: sxy / Math.sqrt(sxx * syy), n, tAlpha: seA > 0 ? +(alpha / seA).toFixed(2) : null };
  }
  reg[h.code] = { ...(o || FB[h.code]), n: pairs.length, usedFb: !o, drift: o ? +Math.abs(o.beta - FB[h.code].beta).toFixed(3) : null };
}

// ---------- 7. 推算净值与仓位 ----------
const V = {}; let E = 0, Tech = 0, Elo = 0, Ehi = 0;
for (const h of holdings) {
  const f = funds[h.code]; if (!f.latest) { V[h.code] = { name: h.name, error: '净值未获取到' }; continue; }
  const emRef = '1.' + refOf[h.code], s = snap[emRef.split('.')[1]];
  const base = +f.latest.DWJZ, chg = s && s.f3 != null ? +s.f3 : null;
  const r = reg[h.code], coef = (r.drift !== null && r.drift > 0.15) ? FB[h.code] : r;
  let est = base, lo = base, hi = base;
  // 当日真实净值已发布（FSRQ = 复盘日）→ 不得再用 β 推算覆盖（§E-4：取到真实净值必须替换估算值）
  const isReal = f.latest.FSRQ === today;
  if (chg !== null && !isReal) { const pred = coef.alpha + coef.beta * chg; est = base * (1 + pred / 100); lo = base * (1 + (pred - coef.sigma) / 100); hi = base * (1 + (pred + coef.sigma) / 100); }
  const val = h.shares * est; E += val; Elo += h.shares * lo; Ehi += h.shares * hi;
  if (TECH.includes(h.code)) Tech += val;
  const perShareYuan = est;
  V[h.code] = {
    name: h.name, shares: h.shares, fsrq: f.latest.FSRQ, base, ref: refOf[h.code], refName: s ? s.f14 : null, refChg: chg,
    beta: +coef.beta.toFixed(3), sigma: +coef.sigma.toFixed(3), corr: +coef.corr.toFixed(3), usedFb: r.usedFb, drift: r.drift, coefWarn: r.drift !== null && r.drift > 0.15,
    // v5.5.1：α 与 t 值单列（§1.4f α 闸门；α 单位＝日涨跌 %，年化≈α×242）
    alpha: r.alpha !== undefined ? +r.alpha.toFixed(4) : null, tAlpha: r.tAlpha ?? null,
    est: +est.toFixed(4), lo: +lo.toFixed(4), hi: +hi.toFixed(4), val: +val.toFixed(2), cap40: +(val * .4).toFixed(0),
    isReal,
    sgzt: f.latest.SGZT, shzt: f.latest.SHZT, navPts: f.n, pageFails: f.pageFails,
    // 份额换算：报告里除金额外还要给「约多少份」（销售平台常按份受理）
    sharesFor10k: +(10000 / perShareYuan).toFixed(0)
  };
}
const TOT = E + CASH;
const dates = new Set(); for (const c in funds) for (const x of funds[c].seq) dates.add(x.FSRQ);
const ps = [];
for (const d of [...dates].sort()) { let v = 0, ok = true; for (const h of holdings) { const x = funds[h.code].seq.find(y => y.FSRQ === d); if (!x) { ok = false; break; } v += h.shares * (+x.DWJZ); } if (ok) ps.push({ d, v: +v.toFixed(2) }); }
const hasRealT = holdings.every(h => funds[h.code].latest && funds[h.code].latest.FSRQ === today);
if (!hasRealT) ps.push({ d: 'T(est)', v: +E.toFixed(2) });
function win(n) { const w = ps.slice(-n); let p = -1, pd = '', worst = 0, wd = ''; for (const x of w) { if (x.v > p) { p = x.v; pd = x.d; } const v = (x.v / p - 1) * 100; if (v < worst) { worst = v; wd = x.d; } } return { worst: +worst.toFixed(2), trough: wd, peak: +p.toFixed(2), peakDate: pd }; }
const dd30 = win(30), dd22 = win(22);
const perFundDD = {};
for (const h of holdings) { const arr = funds[h.code].seq.map(x => ({ d: x.FSRQ, c: +x.DWJZ })); if (!V[h.code].isReal) arr.push({ d: 'T', c: V[h.code].est }); let p = -1, w = 0; for (const x of arr.slice(-30)) { if (x.c > p) p = x.c; const v = (x.c / p - 1) * 100; if (v < w) w = v; } perFundDD[h.code] = +w.toFixed(2); }

// ---------- 7b. Q2 战略回撤：252 日高水位 + 迟滞（2026-11-30 用户授权落地）----------
// 原口径＝近 30 个净值点的滚动峰值，峰值会随窗口滚出而"不涨也自愈"（11-24 −8.86% → 11-25 −10.18% → 11-26 −10.24% → 11-27 −2.05%，4 次翻转），
// 导致"只减不加"闸门形同虚设。现改为：战略闸门读 252 日高水位回撤，进（≤enter）/出（≥exit）各需连续 confirmDays 个"收盘定案"读数确认；
// 30 交易日窗口降为战术读数（只展示、不入闸门）。状态落 风控状态.json，盘中只读状态、不写状态（20 点样本不足以改状态）。
const q2cfg = TH.q2;
function ddWin(arr, n) {
  const w = arr.slice(-n);
  let p = -1, pd = '';
  for (const x of w) if (x.v > p) { p = x.v; pd = x.d; }
  const cur = w.length ? w[w.length - 1].v : null;
  return { dd: cur !== null && p > 0 ? +((cur / p - 1) * 100).toFixed(2) : null, peak: +p.toFixed(2), peakDate: pd, n: w.length };
}
const d252raw = ddWin(ps, q2cfg.window);
// 样本 <200 点时不构成「252 日」读数（盘中默认只取 20 点）→ 置空并标注，禁止用 20 点冒充年线回撤
const d252 = d252raw.n >= 200 ? d252raw : { ...d252raw, dd: null, insufficient: true };
const Q2F = DIR + '风控状态.json';
let q2s = { state: 'normal', history: [] };
try { const j = JSON.parse(fs.readFileSync(Q2F, 'utf8')); if (j && j.q2) q2s = j.q2; } catch (e) { /* 首次运行或文件损坏 → 空状态，等 3 个确认读数 */ }
if (!Array.isArray(q2s.history)) q2s.history = [];
// v5.5.1：状态文件为空（首次运行／丢失）时，用真实净值回溯播种最近 3 个收盘的 252 日回撤，
// 避免「深回撤期从 normal 重新起算 3 天」的静默开口子；播种值仍是收盘口径，不是拍脑袋。
if (NAV_FULL && d252.dd !== null && hasRealT && q2s.history.length === 0) {
  const psReal = ps.filter(x => x.d !== 'T(est)');
  const seed = psReal.slice(-Math.min(3, psReal.length));
  for (const x of seed) {
    const iEnd = psReal.indexOf(x) + 1;
    const w = psReal.slice(Math.max(0, iEnd - q2cfg.window), iEnd);
    let pk = -1; for (const y of w) if (y.v > pk) pk = y.v;
    if (pk > 0) q2s.history.push({ d: x.d, dd252: +((x.v / pk - 1) * 100).toFixed(2), n: w.length, seeded: true });
  }
}
if (NAV_FULL && d252.dd !== null && hasRealT) {
  q2s.history = q2s.history.filter(x => x.d !== today);
  q2s.history.push({ d: today, dd252: d252.dd, n: d252.n });
  q2s.history = q2s.history.slice(-12);
  const last = q2s.history.slice(-q2cfg.confirmDays);
  if (last.length === q2cfg.confirmDays) {
    if (last.every(x => x.dd252 <= q2cfg.enterPct)) q2s.state = 'restrict';
    else if (last.every(x => x.dd252 >= q2cfg.exitPct)) q2s.state = 'normal';
  }
  q2s.updated = today;
  fs.writeFileSync(Q2F, JSON.stringify({ q2: q2s }, null, 1));
}
const _streak = (cond) => { let c = 0; for (let i = q2s.history.length - 1; i >= 0; i--) { if (cond(q2s.history[i])) c++; else break; } return c; };
const q2 = {
  state: q2s.state || 'normal', dd252: d252.dd, peak252: d252.peak, peakDate: d252.peakDate, n252: d252.n,
  enterPct: q2cfg.enterPct, exitPct: q2cfg.exitPct, confirmDays: q2cfg.confirmDays,
  enterStreak: _streak(x => x.dd252 <= q2cfg.enterPct), exitStreak: _streak(x => x.dd252 >= q2cfg.exitPct),
  confirmedToday: !!(NAV_FULL && d252.dd !== null && hasRealT), history: q2s.history.slice(-6),
  lockOnlyIfEquityAbove: q2cfg.lockOnlyIfEquityAbove
};

// ---------- 8. 参照标的技术位（MA 含当日盘中根）----------
const refs = {};
for (const s in kl) {
  const cd = s.split('.')[1], a = kl[s], sn = snap[cd], price = sn ? sn.f2 : null;
  const arr = a.map((x, i) => (i === a.length - 1 && x.d === today && price !== null) ? { ...x, c: price } : x);
  const m = n => arr.length < n ? null : +(arr.slice(-n).reduce((t, x) => t + x.c, 0) / n).toFixed(4);
  const w250 = a.slice(-251, -1), lows = w250.map(x => x.c);
  const prev3 = a.slice(-4, -1).map(x => x.c);
  // ⚠️ consec 的口径＝「今日收盘低于前 3 日收盘的天数」，不是「连续创 250 日收盘新低天数」（2026-11-02 发现的字段语义缺陷，11-03 修注）
  let consec = 0; if (price !== null) for (const pv of prev3) if (price < pv) consec++;
  // 真正口径：从最新一根往回数，逐日 vs 该日之前 250 根的最低收盘
  let newLowStreak250 = 0;
  for (let i = arr.length - 1; i >= Math.max(1, arr.length - 10); i--) {
    const prior = arr.slice(Math.max(0, i - 250), i).map(x => x.c);
    if (!prior.length) break;
    if (arr[i].c < Math.min(...prior)) newLowStreak250++; else break;
  }
  const amts = a.slice(-6, -1).map(x => x.amt).filter(x => x > 0);
  const avg5 = amts.length ? amts.reduce((t, x) => t + x, 0) / amts.length : null;
  const todayAmt = sn ? sn.f6 : null;
  // ---------- 多维度读数（本地计算，零新增请求；2026-10-15 新增）----------
  const cl2 = arr.map(x => x.c);
  const emaArr = (v, n) => { const k = 2 / (n + 1); let e = v[0]; return v.map((x, i) => i === 0 ? e : (e = x * k + e * (1 - k))); };
  const e12 = emaArr(cl2, 12), e26 = emaArr(cl2, 26);
  const difA = cl2.map((_, i) => e12[i] - e26[i]), deaA = emaArr(difA, 9);
  const histA = difA.map((v, i) => (v - deaA[i]) * 2);
  const iL = cl2.length - 1;
  let upSum = 0, dnSum = 0;
  for (let i = Math.max(1, iL - 13); i <= iL; i++) { const d = cl2[i] - cl2[i - 1]; if (d > 0) upSum += d; else dnSum -= d; }
  const rsi14 = cl2.length >= 15 ? (dnSum === 0 ? 100 : +(100 - 100 / (1 + upSum / dnSum)).toFixed(1)) : null;
  // v5.1 修洞（2026-11-30）：原用 abs(hist) 收缩判"收敛"，在正柱区间方向相反（+柱变小其实是恶化）
  // 统一按 11-13 裁决的"柱体改善"口径＝今柱 > 昨柱（负区间＝−柱变小、正区间＝+柱变大）
  const histConverging = iL >= 3 && histA[iL] > histA[iL - 1];
  let macdCross = 'none';
  for (let i = Math.max(1, iL - 5); i <= iL; i++) {
    const p = difA[i - 1] - deaA[i - 1], q = difA[i] - deaA[i];
    if (p <= 0 && q > 0) macdCross = 'golden@' + arr[i].d;
    if (p >= 0 && q < 0) macdCross = 'dead@' + arr[i].d;
  }
  const hasSnapVol = !!(sn && sn.f10 !== null && sn.f10 !== undefined && sn.f3 !== null);
  const dims = {
    trend: price !== null && m(5) !== null ? price > m(5) : null,                       // 价：收复 MA5
    volume: hasSnapVol ? (sn.f10 > 1.2 && sn.f3 > 0) : null,                            // 量：上涨日放量（量比>1.2）
    momentum: difA.length ? (difA[iL] > deaA[iL] && histConverging) : null,             // 动能：DIF>DEA 且柱体改善（今柱>昨柱）
    oscillator: rsi14 !== null ? (rsi14 > 30 && rsi14 < 70) : null,                     // 摆动：脱离超卖且未超买
    fund: null,                                                                          // 资金：由方向候选池记录表填（引擎不跨日存连续性）
  };
  // v1.5.6：B1/B2 需要「连续 N 个交易日收盘站上 MAx」——引擎直接算连续天数（含今日；今日为盘中值，仅作盘中参考）
  const aboveStreak = (n, maxd) => {
    let cnt = 0;
    for (let k = 1; k <= maxd; k++) {
      const end = arr.length - (k - 1);
      if (end < n) break;
      const ma = arr.slice(end - n, end).reduce((t, x) => t + x.c, 0) / n;
      if (arr[end - 1].c > ma) cnt++; else break;
    }
    return cnt;
  };
  // v5.4：§1.4j 双状态（上行/下行/中性）需要「连续 N 日收盘低于 MAx」
  const belowStreak = (n, maxd) => {
    let cnt = 0;
    for (let k = 1; k <= maxd; k++) {
      const end = arr.length - (k - 1);
      if (end < n) break;
      const ma = arr.slice(end - n, end).reduce((t, x) => t + x.c, 0) / n;
      if (arr[end - 1].c < ma) cnt++; else break;
    }
    return cnt;
  };
  refs[cd] = {
    name: sn ? sn.f14 : null, price, chg: sn ? sn.f3 : null, liangbi: sn ? sn.f10 : null, amount: todayAmt, turnover: sn ? sn.f8 : null,
    ma20: m(20), ma60: m(60), ma120: m(120), ma200: m(200), vma20: price && m(20) ? +((price / m(20) - 1) * 100).toFixed(2) : null,
    vma200: price && m(200) ? +((price / m(200) - 1) * 100).toFixed(2) : null,
    vma120: price && m(120) ? +((price / m(120) - 1) * 100).toFixed(2) : null,
    aboveMA20Streak: aboveStreak(20, 5), aboveMA120Streak: aboveStreak(120, 5), belowMA120Streak: belowStreak(120, 5),
    min250prev: Math.min(...lows), newLow: price !== null && price < Math.min(...lows),
    // 2026-11-30 补齐：Q1(b) 的显著性安全垫需要 σ_daily 与新低幅度，此前报告只能手算
    sigmaDaily: (() => { const rs = []; for (let i = Math.max(1, a.length - 60); i < a.length; i++) rs.push((a[i].c / a[i - 1].c - 1) * 100); if (rs.length < 20) return null; const mu = rs.reduce((t, x) => t + x, 0) / rs.length; return +Math.sqrt(rs.reduce((t, x) => t + (x - mu) ** 2, 0) / (rs.length - 1)).toFixed(2); })(),
    newLowPct: price !== null ? +((price / Math.min(...lows) - 1) * 100).toFixed(2) : null,
    belowPrev3Days: consec, newLowStreak250, cumDrop3d: price && prev3.length ? +((price / a[a.length - 4].c - 1) * 100).toFixed(2) : null,
    h250: Math.max(...lows), vhigh250: price ? +((price / Math.max(...lows) - 1) * 100).toFixed(2) : null,
    avg5AmtYi: avg5 ? +(avg5 / 1e8).toFixed(2) : null,
    amtVs5dPct: avg5 && todayAmt ? +((todayAmt / avg5 - 1) * 100).toFixed(1) : null,
    // Q1 替代触发：连续 ≥3 个交易日创收盘新低 且 3 日累计跌幅 >3%
    // v4.9（2026-11-04 用户授权裁决）改读真口径 newLowStreak250；此前读 consec（＝「今日收盘低于前 3 日收盘的天数」）与字段语义不符，10-29／10-30 两轮曾据此误写「连续 3 日创收盘新低」（实算无一日创新低）。3 日／3% 阈值一字未改。
    q1Alt: newLowStreak250 >= 3 && price && prev3.length ? ((price / a[a.length - 4].c - 1) * 100 < -3) : false,
    // 多维度读数（价/量/动能/摆动；资金维由报告从记录表填）
    ma5: m(5), vma5: price && m(5) ? +((price / m(5) - 1) * 100).toFixed(2) : null,
    dif: difA.length ? +difA[iL].toFixed(4) : null, dea: deaA.length ? +deaA[iL].toFixed(4) : null,
    hist: histA.length ? +histA[iL].toFixed(4) : null, histPrev: histA.slice(-5, -1).map(x => +x.toFixed(4)),
    histConverging, macdCross, rsi14, dims
  };
}
// ---------- 5a. §1.4j 双状态（上行／中性／下行，2026-11-30 用户原则落地）----------
// 用户原则：上行执行“收益大于风险”，下行执行“宁愿少赚不要多亏”。判定全用 510300 收盘，
// 上行＝收盘≥MA120 且 MA60≥MA120 且连续 N 日；下行＝收盘<MA120 且 MA60<MA120 且连续 N 日；其余中性。
const RG = CFG.regime || {};
let regime = { state: 'neutral', tier: (RG.neutral || {}), conf: RG.confirmDays || 3 };
{
  const r = refs[RG.ref || '510300'] || {};
  const c = r.price, m60 = r.ma60, m120 = r.ma120, conf = RG.confirmDays || 3;
  if (c && m60 && m120) {
    const up = c >= m120 && m60 >= m120 && (r.aboveMA120Streak || 0) >= conf;
    const dn = c < m120 && m60 < m120 && (r.belowMA120Streak || 0) >= conf;
    const st = up ? 'up' : (dn ? 'down' : 'neutral');
    regime = { state: st, tier: RG[st] || {}, c, m60, m120, above: r.aboveMA120Streak, below: r.belowMA120Streak, conf };
  }
}
// v5.4：科技上限随 §1.4j 档位变化（上行 50%／中性 40%／下行 35%），统一取当前档
const _TECH_CAP = (regime.tier && regime.tier.techOfEquity) || TH.techCapOfEquity;
// v5.4 修冲突：权益目标、阶梯硬顶也随档位走，避免“下行 30% 目标 vs 缺口补到 35%”自相矛盾
const _EQ_TARGET = (regime.tier && regime.tier.eqTarget) || (CFG.dca.gap.pauseAboveEq ?? CFG.dca.gap.targetCap);
// v5.6（2026-11-30 回测修订）：缺口/定投通道的终点封顶 35%——上行态 45% 只作权益硬顶与科技额度，
// 不再作为宽基补仓终点（回测 2 年上行态 510300 20 日远期 +0.52%／−0.34%、60 日 −1.46%／+1.13%，与基线无差异）
const _GAP_TARGET = Math.min(_EQ_TARGET, 0.35);
const _LAD_CAP = Math.min(0.5, _EQ_TARGET + 0.05);
const twoVol = snap['000001'] && snap['399106'] ? (snap['000001'].f6 + snap['399106'].f6) : null;
// ---------- v5.6 成交额相对门（2026-11-30 三年回测落地）----------
// 背景：绝对门槛 1.98 万亿在不同年份含义相反——2023-12~2024-11 中位数仅 0.81 万亿（≥1.98 只有 16/241 天＝6.6%），
// 2025-12~2026-11 中位数 2.29（165/242＝68%）。三年回测里「≥max(1.2, 近60日均额)」的 Q3 表现最好（179 天、20 日远期 +6.59%、胜率 68%），
// 且各年通过率稳定在 20~30%。历史序列落 `历史数据/两市成交额.json`（本引擎在收盘模式自动追加当日值）。
const TVF = DIR + '历史数据/两市成交额.json';
let tvHist = { data: {} };
try { const j = JSON.parse(fs.readFileSync(TVF, 'utf8')); if (j && j.data) tvHist = j; } catch (e) { /* 首次运行或未落盘 */ }
if (!INTRADAY_MODE() && today && twoVol) {
  tvHist.data = tvHist.data || {};
  tvHist.data[today] = { sh: +(snap['000001']?.f6 / 1e12).toFixed(4), sz: +(snap['399106']?.f6 / 1e12).toFixed(4), tot: +(twoVol / 1e12).toFixed(4) };
  try { fs.writeFileSync(TVF, JSON.stringify(tvHist)); } catch (e) { /* 目录不存在则跳过，不影响主流程 */ }
}
const tvMean60 = (() => {
  const ks = Object.keys(tvHist.data || {}).filter(d => today ? d < today : true).sort();
  const last = ks.slice(-60).map(d => tvHist.data[d]?.tot).filter(v => typeof v === 'number' && v > 0);
  return last.length >= 30 ? +(last.reduce((a, b) => a + b, 0) / last.length).toFixed(3) : null;
})();
const TV_REL = TH.turnover || {};
const _tvFloor = TV_REL.relFloor ?? 1.2;
const tvGateQ3 = (() => {   // 单位统一为万亿；盘中用 14:45 累计额 ÷0.93 折算全日再比（与 §D 口径一致）
  if (twoVol === null) return null;
  const eq = INTRADAY_MODE() ? (twoVol / 1e12) / (TV_REL.intradayFactor || 0.93) : twoVol / 1e12;
  const thr = tvMean60 === null ? (TV_REL.fullQ3 ?? 1.98) : Math.max(_tvFloor, tvMean60);
  return { usedYi: +eq.toFixed(3), thrYi: +thr.toFixed(3), pass: eq >= thr, basis: tvMean60 === null ? '绝对门槛（无历史序列）' : `≥max(${_tvFloor}, 60日均额 ${tvMean60})` };
})();
const tvGateQ5 = (() => {
  if (twoVol === null) return null;
  const eq = INTRADAY_MODE() ? (twoVol / 1e12) / (TV_REL.intradayFactor || 0.93) : twoVol / 1e12;
  const thr = tvMean60 === null ? (TV_REL.fullQ5 ?? 1.6) : +(tvMean60 * (TV_REL.q5RelFactor ?? 0.85)).toFixed(3);
  return { usedYi: +eq.toFixed(3), thrYi: +thr.toFixed(3), pass: eq < thr, basis: tvMean60 === null ? '绝对门槛（无历史序列）' : `<${(TV_REL.q5RelFactor ?? 0.85)}×60日均额 ${tvMean60}` };
})();


// ---------- 8b. 相关矩阵（知识库 02 §7 的建议，2026-11-04 审计落地；纯本地计算，零新增请求）----------
// 背景：报告①章的「有效独立敞口」此前只按"共用同一参照标的"归并，从未实测 corr。
// 2026-11-04 实测（273 个净值点）：5 只两两 corr 全部 ≥0.707、10 个配对中 4 个 ≥0.80 → 按 0.80 连通归并只有 1 个敞口；
// 相关性使组合日波动 1.479% vs "完全无关"假设 0.808%（放大 1.83 倍），等价独立标的数 ≈1.07（不是 5）。
const CORR_WIN = 60;
const refRet = {}, refDates = {}, fundRet = {}, fundDates = {};
for (const cd in refs) {
  const a = kl['1.' + cd] || kl[cd];
  if (!a) continue;
  const r = [], ds = [];
  for (let i = 1; i < a.length; i++) { r.push((a[i].c / a[i - 1].c - 1) * 100); ds.push(a[i].d); }
  refRet[cd] = r; refDates[cd] = ds;
}
for (const h of holdings) {
  const s = (funds[h.code]?.seq || []).filter(x => x.JZZZL !== '' && x.JZZZL != null && !isNaN(+x.JZZZL));
  fundDates[h.code] = s.map(x => x.FSRQ);
  fundRet[h.code] = s.map(x => +x.JZZZL);
}
// ⚠️ 2026-11-04 审计修正：原 corrOf 直接按数组位置对齐，当某只基金当日净值未出（如 007045 滞后一日）时
// 会造成整条序列错位一日 → 002987~007045 曾读出 −0.146（真实值 +0.977）。改为按 FSRQ 日期对齐后取共同日期。
function corrOfAligned(ca, da, cb, db) {
  const mb = new Map(db.map((d, i) => [d, cb[i]]));
  let xs = [], ys = [];
  for (let i = 0; i < da.length; i++) { const y = mb.get(da[i]); if (y !== undefined) { xs.push(ca[i]); ys.push(y); } }
  // v5.5.1：口径与 sdOf 统一为近 CORR_WIN 个共同交易日（原用全部约 280 日，输出却写「60 日相关」）
  if (xs.length > CORR_WIN) { xs = xs.slice(-CORR_WIN); ys = ys.slice(-CORR_WIN); }
  const n = xs.length;
  if (n < 20) return null;
  const ma = xs.reduce((t, v) => t + v, 0) / n, mbb = ys.reduce((t, v) => t + v, 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) { const da2 = xs[i] - ma, db2 = ys[i] - mbb; sxy += da2 * db2; sxx += da2 * da2; syy += db2 * db2; }
  return sxx > 0 && syy > 0 ? +(sxy / Math.sqrt(sxx * syy)).toFixed(3) : null;
}
function mat(obj, dates) {
  const ks = Object.keys(obj), o = {};
  for (const a of ks) { o[a] = {}; for (const b of ks) o[a][b] = a === b ? 1 : corrOfAligned(obj[a], dates[a], obj[b], dates[b]); }
  return o;
}
const corrRefs = mat(refRet, refDates), corrFunds = mat(fundRet, fundDates);
// 等价独立标的数 N_eq 与组合波动（用当日现值权重）
const sdOf = c => { const v = fundRet[c].slice(-CORR_WIN); if (v.length < 20) return null; return Math.sqrt(v.reduce((t, x) => t + x * x, 0) / v.length); };
const wsum = holdings.reduce((t, h) => t + (V[h.code]?.val || 0), 0);
let varP = 0, wsdSum = 0, varIndep = 0;
for (const a of holdings) for (const b of holdings) {
  const wa = (V[a.code]?.val || 0) / wsum, wb = (V[b.code]?.val || 0) / wsum;
  const sa = sdOf(a.code), sb = sdOf(b.code), cc = corrFunds[a.code]?.[b.code];
  if (sa == null || sb == null || cc == null) continue;
  varP += wa * wb * sa * sb * cc;
}
for (const a of holdings) { const wa = (V[a.code]?.val || 0) / wsum, sa = sdOf(a.code); if (sa == null) continue; wsdSum += wa * sa; varIndep += Math.pow(wa * sa, 2); }
const portVol = varP > 0 ? +Math.sqrt(varP).toFixed(3) : null;
const indepVol = varIndep > 0 ? +Math.sqrt(varIndep).toFixed(3) : null;
const nEq = (portVol && wsdSum) ? +Math.pow(wsdSum / portVol, 2).toFixed(2) : null;
const corrGroups = (() => {
  const ks = Object.keys(corrFunds), par = {}; ks.forEach(k => par[k] = k);
  const find = x => par[x] === x ? x : (par[x] = find(par[x]));
  for (let i = 0; i < ks.length; i++) for (let j = i + 1; j < ks.length; j++) { const c = corrFunds[ks[i]][ks[j]]; if (c != null && c >= 0.80) par[find(ks[i])] = find(ks[j]); }
  const g = {}; ks.forEach(k => { const r0 = find(k); (g[r0] = g[r0] || []).push(k); });
  return Object.values(g);
})();
const corr = { win: CORR_WIN, navPts: holdings.map(h => `${h.code}:${funds[h.code]?.n || 0}`).join('/'), nUsed: (() => { const s = new Set(fundDates[holdings[0].code] || []); for (const h of holdings.slice(1)) for (const d of [...s]) if (!(fundDates[h.code] || []).includes(d)) s.delete(d); return Math.min(s.size, CORR_WIN); })(), refs: corrRefs, funds: corrFunds, portVol, indepVol, nEq, corrGroups };
const ndOf = (l) => (String(l.next).match(/\d{4}-\d{2}-\d{2}/) || [])[0] || null;
// v1.4.4（2026-10-27，依用户「宁愿少赚也不要多亏」＋「根据你的判断来」授权）：
// ≥5 交易日间隔只约束申购（防冲动摊平、配合月度 ≤2 笔）；赎回不再进屏蔽名单，
// 改由报告层执行两条替代前置＝「回报前置（状态不得为存疑/未回报）」＋「份额实数校验（S ≤ 台账交叉核对值）」。
// 方向枚举（2026-11-30 修 P0：定投此前既不算申购、也不该算赎回 → 被误挂进"赎回到账"告警）
const isDca = (l) => /定投/.test(String(l.action));
const isBuySide = (l) => /申购|买入/.test(String(l.action)) && !isDca(l);   // 仅主动申购受 5 交易日间隔约束
const isRedeem = (l) => /赎回|卖出/.test(String(l.action));
const blocked = ledger.filter(l => isBuySide(l) && ndOf(l) && ndOf(l) > today).map(l => `${l.code}(${l.action}，下一笔最早 ${ndOf(l)})`);
const redeemUnblocked = ledger.filter(l => isRedeem(l) && ndOf(l) && ndOf(l) > today).map(l => `${l.code}(${l.action}，旧间隔至 ${ndOf(l)}→v1.4.4 起赎回不受间隔限制，仍需回报前置＋份额校验)`);
const ndUnparsed = ledger.filter(l => isBuySide(l) && !ndOf(l) && !/未执行|未提交|不适用|无限制|不设间隔/.test(l.status + ' ' + l.next)).map(l => l.code);
const uncertain = ledger.filter(l => l.status.includes('存疑')).map(l => l.code);
const dcaUsedThisWeek = today ? ledger.filter(l => isDca(l) && /待确认|已确认/.test(l.status) && Math.abs((new Date(today) - new Date(l.date)) / 864e5) <= 6).length : 0;

// ---------- §1.4 宽基定投：估值分位分档（蛋卷 SH000300，T-1 口径）----------
const evaRaw = (R.evaHs300 && R.evaHs300.d && R.evaHs300.d.result_code === 0) ? R.evaHs300.d.data : null;
const _dcaScale = (today && String(today) >= CFG.dca.scaleFrom) ? CFG.dca.scale : 1;   // 档位随账户规模放大，生效日见 _参数.json
const _tb = CFG.dca.tierBase;
const evaTier = p => p >= 0.75 ? { n: '暂停', a: _tb.pause * _dcaScale } : p >= 0.50 ? { n: '半额', a: _tb.half * _dcaScale } : p >= 0.25 ? { n: '正常', a: _tb.normal * _dcaScale } : p >= 0.10 ? { n: '加倍', a: _tb.double * _dcaScale } : { n: '三倍', a: _tb.triple * _dcaScale };
let evaOut;
if (!evaRaw || !Number.isFinite(+evaRaw.pb_percentile) || !Number.isFinite(+evaRaw.pe_percentile)) {
  evaOut = { ok: false, err: R.evaHs300 ? (R.evaHs300.err || 'result_code≠0/字段缺失') : '未取到' };
} else {
  const pbPct = +evaRaw.pb_percentile, pePct = +evaRaw.pe_percentile;
  const pbT = evaTier(pbPct), peT = evaTier(pePct);
  let amt = pbT.a, note = '';
  if (pePct >= 0.75 && amt > _tb.normal * _dcaScale) { amt = _tb.normal * _dcaScale; note += '｜PE 分位≥75% → 上限 ' + _tb.normal * _dcaScale; }
  if (Math.abs(pePct - pbPct) > 0.30) { amt = Math.floor((pbT.a + peT.a) / 2 / 100) * 100; note = `PE/PB 背离 ${(Math.abs(pePct - pbPct) * 100).toFixed(1)}pp → 取两档中位`; }
  const y = String(today).slice(0, 4);
  let fullDate = /^\d{2}-\d{2}$/.test(String(evaRaw.date)) ? `${y}-${evaRaw.date}` : String(evaRaw.date);
  if (fullDate > String(today)) fullDate = `${+y - 1}-${evaRaw.date}`;
  const prevTD = (typeof kl !== 'undefined' && kl['1.510300'] && kl['1.510300'].length >= 2) ? kl['1.510300'].slice(-2)[0].d : null;
  const stale = prevTD ? (fullDate < prevTD) : ((new Date(today) - new Date(fullDate)) / 864e5 > 7);
  evaOut = { ok: !stale, stale, pb: pbPct, pe: pePct, peVal: evaRaw.pe, pbVal: evaRaw.pb, date: evaRaw.date, fullDate, pbTier: pbT.n, peTier: peT.n, amount: amt, note };
  if (stale) evaOut.err = `数据日期 ${fullDate} 早于 T-3`;
}

// ---------- 5b. 缺口分批通道（§1.4）：此前只有规则文字、无引擎输出，每天靠手算 ----------
const gapCfg = CFG.dca.gap;
let gapOut = { enabled: false, reason: '未启动' };
{
  const G40 = +(gapCfg.targetCap * TOT - E).toFixed(0);
  const pbPct = evaOut.ok ? evaOut.pb : null;
  const ref300 = refs['510300'] || {};
  const guards = {
    eqAboveCap: E / TOT >= gapCfg.targetCap,
    eqAbovePause: E / TOT >= _GAP_TARGET,   // v5.6：权益达 min(当前档位目标, 35%) 即停（上行态 45% 不再驱动宽基补仓）
    cashBelowFloor: CASH < TH.cashFloorOfTot * TOT,
    singleFundAbove: (V[gapCfg.fund]?.val || 0) > (CFG.dca.singleFundOfEquity ?? TH.singleFundCapOfValue) * E,
    crash: ref300.chg !== null && ref300.chg < -5 && ref300.newLow === true,
    valStale: !evaOut.ok
  };
  const hit = Object.keys(guards).filter(k => guards[k]);
  const beforeStart = !today || String(today) < gapCfg.from;
  const roomTarget = Math.max(0, +(_GAP_TARGET * TOT - E).toFixed(0));   // v5.6：到 min(档位目标, 35%) 还剩多少（上行态不再按 45% 补）
  const eligible = !beforeStart && G40 > gapCfg.minGap && pbPct !== null && pbPct * 100 < gapCfg.pbMaxPct && hit.length === 0 && roomTarget > 0;
  // 金额三重取小：周封顶、G40÷批数、到档位目标的剩余空间（防下行态按 40% 缺口补、却冲过 30% 目标）
  const amount = eligible ? Math.min(gapCfg.cap, Math.floor(G40 / gapCfg.batches / 100) * 100, roomTarget) : 0;
  gapOut = {
    enabled: eligible, g40: G40, pbPct, amount, beforeStart, guardsHit: hit, batches: gapCfg.batches, cap: gapCfg.cap, from: gapCfg.from,
    eqTargetPct: +(_GAP_TARGET * 100).toFixed(0), roomTarget,
    reason: eligible ? `G40 ${G40} > ${gapCfg.minGap} 且 PB ${(pbPct * 100).toFixed(1)}% < ${gapCfg.pbMaxPct}%（到 ${(_GAP_TARGET * 100).toFixed(0)}% 终点还剩 ${roomTarget} 元）`
      : (beforeStart ? `未到启用日 ${gapCfg.from}` : (hit.length ? '护栏命中：' + hit.join('、') : (roomTarget <= 0 ? `权益已达 ${(_GAP_TARGET * 100).toFixed(0)}% 终点（v5.6：min(档位目标,35%)）` : `不满足（G40=${G40}，PB=${pbPct !== null ? (pbPct * 100).toFixed(1) : '缺失'}%）`)))
  };
}

const out = {
  clock: { start: hhmmss(new Date(T0)), landed: hhmmss(), fetchSec: +((Date.now() - T0) / 1000).toFixed(1), todayKlineDate: today, snapshotTs: snap['510300']?.f124 ? new Date(snap['510300'].f124 * 1000).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) : null },
  source: src, boardOK, navOK,
  twoVolYi: twoVol ? +(twoVol / 1e8).toFixed(1) : null,
  tvMean60, tvGateQ3, tvGateQ5,
  idx: { sh: snap['000001'], szc: snap['399106'], hs300: snap['000300'], kc50: snap['000688'] },
  V, E: +E.toFixed(2), Elo: +Elo.toFixed(2), Ehi: +Ehi.toFixed(2), Tech: +Tech.toFixed(2), TOT: +TOT.toFixed(2), CASH, BULLET_CAP,
  eqPct: +(E / TOT * 100).toFixed(2), techPct: +(Tech / E * 100).toFixed(2),
  b50: +(TH.equityCap * TOT - E).toFixed(0), b40: +(CFG.dca.gap.targetCap * TOT - E).toFixed(0), b65: +(TH.equityWatch65 * TOT - E).toFixed(0),
  techSwap: +(_TECH_CAP * E - Tech).toFixed(0), techNew: +((_TECH_CAP * E - Tech) / (1 - _TECH_CAP)).toFixed(0),
  techCap: _TECH_CAP, equityCap: TH.equityCap, g40: +(CFG.dca.gap.targetCap * TOT - E).toFixed(0),
  // v5.5 修洞：减仓档＝当前档位科技上限 与 上限−5pp（原写死 0.50/0.45 在档位已降的今天恒为负，闸门形同虚设）
  reduceAt: _TECH_CAP,
  reduceLo: Math.max(0.05, +(_TECH_CAP - ((TH.techReduce && TH.techReduce.stepPp) || 5) / 100).toFixed(4)),
  redeemCap: +((Tech - _TECH_CAP * E) / (1 - _TECH_CAP)).toFixed(0),
  redeemLo: +((Tech - Math.max(0.05, _TECH_CAP - ((TH.techReduce && TH.techReduce.stepPp) || 5) / 100) * E) / (1 - Math.max(0.05, _TECH_CAP - ((TH.techReduce && TH.techReduce.stepPp) || 5) / 100))).toFixed(0),
  dd30trading: dd30, dd22natural: dd22, dd30band: { lo: +((Elo / dd30.peak - 1) * 100).toFixed(2), hi: +((Ehi / dd30.peak - 1) * 100).toFixed(2) },
  dd22cur: +((Elo / dd22.peak - 1) * 100).toFixed(2),
  perFundDD, unblockE: d252.dd === null ? null : +(d252.peak * 0.9).toFixed(2), q2,
  refs, sect, blocked, uncertain, corr, navFullPages, valuation: evaOut, gap: gapOut, f62, regime,
  trend: (R.trend.d?.data?.trends || []).length ? (() => { const t = R.trend.d.data.trends.map(s => s.split(',')); return { n: t.length, from: t[0][0], to: t[t.length - 1][0], tail: t.slice(-3).map(x => `${x[0].slice(11)} ${x[2]}`) }; })() : { error: '分时未获取到' },
  board: NO_BOARD ? 'skipped' : {
    indIn: (R.i1.d?.data?.diff || []).slice(0, 8).map(d => `${d.f14}:${(d.f62 / 1e8).toFixed(1)}亿(${d.f3}%)`),
    indOut: (R.i0.d?.data?.diff || []).slice(0, 8).map(d => `${d.f14}:${(d.f62 / 1e8).toFixed(1)}亿(${d.f3}%)`),
    cptIn: (R.c1.d?.data?.diff || []).slice(0, 8).map(d => `${d.f14}:${(d.f62 / 1e8).toFixed(1)}亿(${d.f3}%)`),
    cptOut: [...(R.c0.d?.data?.diff || [])].sort((a, b) => a.f62 - b.f62).slice(0, 8).map(d => `${d.f14}:${(d.f62 / 1e8).toFixed(1)}亿(${d.f3}%)`)
  }
};
// ---------- 8b. 左侧阶梯（§1.4g，2026-11-30 用户要求「底部多加」）----------
// 只在指数跌破锚定收盘价的档位时补仓，涨上去则永不触发；每档只做一次（台账去重），总权益硬顶＝档位目标+5pp
// v5.5.1 修洞：① 只用「收盘价」判（盘中取上一交易日收盘，不用实时价，§1.4g①）；② 上行态停用（§1.4g 作废条件）
{
  const LD = CFG.ladder;
  const kl300 = kl['1.510300'] || [];
  const lastBar = kl300[kl300.length - 1], prevBar = kl300[kl300.length - 2];
  const px = process.env.INTRADAY === '1'
    ? (lastBar && lastBar.d === today ? (prevBar ? prevBar.c : null) : (lastBar ? lastBar.c : null))
    : (refs['510300'] ? refs['510300'].price : (lastBar ? lastBar.c : null));
  const pxBasis = process.env.INTRADAY === '1' ? '上一交易日收盘' : '当日收盘';
  if (LD && LD.enabled && regime.state !== 'up') {
    const room = +(_LAD_CAP * TOT - E).toFixed(0);
    const broke = (LD.tiers || []).filter(t => px !== null && px <= t.at);
    const next = broke.length ? broke[broke.length - 1] : null;
    const eqOk = E / TOT < _LAD_CAP;
    out.ladder = {
      enabled: !!(broke.length && eqOk && room > 0), px, pxBasis, anchor: LD.anchor, room,
      hardCapEq: _LAD_CAP, broke: broke.map(t => t.drop), tier: next ? next.drop : null,
      amt: (broke.length && eqOk) ? Math.min(next.amt, room) : 0
    };
  } else out.ladder = { enabled: false, px, pxBasis, reason: (LD && LD.enabled && regime.state === 'up') ? '上行态阶梯停用（§1.4g）' : '未启用' };
}
// ---------- 8c. §1.4f 同指数替换（建仓优先闸门，2026-11-30 用户裁决「先建仓、后换仓」）----------
{
  const SW = CFG.swap || {};
  const vFrom = V[SW.from]?.val ?? null, vTo = V[SW.to]?.val ?? null;
  const eqGate = E / TOT >= _GAP_TARGET;                        // v5.6：建仓终点同缺口通道（min(档位目标,35%)），避免上行态 45% 把换仓永久挡住
  const capConc = vTo !== null ? Math.max(0, (SW.targetSingleFundOfEquity ?? 0.4) * E - vTo) : null; // 换后 002987 ≤ 权益 40%
  const cap40 = vFrom !== null ? 0.4 * vFrom : null;            // 单笔 ≤ 007045 现值 40%
  const max = (capConc !== null && cap40 !== null) ? Math.max(0, Math.floor(Math.min(capConc, cap40) / 100) * 100) : 0;
  out.swap = {
    from: SW.from, to: SW.to, eqPct: +(E / TOT * 100).toFixed(2), eqTargetPct: +(_GAP_TARGET * 100).toFixed(0),
    eqGate, capConc: capConc === null ? null : +capConc.toFixed(0), cap40: cap40 === null ? null : +cap40.toFixed(0),
    max, paused: !eqGate || max <= 0,
    reason: !eqGate ? `权益 ${(E / TOT * 100).toFixed(2)}% < 建仓终点 ${(_GAP_TARGET * 100).toFixed(0)}%（min(档位目标,35%)）→ 先由定投/缺口建仓` : (max <= 0 ? '002987 已达权益 40% 上限' : '可执行')
  };
}
// ---------- 8d. 权益漂移再平衡（v5.6.3，2026-11-30 5 年网格实测后启用；卖出宽基、F=0、不计减仓）----------
{
  const DR = (TH.drift) || {};
  const on = DR.rebEnabled !== false;
  const trig = DR.rebTrigger ?? 0.55, tgt = DR.rebTarget ?? 0.50;
  const gap = DR.rebMinGapDays ?? 5, capOfVal = DR.rebSingleCapOfValue ?? 0.4;
  const eqPctNow = E / TOT;
  const need = +Math.max(0, E - tgt * TOT).toFixed(0);
  const plan = []; let remain = need;
  if (on && eqPctNow > trig) {
    for (const code of (DR.rebSellOrder || ['007045', '002987'])) {
      if (remain < 100) break;
      const v = V[code]; if (!v || v.error) continue;
      const amt = Math.floor(Math.min(v.val * capOfVal, remain) / 100) * 100;
      if (amt >= 100) { plan.push({ code, name: v.name, amt, shares: +(amt / v.est).toFixed(2), cap40: +v.cap40 }); remain -= amt; }
    }
  }
  out.rebalance = {
    enabled: on, triggered: on && eqPctNow > trig,
    eqPct: +(eqPctNow * 100).toFixed(2), triggerPct: +(trig * 100).toFixed(0), targetPct: +(tgt * 100).toFixed(0),
    need, plan, shortfall: remain >= 100 ? +remain.toFixed(0) : 0, minGapDays: gap,
    note: !on ? '未启用' : (eqPctNow > trig
      ? `权益 ${(eqPctNow * 100).toFixed(2)}% > ${(trig * 100).toFixed(0)}% → 卖出宽基合计 ${need} 元回到 ${(tgt * 100).toFixed(0)}%（F=0、不计减仓、不触发 Q2）${remain >= 100 ? `；⚠️ 单批受 40% 现值上限，余 ${remain.toFixed(0)} 元需间隔 ≥${gap} 交易日再卖` : ''}｜⛔ 若当日 Q1(S-) 成立则顺延至下一交易日`
      : `未触发（权益 ${(eqPctNow * 100).toFixed(2)}% ≤ ${(trig * 100).toFixed(0)}%）`)
  };
}
// ---------- 8e. 策略目标仓（v6.0 数据重构：估值定中枢 × 趋势折扣；取代旧 Q1~Q5/B1~B2/阶梯/定投分档）----------
{
  const ST = CFG.strategy || {};
  const tiers = ST.pbTiers || [[20, 0.50], [40, 0.45], [60, 0.35], [80, 0.25], [100, 0.15]];
  const pb = evaOut.ok ? +(evaOut.pb * 100).toFixed(1) : null;
  const tier = pb === null ? null : (tiers.find(([hi]) => pb < hi) || tiers[tiers.length - 1]);
  const refC = refs[ST.trendRef || '510300'] || {};
  const maN = ST.trendMa || 200;
  const maVal = maN === 200 ? refC.ma200 : null;
  const trendOn = maVal !== null && maVal !== undefined && refC.price !== null ? refC.price > maVal : null;
  const damp = ST.trendOffFactor ?? 0.55;
  const eqBase = tier ? tier[1] : null;
  const eqTarget = eqBase === null ? null : +(eqBase * (trendOn ? 1 : damp) * 100).toFixed(2);
  const wideShare = ST.wideShare ?? 0.6, techShare = ST.techShare ?? 0.4;
  const curPct = +(E / TOT * 100).toFixed(2);
  const gapPp = eqTarget === null ? null : +(eqTarget - curPct).toFixed(2);
  const db = ST.deadbandPp ?? 5;
  const act = gapPp === null ? false : Math.abs(gapPp) > db;
  const needYuan = eqTarget === null ? null : +((eqTarget / 100) * TOT - E).toFixed(0);
  const single = needYuan === null ? null : Math.floor(Math.abs(needYuan) * (ST.maxSingleTradeOfGap ?? 0.5) / 100) * 100;
  out.strategyTarget = {
    pbPct: pb, tierThreshold: tier ? tier[0] : null, eqBasePct: eqBase === null ? null : +(eqBase * 100).toFixed(0),
    trendRef: ST.trendRef || '510300', trendMa: maN, trendOn, trendOffFactor: damp,
    eqTargetPct: eqTarget, curEqPct: curPct, gapPp, deadbandPp: db, actNow: act, needYuan, singleTrade: single,
    wideTargetYuan: eqTarget === null ? null : +(eqTarget / 100 * TOT * wideShare).toFixed(0),
    techTargetYuan: eqTarget === null ? null : +(eqTarget / 100 * TOT * techShare).toFixed(0),
    wideCurYuan: +(E - Tech).toFixed(0), techCurYuan: +Tech.toFixed(0),
    note: pb === null ? 'PB 分位未取到 → 不出目标仓（按 §4 降级，只写事实）'
      : `PB 分位 ${pb}% → 档位 ${(eqBase * 100).toFixed(0)}%｜${ST.trendRef || '510300'} ${refC.price} vs MA${maN} ${maVal} → 趋势${trendOn ? '开（系数 1.0）' : `关（×${damp}）`} → **目标权益 ${eqTarget}%**｜实际 ${curPct}%｜差 ${gapPp > 0 ? '+' : ''}${gapPp}pp ${act ? '＞' : '≤'} 死区 ${db}pp → **${act ? (gapPp > 0 ? '买入' : '卖出') + ' ' + Math.abs(needYuan) + ' 元（本次单笔 ≤' + single + ' 元）' : '不动作'}**`
  };
}
fs.writeFileSync(DIR + '.tmp_calc.json', JSON.stringify(out, null, 1));
fs.writeFileSync(DIR + '.tmp_raw.json', JSON.stringify(R));

// ---------- 9. 人读摘要（报告可直接引用；时间预算超标自动告警）----------
const L = [];
L.push(`[引擎] ${out.clock.start} 启动 → ${out.clock.landed} 落盘，取数 ${out.clock.fetchSec}s（${keys.length} 项并行）｜数据源 行情=${src.quote} 日K=${src.kline} 板块f62=${boardOK ? '东财OK' : '未获取到→Q4无法验证'}｜净值 ${navOK ? '5/5 全部取到' : '有缺失→只允许赎回不允许申购'}`);
if (process.env.INTRADAY === '1' && out.clock.landed > '14:46:30' && out.clock.landed < '15:10:00') L.push(`  ⚠️ 超出 §B 取数预算（目标 14:46:30 前落盘，实际 ${out.clock.landed}）→ 报告降级表必须写明原因，并核对是否触及 14:55/14:58 线`);
if (src.quote.indexOf('腾讯') > -1) L.push('  ⚠️ 行情走腾讯备用源：量比已由腾讯日K自算（近似口径、标注来源）；两市成交额口径需标注「腾讯备用源，实时性未与东财交叉验证」');
if (!boardOK) L.push('  ⚠️ 板块 f62 未获取到 → 按 §4：Q4 资金门判定为「无法验证」，S1 只能走价格-量能分支并记 S1±；「东财资金流中断」须写进 20:00 版补取清单');
if (!navOK) L.push('  ⚠️ 有基金真实净值未取到 → 按 §4：现值改用上一交易日真实净值并标注「基准净值滞后」，**本轮动作只允许赎回，不允许申购**');
if (CFG.regime) { const _st = regime.state === 'up' ? '上行' : (regime.state === 'down' ? '下行' : '中性'); L.push(`[状态] **${_st}态**（510300 ${regime.c} vs MA120 ${regime.m120}、MA60 ${regime.m60}；连上 ${regime.above} 日／连下 ${regime.below} 日，需连续 ${regime.conf} 日确认）→ 权益目标 ${(regime.tier.eqTarget * 100)}%｜科技 ≤权益 ${(regime.tier.techOfEquity * 100)}% 且 ≤总资产 ${(regime.tier.techOfTot * 100)}%｜阶梯 ${regime.tier.ladder ? '启用' : '停用'}｜B1/B2 新增 ${regime.tier.b1b2 ? '启用' : '停用'}`); }
L.push(`[仓位] E ${out.E}｜Tech ${out.Tech}（${out.techPct}%）｜TOT ${out.TOT}｜权益占比 ${out.eqPct}%｜两市成交额 ${out.twoVolYi === null ? '未取到' : (out.twoVolYi / 1e4).toFixed(2) + ' 万亿＝' + out.twoVolYi + ' 亿（口径＝上证综指+深证综指、不含北交所；量能门见下一行 [成交额门]）'}｜⚠️ E 口径＝档案第一节份额；若第一节尚未扣减已提交赎回，E/Tech/占比/40%上限全部偏高 → 见下方「近 3 日待确认」告警`);
L.push(`[成交额门] 近 60 日均额 ${out.tvMean60 === null ? '未取到（历史序列缺失）' : out.tvMean60 + ' 万亿'}｜Q3/B2 门：${out.tvGateQ3 ? `${out.tvGateQ3.usedYi} 万亿 vs 门槛 ${out.tvGateQ3.thrYi}（${out.tvGateQ3.basis}）→ **${out.tvGateQ3.pass ? '过门' : '未过'}**` : '成交额未取到'}｜Q5 门：${out.tvGateQ5 ? `${out.tvGateQ5.usedYi} vs ${out.tvGateQ5.thrYi}（${out.tvGateQ5.basis}）→ ${out.tvGateQ5.pass ? '**缩量成立**' : '不成立'}` : '未取到'}｜⚠️ 盘中已按 ÷${TH.turnover.intradayFactor ?? 0.93} 折算全日`);
L.push(`[回撤] **Q2 状态：${out.q2.state === 'restrict' ? '只减不加' : '正常'}**｜战略口径＝252 日高水位回撤 ${out.q2.dd252 === null ? '**样本不足（' + out.q2.n252 + '/252 点，盘中不算此读数）**' : '**' + out.q2.dd252 + '%**'}（**合成序列：按当前份额回溯，峰值 ${out.q2.peak252}@${out.q2.peakDate} 为虚拟值、非账户历史实值**；进 ≤${out.q2.enterPct}%／出 ≥${out.q2.exitPct}%／连续 ${out.q2.confirmDays} 日收盘确认，当前进入计数 ${out.q2.enterStreak}、退出计数 ${out.q2.exitStreak}；锁仓线＝权益 ≥${(out.q2.lockOnlyIfEquityAbove * 100).toFixed(0)}% 才锁新增申购，低于则只提示）${out.q2.confirmedToday ? '' : '⚠️ 盘中不写状态（以 20:45 --navfull 确认为准）'}｜战术口径（只展示、不入闸门）30 交易日 ${out.dd30band.lo}%（估算带 ${out.dd30band.lo}~${out.dd30band.hi}，窗口峰 ${out.dd30trading.peak}@${out.dd30trading.peakDate}；窗口内最差 ${out.dd30trading.worst}%@${out.dd30trading.trough}＝历史谷值，禁止抄作现值）｜22 交易日对照 ${out.dd22cur}%`);
if (evaOut.ok) L.push(`[估值] 沪深300 PB分位 ${(evaOut.pb * 100).toFixed(1)}%（PB ${evaOut.pbVal}）｜PE分位 ${(evaOut.pe * 100).toFixed(1)}%（PE ${evaOut.peVal}）｜数据 ${evaOut.date}（T-1，蛋卷）｜§1.4 定投档：PB→${evaOut.pbTier}／PE→${evaOut.peTier}${evaOut.note ? '｜' + evaOut.note : ''} → **本周 ${evaOut.amount} 元**（标的 广发沪深300ETF联接C（002987）；仅周一/顺延交易日执行）`);
else L.push(`[估值] 未获取到（${evaOut.err}）→ §1.4 定投当日不投，报告须写明「估值数据未取到」`);
const _wd = today ? new Date(today + 'T12:00:00+08:00').getDay() : null;
// 定投日＝本周第一个交易日（周一；周一休市顺延到本周首个交易日），不再只认"是不是周一"
const _klD = kl['1.510300'] ? kl['1.510300'].map(x => x.d) : [];
const _ti = today ? _klD.indexOf(today) : -1;
const _prevWd = _ti > 0 ? new Date(_klD[_ti - 1] + 'T12:00:00+08:00').getDay() : null;
const _isDcaDay = _wd === 1 || _prevWd === 5;
const _wdName = w => w === null || w === undefined ? '?' : '日一二三四五六'[w];
L.push(`[定投日] 今日 ${today || '未知'} 周${_wdName(_wd)}（上一交易日周${_wdName(_prevWd)}）→ ${_isDcaDay ? '**是本周首个交易日＝定投日（14:45 卡须出定投动作）**' : '不是定投日（本周已有交易日，本节金额仅提示、不产生动作）'}｜本周定投已用 ${dcaUsedThisWeek} 笔（规则上限 1 笔）`);
L.push(`[缺口分批] ${out.gap.enabled ? '**本周 ' + out.gap.amount + ' 元**（' + out.gap.reason + '；约 ' + out.gap.batches + ' 批、封顶 ' + out.gap.cap + ' 元/周）' : '未启动（' + out.gap.reason + '）'}｜G40（0.40×TOT−E）＝${out.gap.g40}｜到档位目标（${out.gap.eqTargetPct}%）剩余 ${out.gap.roomTarget}｜PB 分位 ${out.gap.pbPct === null || out.gap.pbPct === undefined ? '—' : (out.gap.pbPct * 100).toFixed(1) + '%'}（门槛 <${CFG.dca.gap.pbMaxPct}%）`);
if (CFG.ladder && CFG.ladder.enabled) { const ld = out.ladder, broke = ld.broke || []; L.push(`[左侧阶梯] 510300 现 ${ld.px}（${ld.pxBasis || ''}；锚 ${CFG.ladder.anchor.date} 收 ${CFG.ladder.anchor.close}）｜档位 ${CFG.ladder.tiers.map(t => '−' + t.drop + '%:' + t.at).join('／')}｜已破 ${broke.length ? '−' + broke.join('%、−') + '%' : '无'}${ld.enabled ? ' → **本次可补 ' + ld.amt + ' 元**（−' + ld.tier + '% 档；**台账若无「阶梯」行才执行，每档只做一次**）' : (ld.reason ? ' → 不补（' + ld.reason + '）' : (broke.length ? ' → 不补（权益已到 ' + (ld.hardCapEq * 100).toFixed(0) + '% 硬顶）' : ' → 不补（未破档：现价仍高于 −5% 档 ' + (CFG.ladder.tiers[0].at) + '）'))}${ld.room !== undefined ? '｜距 ' + (ld.hardCapEq * 100).toFixed(0) + '% 硬顶还剩 ' + ld.room + ' 元' : ''}`); }
L.push(`[换仓§1.4f] ${out.swap.paused ? '**暂停**（' + out.swap.reason + '）' : '**可执行 ≤' + out.swap.max + ' 元**'}｜${out.swap.from}→${out.swap.to}｜权益 ${out.swap.eqPct}%（档位目标 ${out.swap.eqTargetPct}%）｜上限＝min(007045现值40% ${out.swap.cap40}，002987 到权益40%余量 ${out.swap.capConc})｜**先建仓后换仓，不得与 §1.4h 同日**`);
L.push(`[再平衡§1.2] ${out.rebalance.triggered ? '**触发：需卖出 ' + out.rebalance.need + ' 元**' : '未触发'}｜权益 ${out.rebalance.eqPct}% vs 阈值 ${out.rebalance.triggerPct}% → 目标 ${out.rebalance.targetPct}%｜${out.rebalance.note}${out.rebalance.plan.length ? '｜计划 ' + out.rebalance.plan.map(p => `${p.name}（${p.code}）${p.amt} 元≈${p.shares} 份（单笔上限 ${p.cap40}）`).join('；') : ''}`);
L.push(`[策略目标] ${out.strategyTarget.note}${out.strategyTarget.eqTargetPct === null ? '' : `｜结构 宽基 ${(out.strategyTarget.wideTargetYuan / 1e4).toFixed(1)} 万／科技 ${(out.strategyTarget.techTargetYuan / 1e4).toFixed(1)} 万；现 宽基 ${(out.strategyTarget.wideCurYuan / 1e4).toFixed(1)} 万／科技 ${(out.strategyTarget.techCurYuan / 1e4).toFixed(1)} 万`}`);
L.push(`[额度] 科技上限 ${(out.techCap * 100).toFixed(0)}%×E｜科技余量 ${out.techSwap}（新增申购封顶 ${out.techNew}）｜减仓档 X(${(out.reduceAt * 100).toFixed(0)}%)=${out.redeemCap}｜X(${(out.reduceLo * 100).toFixed(0)}%)=${out.redeemLo}（⚠️ 两档 ≤0 时写「占比已达标、无须减仓」，禁止输出负数当动作；r 随 §1.4j 档位走，不再固定 0.50/0.45）｜50%余量 ${out.b50}｜40%余量 ${out.b40}｜65%余量 ${out.b65}（仅披露、非闸门）｜子弹上限 ${out.BULLET_CAP}`);
L.push(`[回撤线] 252 日高水位×0.9 = ${out.unblockE === null ? '样本不足、不计算' : out.unblockE + '（现 E ' + out.E + '，' + (out.E >= out.unblockE ? '高出 ' : '低于 ') + Math.abs(out.E - out.unblockE).toFixed(0) + ' 元）'}｜仅披露读数：Q2 已改为迟滞状态机，回本线不再解锁「只减不加」`);
if (out.corr.portVol !== null) L.push(`[相关] 基金间近 ${out.corr.win} 日共同样本 ${out.corr.nUsed} 个交易日（净值点 ${out.corr.navPts}${out.corr.nUsed < 60 ? '；⚠️ 共同样本不足 60 日 → 相关/组合波动只作方向参考，定案值以 20:00 版 --navfull 为准' : ''}）｜组合日波动 ${out.corr.portVol}%（σ 按近 ${CORR_WIN} 日算）vs 完全无关假设 ${out.corr.indepVol}%＝放大 ${(out.corr.portVol / out.corr.indepVol).toFixed(2)} 倍｜**等价独立标的数 ≈ ${out.corr.nEq}（不是 5 只）**｜按 corr≥0.80 连通归并＝${out.corr.corrGroups.length} 个敞口${out.corr.corrGroups.length <= 2 ? '（"有效独立敞口"此前按共用参照标的估为 2 个，实测更集中）' : ''}`);
L.push(`  参照标的 60 日相关：${Object.keys(out.corr.refs).map(a => `${a}~${Object.keys(out.corr.refs[a]).map(b => `${b}:${out.corr.refs[a][b]}`).join(' ')}`).join('｜')}`);
L.push(`  基金间 60 日相关：${Object.keys(out.corr.funds).map(a => Object.keys(out.corr.funds[a]).filter(b => b > a).map(b => `${a}~${b}:${out.corr.funds[a][b]}`).join(' ')).filter(Boolean).join('｜')}`);
if (NAV_FULL) L.push(`  [--navfull] 净值补翻 ${navFullPages} 页（每只 ${Object.values(R).length ? '' : ''}目标 ${NAV_PAGES} 页＝280 点）`);
if (blocked.length) L.push(`[台账屏蔽（v1.4.4：仅申购侧）] 申购间隔未满，本次不得再申购：${blocked.join('、')}`);
if (redeemUnblocked.length) L.push(`[赎回已解禁（v1.4.4）] 以下标的的旧「下一笔最早日期」只约束申购，赎回可执行（前置＝上一笔回报已确认＋本笔份额 ≤ 台账核对值＋单笔 ≤ 现值 40%＋S ≤ 成熟额度 M）：${redeemUnblocked.join('、')}`);
if (ndUnparsed.length) L.push(`  ⚠️ 台账**申购行**的「下一笔同标的最早日期」读不出日期（${ndUnparsed.join('、')}）→ 这些标的可能未被自动屏蔽，报告须人工核对 5 交易日间隔（**赎回行不再检查此列**：v1.4.4 起该间隔只约束申购）`);
const stalePending = [...new Set(ledger.filter(l => isRedeem(l) && /待确认|待到账/.test(l.status) && today && (new Date(today) - new Date(l.date)) / 864e5 <= 3).map(l => l.code))];
if (stalePending.length) L.push(`  ⚠️ 台账近 3 日内有「待确认／待到账」的赎回行（${stalePending.join('、')}）→ **第一节份额可能尚未下调**（20:00 版按「等平台份额核对」策略会推迟改写）→ 报告必须并列「赎回前／赎回后」两套口径并取较小值出数；10-29 的 +12,762 元与 11-02 的 +4,520 元两次假缺口均由该滞后产生，其数值实为当日已赎金额本身`);
if (uncertain.length) L.push(`[存疑待回报] 这些标的的在途委托状态未经用户确认：${uncertain.join('、')} → 动作前必须在傻瓜条里先问一句`);
for (const c in out.V) { const v = out.V[c]; if (v.error) { L.push(`  ${c} ${v.error}`); continue; } L.push(`  ${v.name}（${c}）基准 ${v.base}@${v.fsrq} → ${v.isReal ? '**当日真实净值定案（未推算）**' : '推算 ' + v.est + '［' + v.lo + '~' + v.hi + '］'}参照 ${v.refName} ${v.refChg}% β${v.beta} σ${v.sigma} corr${v.corr} α${v.alpha === null ? '—' : v.alpha + '%'} t${v.tAlpha === null || v.tAlpha === undefined ? '—' : v.tAlpha}${v.coefWarn ? ' ⚠️β漂移>0.15 已改用兜底' : ''}${v.usedFb ? ' ⚠️回归失败用兜底' : ''}｜现值 ${v.val} 占权益 ${(v.val / out.E * 100).toFixed(2)}%｜40%上限 ${v.cap40}（≈${(v.cap40 / v.est).toFixed(0)}份）｜1万元≈${v.sharesFor10k}份｜SGZT:${v.sgzt}`); }
for (const cd in out.refs) { const r = out.refs[cd]; L.push(`  参照 ${r.name}（${cd}）${r.price} ${r.chg}% 量比${r.liangbi}｜vs5日均额 ${r.amtVs5dPct}%｜MA20 ${r.vma20}% MA120 ${r.vma120}%｜250低(前) ${r.min250prev} 今日创新低=${r.newLow} 连续创250日收盘新低 ${r.newLowStreak250}日｜低于前3日收盘 ${r.belowPrev3Days}日 3日累计 ${r.cumDrop3d}% → q1Alt=${r.q1Alt}（v4.9 起按 newLowStreak250≥3 真口径构造；低于前3日收盘天数仅辅助显示、不参与判级）｜距高点 ${r.vhigh250}%`); }
const dimTxt = Object.entries(out.refs).filter(([, r]) => r.dims).map(([cd, r]) => {
  const f = v => v === true ? '+' : (v === false ? '−' : '?');
  return `${cd} ${f(r.dims.trend)}${f(r.dims.volume)}${f(r.dims.momentum)}${f(r.dims.oscillator)}（MA5偏离${r.vma5}% MACD ${r.dif}/${r.dea}/柱${r.hist} ${r.histConverging ? '改善' : '恶化'} ${r.macdCross} RSI${r.rsi14}）`;
});
L.push(`[多维度] 判读顺序=价｜量｜动能｜摆动（+为转正、−为未转正、?为数据缺失）；资金维由报告从方向候选池记录表填。${dimTxt.join(' ｜ ')}`);
L.push(`[板块f62] ${Object.values(out.sect).map(v => `${v.f14}:${(v.f62 / 1e8).toFixed(2)}亿(f184 ${v.f184}%｜板块${v.f3}%)`).join(' ') || '未获取到'}`);
{
  const etfF62 = ['510300', '512480', '588080', '588170'].map(c => { const s = snap[c]; return s && s.f62 !== undefined && s.f62 !== null ? `${c}:${(s.f62 / 1e8).toFixed(2)}亿(f184 ${s.f184 === undefined ? '—' : s.f184}%)` : null; }).filter(Boolean);
  if (etfF62.length) L.push(`[ETF资金] ${etfF62.join(' ')}（东财 f62，ETF 口径；与板块 f62 不可混用）`);
}
L.push(`[f62连续] session=${out.f62.session}｜close 记录 ${out.f62.closeDays} 天${out.f62.lastClose ? '（最近 ' + out.f62.lastClose + (out.f62.todayConfirmed ? '，含今日收盘' : '，今日收盘值未写入') + '）' : '（尚无收盘记录，本条从今晚 20:00 版开始累积）'}｜BK1326 连续 ${out.f62.streak.BK1326} 日正（近5日 ${out.f62.pos5.BK1326} 正 / ${out.f62.strong5.BK1326} 日\\|f184\\|>0.5%）｜BK1325 连续 ${out.f62.streak.BK1325} 日正（近5日 ${out.f62.pos5.BK1325} 正 / ${out.f62.strong5.BK1325} 日强）→ **Q4 ${out.f62.q4 ? '成立（S1）' : (out.f62.q4Partial ? '仅 2 日 → S1±' : '不成立')}**${out.f62.closeDays < 3 ? '；⚠️ 历史不足 3 天，Q4 需继续累积（不得用盘中值冒充收盘序列）' : ''}｜近6日 BK1326/BK1325：${out.f62.recent.join(' ')}`);
L.push(`[趋势] 512480 分时 ${out.trend.n || 0} 根 ${out.trend.from || ''}→${out.trend.to || ''} 尾值 ${out.trend.tail || ''} ${out.trend.error || ''}`);
if (out.board !== 'skipped' && !out.board.indIn.length) L.push('  ⚠️ 全市场行业/概念榜未取到（东财 clist 对本机全链路失效：带 ut 参数／82.push2／push2delay 均返回空，而同一时刻 ulist 正常 → 接口级失效、非解析 bug，2026-11-02 复现）→ 报告 ④ 须写「全市场榜＝未获取到」，资金流只用细分板块 f62／f184');
console.log(L.join('\n'));
if (out.board && out.board !== 'skipped') console.log('[榜单] 行业流入 ' + out.board.indIn.slice(0, 5).join(' ') + ' ｜ 行业流出 ' + out.board.indOut.slice(0, 5).join(' ') + '\n[榜单] 概念流入 ' + out.board.cptIn.slice(0, 5).join(' ') + ' ｜ 概念流出 ' + out.board.cptOut.slice(0, 5).join(' '));
console.log('写入 .tmp_calc.json / .tmp_raw.json（交付后需删除）');
