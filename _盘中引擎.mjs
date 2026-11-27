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
const NO_BOARD = process.argv.slice(2).includes('--no-board');
const NAV_FULL = process.argv.slice(2).includes('--navfull');
const NAV_PAGES = NAV_FULL ? 14 : 3;
const sleep = ms => new Promise(r => setTimeout(r, ms));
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
const CASH = grab(/可用现金\s*\|\s*(\d+)/) ?? 170000;
const BULLET_CAP = grab(/可动用子弹上限\s*\|\s*(\d+)/) ?? 110000;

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
const TECH = ['007301', '011609', '025209'];
const refOf = { '002987': '510300', '007045': '510300', '007301': '512480', '011609': '588080', '025209': '512480' };
const FB = {
  '002987': { beta: 0.983, alpha: 0.015, sigma: 0.119, corr: 0.995 },
  '007045': { beta: 1.155, alpha: 0.105, sigma: 0.327, corr: 0.971 },
  '007301': { beta: 0.957, alpha: 0.009, sigma: 0.399, corr: 0.993 },
  '011609': { beta: 0.930, alpha: -0.007, sigma: 0.224, corr: 0.997 },
  '025209': { beta: 0.917, alpha: 0.044, sigma: 1.320, corr: 0.929 }
};
const MK_SEC = [ // 观察/参照标的（沪 sh / 深 sz）
  { em: '1.000001', tx: 'sh000001', nm: '上证指数' }, { em: '0.399106', tx: 'sz399106', nm: '深证综指' },
  { em: '1.000300', tx: 'sh000300', nm: '沪深300' }, { em: '1.000688', tx: 'sh000688', nm: '科创50' },
  { em: '1.510300', tx: 'sh510300', nm: '沪深300ETF华泰柏瑞' }, { em: '1.512480', tx: 'sh512480', nm: '半导体ETF国联安' },
  { em: '1.588080', tx: 'sh588080', nm: '科创50ETF易方达' }, { em: '1.588170', tx: 'sh588170', nm: '科创半导体ETF华夏' },
  { em: '1.512800', tx: 'sh512800', nm: '银行ETF华宝' }, { em: '1.510880', tx: 'sh510880', nm: '红利ETF华泰柏瑞' },
  { em: '1.512890', tx: 'sh512890', nm: '红利低波ETF华泰柏瑞' }, { em: '1.512760', tx: 'sh512760', nm: '芯片ETF国泰' },
  { em: '1.518880', tx: 'sh518880', nm: '黄金ETF华安' }, { em: '1.515220', tx: 'sh515220', nm: '煤炭ETF国泰' }
];
const K_EM = ['1.510300', '1.512480', '1.588080', '1.588170', '1.512800', '1.512890'];
const K_TX = ['sh510300', 'sh512480', 'sh588080', 'sh588170', 'sh512800', 'sh512890'];
const BK = [['BK1326', '半导体设备'], ['BK1325', '半导体材料'], ['BK1036', '半导体'], ['BK1331', '数字芯片设计'],
['BK1329', '集成电路制造'], ['BK1328', '封测'], ['BK1137', '存储芯片'], ['BK1134', '算力概念'], ['BK1039', '电子化学品Ⅱ'], ['BK0475', '银行Ⅱ'], ['BK0434', '煤炭（已知接口长期不返回，仅占位）']];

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
    await new Promise(x => setTimeout(x, 300));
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
    out[m[1]] = { name: f[1], code: f[2], price: +f[3], prevClose: +f[4], chg: +f[31], chgPct: +f[32], high: +f[33], low: +f[34], amountYuan: +f[37] * 1e4, turnover: +f[38], ts: f[30] };
  }
  return Object.keys(out).length ? out : null;
}
// 腾讯前复权日K：[date, open, close, high, low, volume(手)]
async function txKline(code) {
  const r = await get(`https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${code},day,,,280,qfq`, { Referer: 'https://gu.qq.com/' }, true);
  if (r.status !== 200) return null;
  try {
    const j = JSON.parse(r.body);
    const arr = j.data[code].qfqday || j.data[code].day;
    if (!arr || !arr.length) return null;
    return arr.map(x => ({ d: x[0], c: +x[2], vol: +x[5] * 100, amt: +x[2] * +x[5] * 100 }));
  } catch (e) { return null; }
}

// ---------- 4. 并行取数（主源东财，全部同时发起；净值独立）----------
const jobs = {};
jobs.snapEm = jget(`https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&secids=${MK_SEC.map(x => x.em).join(',')}&fields=f12,f14,f2,f3,f6,f8,f10,f124`, MK);
jobs.bkEm = jget(`https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&secids=${BK.map(b => '90.' + b[0]).join(',')}&fields=f12,f14,f3,f62,f184`, MK);
for (const s of K_EM) jobs['k' + s] = jget(`https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${s}&fields1=f1,f2,f3&fields2=f51,f53,f57&klt=101&fqt=1&end=20500101&lmt=280`, MK);
jobs.trend = jget('https://push2his.eastmoney.com/api/qt/stock/trends2/get?secid=1.512480&fields1=f1,f2,f3,f7&fields2=f51,f53,f55,f56&iscr=0&ndays=1', MK);
for (const h of holdings) jobs[`n${h.code}1`] = jget(`https://api.fund.eastmoney.com/f10/lsjz?fundCode=${h.code}&pageIndex=1&pageSize=20`, FU, 4);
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
        secIds[m.em] = { f12: (m.em.split('.')[1]), f14: m.nm + '（腾讯备用源）', f2: t.price, f3: t.chgPct, f6: t.amountYuan, f8: t.turnover, f10: null, f124: null, prevClose: t.prevClose };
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
    o = { beta, alpha, sigma: Math.sqrt(res.reduce((a, r) => a + r * r, 0) / (n - 2)), corr: sxy / Math.sqrt(sxx * syy), n };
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
  const histConverging = iL >= 3 && Math.abs(histA[iL]) < Math.abs(histA[iL - 1]);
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
    momentum: difA.length ? (difA[iL] > deaA[iL] && histConverging) : null,             // 动能：DIF>DEA 且柱体收敛
    oscillator: rsi14 !== null ? (rsi14 > 30 && rsi14 < 70) : null,                     // 摆动：脱离超卖且未超买
    fund: null,                                                                          // 资金：由方向候选池记录表填（引擎不跨日存连续性）
  };
  refs[cd] = {
    name: sn ? sn.f14 : null, price, chg: sn ? sn.f3 : null, liangbi: sn ? sn.f10 : null, amount: todayAmt, turnover: sn ? sn.f8 : null,
    ma20: m(20), ma120: m(120), vma20: price && m(20) ? +((price / m(20) - 1) * 100).toFixed(2) : null,
    vma120: price && m(120) ? +((price / m(120) - 1) * 100).toFixed(2) : null,
    min250prev: Math.min(...lows), newLow: price !== null && price < Math.min(...lows),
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
const twoVol = snap['000001'] && snap['399106'] ? (snap['000001'].f6 + snap['399106'].f6) : null;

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
  const xs = [], ys = [];
  for (let i = 0; i < da.length; i++) { const y = mb.get(da[i]); if (y !== undefined) { xs.push(ca[i]); ys.push(y); } }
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
const corr = { win: CORR_WIN, navPts: holdings.map(h => `${h.code}:${funds[h.code]?.n || 0}`).join('/'), nUsed: Math.min(...holdings.map(h => (fundRet[h.code] || []).length)), refs: corrRefs, funds: corrFunds, portVol, indepVol, nEq, corrGroups };
const ndOf = (l) => (String(l.next).match(/\d{4}-\d{2}-\d{2}/) || [])[0] || null;
// v1.4.4（2026-10-27，依用户「宁愿少赚也不要多亏」＋「根据你的判断来」授权）：
// ≥5 交易日间隔只约束申购（防冲动摊平、配合月度 ≤2 笔）；赎回不再进屏蔽名单，
// 改由报告层执行两条替代前置＝「回报前置（状态不得为存疑/未回报）」＋「份额实数校验（S ≤ 台账交叉核对值）」。
const isBuySide = (l) => /申购|买入/.test(String(l.action)) && !/定投/.test(String(l.action));
const blocked = ledger.filter(l => isBuySide(l) && ndOf(l) && ndOf(l) > today).map(l => `${l.code}(${l.action}，下一笔最早 ${ndOf(l)})`);
const redeemUnblocked = ledger.filter(l => !isBuySide(l) && ndOf(l) && ndOf(l) > today).map(l => `${l.code}(${l.action}，旧间隔至 ${ndOf(l)}→v1.4.4 起赎回不受间隔限制，仍需回报前置＋份额校验)`);
const ndUnparsed = ledger.filter(l => isBuySide(l) && !ndOf(l) && !/未执行|未提交|不适用|无限制|不设间隔/.test(l.status + ' ' + l.next)).map(l => l.code);
const uncertain = ledger.filter(l => l.status.includes('存疑')).map(l => l.code);

// ---------- §1.4 宽基定投：估值分位分档（蛋卷 SH000300，T-1 口径）----------
const evaRaw = (R.evaHs300 && R.evaHs300.d && R.evaHs300.d.result_code === 0) ? R.evaHs300.d.data : null;
const evaTier = p => p >= 0.75 ? { n: '暂停', a: 0 } : p >= 0.50 ? { n: '半额', a: 200 } : p >= 0.25 ? { n: '正常', a: 400 } : p >= 0.10 ? { n: '加倍', a: 800 } : { n: '三倍', a: 1200 };
let evaOut;
if (!evaRaw || !Number.isFinite(+evaRaw.pb_percentile) || !Number.isFinite(+evaRaw.pe_percentile)) {
  evaOut = { ok: false, err: R.evaHs300 ? (R.evaHs300.err || 'result_code≠0/字段缺失') : '未取到' };
} else {
  const pbPct = +evaRaw.pb_percentile, pePct = +evaRaw.pe_percentile;
  const pbT = evaTier(pbPct), peT = evaTier(pePct);
  let amt = pbT.a, note = '';
  if (pePct >= 0.75 && amt > 400) { amt = 400; note += '｜PE 分位≥75% → 上限 400'; }
  if (Math.abs(pePct - pbPct) > 0.30) { amt = Math.round((pbT.a + peT.a) / 2 / 100) * 100; note = `PE/PB 背离 ${(Math.abs(pePct - pbPct) * 100).toFixed(1)}pp → 取两档中位`; }
  const y = String(today).slice(0, 4);
  let fullDate = /^\d{2}-\d{2}$/.test(String(evaRaw.date)) ? `${y}-${evaRaw.date}` : String(evaRaw.date);
  if (fullDate > String(today)) fullDate = `${+y - 1}-${evaRaw.date}`;
  const prevTD = (typeof kl !== 'undefined' && kl['1.510300'] && kl['1.510300'].length >= 2) ? kl['1.510300'].slice(-2)[0].d : null;
  const stale = prevTD ? (fullDate < prevTD) : ((new Date(today) - new Date(fullDate)) / 864e5 > 7);
  evaOut = { ok: !stale, stale, pb: pbPct, pe: pePct, peVal: evaRaw.pe, pbVal: evaRaw.pb, date: evaRaw.date, fullDate, pbTier: pbT.n, peTier: peT.n, amount: amt, note };
  if (stale) evaOut.err = `数据日期 ${fullDate} 早于 T-3`;
}

const out = {
  clock: { start: hhmmss(new Date(T0)), landed: hhmmss(), fetchSec: +((Date.now() - T0) / 1000).toFixed(1), todayKlineDate: today, snapshotTs: snap['510300']?.f124 ? new Date(snap['510300'].f124 * 1000).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) : null },
  source: src, boardOK, navOK,
  twoVolYi: twoVol ? +(twoVol / 1e8).toFixed(1) : null,
  idx: { sh: snap['000001'], szc: snap['399106'], hs300: snap['000300'], kc50: snap['000688'] },
  V, E: +E.toFixed(2), Elo: +Elo.toFixed(2), Ehi: +Ehi.toFixed(2), Tech: +Tech.toFixed(2), TOT: +TOT.toFixed(2), CASH, BULLET_CAP,
  eqPct: +(E / TOT * 100).toFixed(2), techPct: +(Tech / E * 100).toFixed(2),
  b50: +(0.5 * TOT - E).toFixed(0), b65: +(0.65 * TOT - E).toFixed(0), techSwap: +(0.65 * E - Tech).toFixed(0), techNew: +((0.65 * E - Tech) / 0.35).toFixed(0),
  redeem50: +((Tech - 0.5 * E) / 0.5).toFixed(0), redeem45: +((Tech - 0.45 * E) / 0.55).toFixed(0),
  dd30trading: dd30, dd22natural: dd22, dd30band: { lo: +((Elo / dd30.peak - 1) * 100).toFixed(2), hi: +((Ehi / dd30.peak - 1) * 100).toFixed(2) },
  dd22cur: +((Elo / dd22.peak - 1) * 100).toFixed(2),
  perFundDD, unblockE: +(dd30.peak * 0.9).toFixed(2),
  refs, sect, blocked, uncertain, corr, navFullPages, valuation: evaOut,
  trend: (R.trend.d?.data?.trends || []).length ? (() => { const t = R.trend.d.data.trends.map(s => s.split(',')); return { n: t.length, from: t[0][0], to: t[t.length - 1][0], tail: t.slice(-3).map(x => `${x[0].slice(11)} ${x[2]}`) }; })() : { error: '分时未获取到' },
  board: NO_BOARD ? 'skipped' : {
    indIn: (R.i1.d?.data?.diff || []).slice(0, 8).map(d => `${d.f14}:${(d.f62 / 1e8).toFixed(1)}亿(${d.f3}%)`),
    indOut: (R.i0.d?.data?.diff || []).slice(0, 8).map(d => `${d.f14}:${(d.f62 / 1e8).toFixed(1)}亿(${d.f3}%)`),
    cptIn: (R.c1.d?.data?.diff || []).slice(0, 8).map(d => `${d.f14}:${(d.f62 / 1e8).toFixed(1)}亿(${d.f3}%)`),
    cptOut: [...(R.c0.d?.data?.diff || [])].sort((a, b) => a.f62 - b.f62).slice(0, 8).map(d => `${d.f14}:${(d.f62 / 1e8).toFixed(1)}亿(${d.f3}%)`)
  }
};
fs.writeFileSync(DIR + '.tmp_calc.json', JSON.stringify(out, null, 1));
fs.writeFileSync(DIR + '.tmp_raw.json', JSON.stringify(R));

// ---------- 9. 人读摘要（报告可直接引用；时间预算超标自动告警）----------
const L = [];
L.push(`[引擎] ${out.clock.start} 启动 → ${out.clock.landed} 落盘，取数 ${out.clock.fetchSec}s（${keys.length} 项并行）｜数据源 行情=${src.quote} 日K=${src.kline} 板块f62=${boardOK ? '东财OK' : '未获取到→Q4无法验证'}｜净值 ${navOK ? '5/5 全部取到' : '有缺失→只允许赎回不允许申购'}`);
if (process.env.INTRADAY === '1' && out.clock.landed > '14:46:30' && out.clock.landed < '15:10:00') L.push(`  ⚠️ 超出 §B 取数预算（目标 14:46:30 前落盘，实际 ${out.clock.landed}）→ 报告降级表必须写明原因，并核对是否触及 14:55/14:58 线`);
if (src.quote.indexOf('腾讯') > -1) L.push('  ⚠️ 行情走腾讯备用源：**无量比字段**，Q1 放量判定只能使用「成交额 vs 近5日均额 >+20%」一条；两市成交额口径需标注「腾讯备用源，实时性未与东财交叉验证」');
if (!boardOK) L.push('  ⚠️ 板块 f62 未获取到 → 按 §4：Q4 资金门判定为「无法验证」，S1 只能走价格-量能分支并记 S1±；「东财资金流中断」须写进 20:00 版补取清单');
if (!navOK) L.push('  ⚠️ 有基金真实净值未取到 → 按 §4：现值改用上一交易日真实净值并标注「基准净值滞后」，**本轮动作只允许赎回，不允许申购**');
L.push(`[仓位] E ${out.E}｜Tech ${out.Tech}（${out.techPct}%）｜TOT ${out.TOT}｜权益占比 ${out.eqPct}%｜两市成交额 ${out.twoVolYi} 亿（**口径＝档案第一节份额；若第一节尚未扣减已提交赎回，E/Tech/占比/40%上限全部偏高 → 见下方「近 3 日待确认」告警**）`);
L.push(`[回撤] **今日读数（判级用）30交易日 ${out.dd30band.lo}%**（估算带 ${out.dd30band.lo}~${out.dd30band.hi}，窗口高点 ${out.dd30trading.peak}@${out.dd30trading.peakDate}；⚠️ 窗口内最差 ${out.dd30trading.worst}%@${out.dd30trading.trough}＝历史谷值，**不是今日回撤，禁止抄作现值**）｜对照口径 30自然日≈22交易日 今日 ${out.dd22cur}%（窗口最差 ${out.dd22natural.worst}%@${out.dd22natural.trough}）｜>10% 只减不加（按今日读数判定，与 [撤销线] 同口径）：${out.dd30band.lo < -10 ? '是' : '否'}${out.dd30trading.worst < -10 ? '｜注：窗口内曾破 10%' : ''}`);
if (evaOut.ok) L.push(`[估值] 沪深300 PB分位 ${(evaOut.pb * 100).toFixed(1)}%（PB ${evaOut.pbVal}）｜PE分位 ${(evaOut.pe * 100).toFixed(1)}%（PE ${evaOut.peVal}）｜数据 ${evaOut.date}（T-1，蛋卷）｜§1.4 定投档：PB→${evaOut.pbTier}／PE→${evaOut.peTier}${evaOut.note ? '｜' + evaOut.note : ''} → **本周 ${evaOut.amount} 元**（标的 广发沪深300ETF联接C（002987）；仅周一/顺延交易日执行）`);
else L.push(`[估值] 未获取到（${evaOut.err}）→ §1.4 定投当日不投，报告须写明「估值数据未取到」`);
const _wd = today ? new Date(today + 'T12:00:00+08:00').getDay() : null;
const _isMon = _wd === 1;
L.push(`[定投日] 今日 ${today || '未知'} 是周${_wd === null ? '?' : '日一二三四五六'[_wd]} → ${_isMon ? '**是定投日（14:45 卡须出定投动作）**' : '不是定投日（本节金额仅提示，不产生动作；遇节假日顺延由规则 §1.4 判断）'}`);
L.push(`[额度] X(0.50)=${out.redeem50}｜X(0.45)=${out.redeem45}｜50%余量 ${out.b50}｜65%余量 ${out.b65}｜科技换仓 ${out.techSwap}｜科技新增 ${out.techNew}｜子弹上限 ${out.BULLET_CAP}`);
L.push(`[撤销线] 回撤收敛回 −10% 需 E ≥ ${out.unblockE}（现 ${out.E}，差 ${+(out.unblockE - out.E).toFixed(0)} 元）`);
if (out.corr.portVol !== null) L.push(`[相关] 基金间共同样本 ${out.corr.nUsed} 个交易日（净值点 ${out.corr.navPts}${NAV_FULL ? '' : '；未加 --navfull 只取到 20 点 → 盘中版此读数样本不足、只作方向参考，定案值以 20:00 版 --navfull 为准'}）｜组合日波动 ${out.corr.portVol}%（σ 按近 ${CORR_WIN} 日算）vs 完全无关假设 ${out.corr.indepVol}%＝放大 ${(out.corr.portVol / out.corr.indepVol).toFixed(2)} 倍｜**等价独立标的数 ≈ ${out.corr.nEq}（不是 5 只）**｜按 corr≥0.80 连通归并＝${out.corr.corrGroups.length} 个敞口${out.corr.corrGroups.length <= 2 ? '（"有效独立敞口"此前按共用参照标的估为 2 个，实测更集中）' : ''}`);
L.push(`  参照标的 60 日相关：${Object.keys(out.corr.refs).map(a => `${a}~${Object.keys(out.corr.refs[a]).map(b => `${b}:${out.corr.refs[a][b]}`).join(' ')}`).join('｜')}`);
L.push(`  基金间 60 日相关：${Object.keys(out.corr.funds).map(a => Object.keys(out.corr.funds[a]).filter(b => b > a).map(b => `${a}~${b}:${out.corr.funds[a][b]}`).join(' ')).filter(Boolean).join('｜')}`);
if (NAV_FULL) L.push(`  [--navfull] 净值补翻 ${navFullPages} 页（每只 ${Object.values(R).length ? '' : ''}目标 ${NAV_PAGES} 页＝280 点）`);
if (blocked.length) L.push(`[台账屏蔽（v1.4.4：仅申购侧）] 申购间隔未满，本次不得再申购：${blocked.join('、')}`);
if (redeemUnblocked.length) L.push(`[赎回已解禁（v1.4.4）] 以下标的的旧「下一笔最早日期」只约束申购，赎回可执行（前置＝上一笔回报已确认＋本笔份额 ≤ 台账核对值＋单笔 ≤ 现值 40%＋S ≤ 成熟额度 M）：${redeemUnblocked.join('、')}`);
if (ndUnparsed.length) L.push(`  ⚠️ 台账**申购行**的「下一笔同标的最早日期」读不出日期（${ndUnparsed.join('、')}）→ 这些标的可能未被自动屏蔽，报告须人工核对 5 交易日间隔（**赎回行不再检查此列**：v1.4.4 起该间隔只约束申购）`);
const stalePending = [...new Set(ledger.filter(l => !isBuySide(l) && /待确认|待到账/.test(l.status) && (new Date(today) - new Date(l.date)) / 864e5 <= 3).map(l => l.code))];
if (stalePending.length) L.push(`  ⚠️ 台账近 3 日内有「待确认／待到账」的赎回行（${stalePending.join('、')}）→ **第一节份额可能尚未下调**（20:00 版按「等平台份额核对」策略会推迟改写）→ 报告必须并列「赎回前／赎回后」两套口径并取较小值出数；10-29 的 +12,762 元与 11-02 的 +4,520 元两次假缺口均由该滞后产生，其数值实为当日已赎金额本身`);
if (uncertain.length) L.push(`[存疑待回报] 这些标的的在途委托状态未经用户确认：${uncertain.join('、')} → 动作前必须在傻瓜条里先问一句`);
for (const c in out.V) { const v = out.V[c]; if (v.error) { L.push(`  ${c} ${v.error}`); continue; } L.push(`  ${v.name}（${c}）基准 ${v.base}@${v.fsrq} → ${v.isReal ? '**当日真实净值定案（未推算）**' : '推算 ' + v.est + '［' + v.lo + '~' + v.hi + '］'}参照 ${v.refName} ${v.refChg}% β${v.beta} σ${v.sigma} corr${v.corr}${v.coefWarn ? ' ⚠️β漂移>0.15 已改用兜底' : ''}${v.usedFb ? ' ⚠️回归失败用兜底' : ''}｜现值 ${v.val} 占权益 ${(v.val / out.E * 100).toFixed(2)}%｜40%上限 ${v.cap40}（≈${(v.cap40 / v.est).toFixed(0)}份）｜1万元≈${v.sharesFor10k}份｜SGZT:${v.sgzt}`); }
for (const cd in out.refs) { const r = out.refs[cd]; L.push(`  参照 ${r.name}（${cd}）${r.price} ${r.chg}% 量比${r.liangbi}｜vs5日均额 ${r.amtVs5dPct}%｜MA20 ${r.vma20}% MA120 ${r.vma120}%｜250低(前) ${r.min250prev} 今日创新低=${r.newLow} 连续创250日收盘新低 ${r.newLowStreak250}日｜低于前3日收盘 ${r.belowPrev3Days}日 3日累计 ${r.cumDrop3d}% → q1Alt=${r.q1Alt}（v4.9 起按 newLowStreak250≥3 真口径构造；低于前3日收盘天数仅辅助显示、不参与判级）｜距高点 ${r.vhigh250}%`); }
const dimTxt = Object.entries(out.refs).filter(([, r]) => r.dims).map(([cd, r]) => {
  const f = v => v === true ? '+' : (v === false ? '−' : '?');
  return `${cd} ${f(r.dims.trend)}${f(r.dims.volume)}${f(r.dims.momentum)}${f(r.dims.oscillator)}（MA5偏离${r.vma5}% MACD ${r.dif}/${r.dea}/柱${r.hist} ${r.histConverging ? '收敛' : '扩张'} ${r.macdCross} RSI${r.rsi14}）`;
});
L.push(`[多维度] 判读顺序=价｜量｜动能｜摆动（+为转正、−为未转正、?为数据缺失）；资金维由报告从方向候选池记录表填。${dimTxt.join(' ｜ ')}`);
L.push(`[板块f62] ${Object.values(out.sect).map(v => `${v.f14}:${(v.f62 / 1e8).toFixed(2)}亿(f184 ${v.f184}%｜板块${v.f3}%)`).join(' ') || '未获取到'}`);
L.push(`[趋势] 512480 分时 ${out.trend.n || 0} 根 ${out.trend.from || ''}→${out.trend.to || ''} 尾值 ${out.trend.tail || ''} ${out.trend.error || ''}`);
if (out.board !== 'skipped' && !out.board.indIn.length) L.push('  ⚠️ 全市场行业/概念榜未取到（东财 clist 对本机全链路失效：带 ut 参数／82.push2／push2delay 均返回空，而同一时刻 ulist 正常 → 接口级失效、非解析 bug，2026-11-02 复现）→ 报告 ④ 须写「全市场榜＝未获取到」，资金流只用细分板块 f62／f184');
console.log(L.join('\n'));
if (out.board && out.board !== 'skipped') console.log('[榜单] 行业流入 ' + out.board.indIn.slice(0, 5).join(' ') + ' ｜ 行业流出 ' + out.board.indOut.slice(0, 5).join(' ') + '\n[榜单] 概念流入 ' + out.board.cptIn.slice(0, 5).join(' ') + ' ｜ 概念流出 ' + out.board.cptOut.slice(0, 5).join(' '));
console.log('写入 .tmp_calc.json / .tmp_raw.json（交付后需删除）');
