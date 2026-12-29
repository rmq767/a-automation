// _盘中引擎.mjs v1.3 —— A股日报 盘中/盘后常驻取数+计算引擎
// 用法：node _盘中引擎.mjs            并行取数 + 全部计算 → 输出 .tmp_calc.json + 人读摘要（净值 3 页＝60 点，盘中快）
//       node _盘中引擎.mjs --no-board  跳过行业/概念资金流榜
//       node _盘中引擎.mjs --navfull   盘后专用：净值串行补翻到 14 页＝280 点（满足 自动化指令.md §3 C 步的净值闸门；东财 f10 会限流，故串行+间隔，约 +60s）
// 主源：东财 push2/push2his；**任一环节失败自动切腾讯 qt.gtimg.cn / web.ifzq.gtimg.cn（GBK 数字字段可直接解析）**。
// 板块 f62 无腾讯等价口径 → 失败即标「未获取到」，不得用近似值冒充（v6.0 起资金流只作展示，不入判据）。
// 份额/名称一律从 持仓档案.md 解析；「在途/近期委托台账」自动转成屏蔽名单，防止同标的重复动作。
// v1.2（2026-11-04 审计落地）：① 新增 --navfull；② 新增相关矩阵输出（知识库 02 §7 自 2026-10-15 起的建议，纯本地计算零新增请求）。
// v6.0（2026-11-30 数据重构）：引擎只保留**一套决策**＝`[策略目标]`（PB 分位定档 × 510300 趋势折扣，5pp 死区）。
// v6.3（2026-12-01 用户指令）：复核日闸门取消（checkEveryTradingDays=1），每交易日按差额判定；20 日仅作模型纸面复议周期。
// v7.6（2026-12-03 审计修复）：① 成交额/f62 收盘档改为「按快照时间判定」（快照日期=today 且 ≥14:57），不再只看 INTRADAY 环境变量；
//   ② 新增历史数据/交易日历.json（每次运行由 510300 日K 补写），A0 缺口自愈改用它做基准。
//   已删除 Q1~Q5／B1-B2／左侧阶梯／定投分档／缺口分批／成交额门／f62-f184 资金门／252 日回撤闸门／55% 再平衡／14:45 盘中卡的**全部计算与摘要行**，
//   旧键也不再读 _参数.json（参数文件同步清理）。取数、净值推算、相关矩阵、参照技术位等**纯读数**保留，但不参与动作。
// 退出码：0 正常｜3 行情日K 三源覆盖不齐、或末根K线日期≠今天（非补做）→ 报告只能写「未能取到实时行情」，禁止给买卖动作
// v7.20（2026-12-29）：新增 历史数据/基金净值历史.json——任何模式先并入本地净值历史再算（盘中也能按完整 252 日窗口算黄金回撤）；
//   --navfull 且非补做时将各基金真实历史净值按日期合并落盘（只写 API 真实行）。
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// v7.3（2026-12-03）路径参数化：环境变量 A_STOCK_DIR > 脚本所在目录 > 本地旧路径
const DIR = process.env.A_STOCK_DIR
  ? (process.env.A_STOCK_DIR.endsWith('/') ? process.env.A_STOCK_DIR : process.env.A_STOCK_DIR + '/')
  : path.dirname(fileURLToPath(import.meta.url)) + '/';
// v1.6：阈值/档位/上限/参照映射/兜底β 一律读 _参数.json（单一事实源），引擎内不再写死
const CFG = JSON.parse(fs.readFileSync(DIR + '_参数.json', 'utf8'));
const NO_BOARD = process.argv.slice(2).includes('--no-board');
const NAV_FULL = process.argv.slice(2).includes('--navfull');
const NAV_PAGES = NAV_FULL ? 14 : 3;
// v7.8：`--asof YYYY-MM-DD` 指定复盘日（默认＝日K最新根）。用于 §0.2 缺口自愈「补做 P 日」：
// 补做时运行日 T 的实时涨跌不能用来推算 P 日净值，否则 E 会变成「T 日估算值」而不是 P 日真实值。
const ASOF_ARG = (() => { const i = process.argv.indexOf('--asof'); const v = i > -1 ? process.argv[i + 1] : null; return v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null; })();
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
const TECH = CFG.techCodes;
const refOf = CFG.refOf;
// v7.15（2026-12-25）：三腿＋黄金条件触发。
// 常驻持仓＝档案解析出的 holdings（当前 5 只）；若档案尚未录入 027138 份额，
// 引擎在「低波份额=0」时按参数（lowVolShare=15%）计算目标与缺口，仍可出分批建仓计划。
// 黄金 000217 为条件触发的非权益对冲位，不计入 E、不计入三腿结构权重。
const LOW_VOL_CODE = CFG.strategy?.lowVolCode ?? '027138';
const GOLD_CODE = CFG.strategy?.goldCode ?? '000217';
// 低波/黄金的参照标的必须在 refOf 中，否则 β 回归无参照 → fail-closed
for (const c of [LOW_VOL_CODE, GOLD_CODE]) if (!refOf[c]) { console.error(`FATAL: _参数.json refOf 缺少 ${c} 的参照标的映射`); process.exit(2); }
// v7.17（2026-12-25 晚审查修复）：虚拟持仓（027138/000217）必须在**取数队列构造之前**追加到 holdings——
// 原实现把这段放在 `Promise.all` 之后（原 531-534 行），导致 `jobs['n0271381']`/`jobs['n0002171']` 从未被发起，
// 净值请求队列只有档案的 5 只 → 027138/000217 永远「净值未获取到」→ navEstimated=true → 强制不动作（12-25 晚实测）。
// 现改为「按当前持仓动态取数」：档案解析 + 参数推导的虚拟持仓，统一在取数前并入 holdings。
const EXTRA_NAV_CODES = [];
if (!holdings.some(h => h.code === LOW_VOL_CODE)) EXTRA_NAV_CODES.push(LOW_VOL_CODE);
if (!holdings.some(h => h.code === GOLD_CODE)) EXTRA_NAV_CODES.push(GOLD_CODE);
for (const c of EXTRA_NAV_CODES) holdings.push({ name: c === LOW_VOL_CODE ? '广发中证红利低波动指数C' : '华安黄金ETF联接C', code: c, invest: 0, cost: 0, shares: 0, virtual: true });
// v7.13（2026-12-18）：兜底 β 改为「种子＋状态文件」——旧版只有 `_参数.json` 手写一条路径、没有任何代码写入方，
// 于是 2026-10-14 之后再未更新（64 天），而它恰恰只在「净值缺失／回归样本不足」时出场。
// 现：`_参数.json` 的 fallbackBeta／fallbackBetaAsOf 退回**种子**（仅当状态文件缺该只时生效）；
//     `历史数据/兜底β.json` 由引擎在「--navfull＋非补做＋配对≥40」时逐只回写（含 asOf），兜底值随主线走。
const FB_SEED = CFG.fallbackBeta || {};
const FB_STORE = DIR + '历史数据/兜底β.json';
const FB_MAX_AGE = CFG.fallbackBetaMaxAgeDays ?? 30;
let fbStore = null;
try { fbStore = JSON.parse(fs.readFileSync(FB_STORE, 'utf8')); } catch (e) { fbStore = null; }
const FB = {};
for (const h of holdings) {
  const s = fbStore?.beta?.[h.code], seed = FB_SEED[h.code];
  const e = (s && s.asOf && Number.isFinite(s.beta)) ? { ...(seed || {}), ...s, src: '状态文件' }
    : (seed && Number.isFinite(seed.beta)) ? { ...seed, asOf: CFG.fallbackBetaAsOf ?? null, src: '_参数.json 种子' }
      : null;
  // 兜底系数缺失＝回归失败时无系数可用 → E 会变成 NaN 而不报错，故在此 fail-closed
  if (!e) { console.error(`FATAL: 兜底 β 缺失（${h.code} ${h.name}）：_参数.json fallbackBeta 与 历史数据/兜底β.json 均无该只，回归失败时无法估算`); process.exit(2); }
  FB[h.code] = e;
}
const MK_SEC = CFG.observe.mkSec;
const K_EM = CFG.observe.kline;
const K_TX = K_EM.map(em => (MK_SEC.find(m => m.em === em) || {}).tx).filter(Boolean);
const BK = CFG.observe.board;   // BK0434（煤炭）已在 参数.observe.boardDisabled 停用，不再占位请求

// ---------- 3. 取数工具 ----------
function get(url, h, isBuf, timeoutMs = 7000, deadlineAt = 0) {
  return new Promise(r => {
    let done = false, hardT = null;
    const finish = o => { if (done) return; done = true; if (hardT) clearTimeout(hardT); r(o); };
    const req = https.get(url, { headers: Object.assign({ 'User-Agent': 'Mozilla/5.0' }, h || {}) }, res => {
      const b = []; res.on('data', d => b.push(d));
      res.on('end', () => finish({ status: res.statusCode, body: Buffer.concat(b).toString(isBuf ? 'latin1' : 'utf8') }));
    });
    // 注意：https 的 setTimeout 走的是 socket 空闲计时，TLS 握手阶段计时会被重置（实测 1200ms 实际约 2.4s）。
    // 带 deadlineAt 时另加一条硬定时器，保证单次尝试绝对不超过 deadline（预算才真正封得住）。
    const tmo = deadlineAt ? Math.max(120, Math.min(timeoutMs, deadlineAt - Date.now())) : timeoutMs;
    req.setTimeout(tmo, () => { req.destroy(); finish({ status: 0, error: 'timeout' }); });
    if (deadlineAt) hardT = setTimeout(() => { req.destroy(); finish({ status: 0, error: 'deadline' }); }, Math.max(120, deadlineAt - Date.now()));
    req.on('error', e => finish({ status: 0, error: e.message }));
  });
}
// v7.15（2026-12-21）：可选「总耗时预算」——有的接口单次成功率极低（板块 f62 实测约 1/12），
// 需要更多次重试，但重试不能把整轮取数拖长（并行窗口里它最长，会顶住落盘时刻）。带预算时：
// ① 单次超时 = min(tryTimeoutMs, 剩余预算)；② 退避 = min(400×(i+1), backoffCapMs)；
// ③ 剩余预算不足以再放一次尝试（或再等一次退避）即收手 → **总耗时不超 budgetMs**。
async function jget(url, h, tries = 3, opt = {}) {
  const t0 = Date.now();
  const budget = opt.budgetMs > 0 ? opt.budgetMs : 0;
  const tmoMax = opt.tryTimeoutMs > 0 ? opt.tryTimeoutMs : 7000;
  const cap = opt.backoffCapMs > 0 ? opt.backoffCapMs : 0;
  const left = () => (budget ? budget - (Date.now() - t0) : Infinity);
  const budgetEnd = budget ? t0 + budget : 0;
  let err = '', attempts = 0;
  for (let i = 0; i < tries; i++) {
    const remain = left();
    if (remain <= 150) break;                              // 预算见底：不再发起
    attempts = i + 1;
    // 单次尝试的硬截止 = min(本次超时上限, 预算终点) → 总耗时才真正不越 budgetMs
    const r = await get(url, h, false, Math.min(tmoMax, remain), budgetEnd ? Math.min(budgetEnd, Date.now() + tmoMax) : 0);
    if (r.status === 200 && r.body && r.body.length > 30) { try { return { d: JSON.parse(r.body), err: null, attempts, ms: Date.now() - t0 }; } catch (e) { err = 'parse'; } } else err = r.error || 'http' + r.status;
    const wait = cap ? Math.min(400 * (i + 1), cap) : 400 * (i + 1);
    if (left() - wait <= 150) break;                       // 等一下就会超预算：收手
    await sleep(wait);
  }
  return { d: null, err, attempts, ms: Date.now() - t0 };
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
// 新浪日K（第三备用源，不复权）：[{day, close, volume(股)}]
// v7.11（2026-12-15）：云端新出口 IP 下东财 push2his 直接断连（Empty reply）、腾讯 ifzq 全站返回
// WAF 501 拦截页 → 两源同时不可达会令引擎退出码 3。实测新浪 getKLineData 可用，仅作第三兜底；
// 该序列不复权，日K元数据里必须标注来源，报告降级表同步披露。
async function sinaKline(code) {
  const u = `https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData?symbol=${code}&scale=240&ma=no&datalen=300`;
  for (let t = 0; t < 3; t++) {
    const r = await get(u, { Referer: 'https://finance.sina.com.cn/' }, false);
    if (r.status === 200 && r.body && r.body.trim().startsWith('[')) {
      try {
        const arr = JSON.parse(r.body);
        if (arr && arr.length) return arr.map(x => ({ d: x.day, c: +x.close, vol: +x.volume, amt: +x.close * +x.volume }));
      } catch (e) { /* 落到重试 */ }
    }
    await sleep(500 * (t + 1));
  }
  return null;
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

// ---------- 3b. v7.12（2026-12-15 审阅结论）：新浪兜底序列不复权 → 除权跳空 fail-closed ----------
// 300 根窗口内一旦出现除权级跳空（单日跌幅 >25%，或比参照指数 510300 同日多跌 >15pp／多涨 >25pp＝「与参照指数走势严重不符」），
// 即剪断序列、只保留跳空之后的根。剪断后不足 200／250 根时 MA200、250 日高等技术位一律 null，
// 趋势按「数据缺失」处理 → trendKnown=false → eqTarget=null。宁可不出结论，也不出错结论。
// 注：① 不做任何复权推算（无分红/拆分数据，自造复权因子风险更大）；
//     ② 偏离判定非对称——除权只会让价格向下跳，向上只在反向拆分（份额合并）时才出现，故上阈值放宽到 25pp，
//        避免把 20% 涨跌幅限制内的科创/半导体 ETF 涨停日误判为除权（2026-11-04 588170 +20% 曾误报）。
const SINA_GAP_DROP = 25;      // 单日跌幅阈值（%）
const SINA_GAP_DEV_DN = 15;    // 比参照指数同日多跌的阈值（%）
const SINA_GAP_DEV_UP = 25;    // 比参照指数同日多涨的阈值（%）（正常 ETF 涨跌幅上限 20%，不会误伤）
function findGapIndex(bars, refBars) {
  const refC = new Map((refBars || []).map(x => [x.d, x.c]));
  for (let i = 1; i < bars.length; i++) {
    const p0 = bars[i - 1].c, p1 = bars[i].c;
    if (!(p0 > 0) || !(p1 > 0)) return i;                       // 价格异常同样按跳空处理（保守）
    const r = (p1 / p0 - 1) * 100;
    if (r <= -SINA_GAP_DROP) return i;
    const r0 = refC.get(bars[i - 1].d), r1 = refC.get(bars[i].d);
    if (r0 > 0 && r1 > 0) {
      const dev = r - (r1 / r0 - 1) * 100;
      if (dev <= -SINA_GAP_DEV_DN || dev >= SINA_GAP_DEV_UP) return i;
    }
  }
  return -1;
}
// 取数台账：.tmp_* 交付后即删，来源必须留痕（每次运行追加一行）
const TAKEF = DIR + '历史数据/取数台账.jsonl';
function appendTakeLog(rec) {
  try {
    fs.appendFileSync(TAKEF, JSON.stringify({ ts: new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }), ...rec }) + '\n');
  } catch (e) { /* 台账写失败不影响主流程 */ }
}

// ---------- 4. 并行取数（主源东财，全部同时发起；净值独立）----------
const jobs = {};
jobs.snapEm = jget(`https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&secids=${MK_SEC.map(x => x.em).join(',')}&fields=f12,f14,f2,f3,f6,f8,f10,f62,f137,f184,f124`, MK);
// v7.16（2026-12-22）：板块 f62 改「两段式」取数。实测（经 §9.1 代理，2026-12-21 上午 32 次）该接口
// 单次成功率 p≈0.19，且失败**成片、窗口相关**（4 组紧堆 8 次分别为 0/8、4/8、0/8、2/8），
// 所以「8 次全挤在 10s 内」＝在同一窗口里多问几遍，收益有限。改为：
//   ① 紧堆段（随主并行窗口跑）：3 次、10s 预算、单次超时 1.2s、退避封顶 600ms
//      → 正常日子第 1 次就中，**零额外耗时**；全失败路径 ≤ 3×1.2＋0.4＋0.6 ≈ 4.6s。
//   ② 跨窗口段：其余取数全部跑完后再补 2 轮，每轮前各等 12s（换时间窗再问），每轮 3 次、3s 预算。
//      最坏 +2×(12＋3.0) ≈ 30s。**总失败路径额外 ≈ 35s**，正常路径 0s。
// 取不到仍按 v7.14 声明缺数；本段只提高「拿到」的概率，不引入任何替代口径。
const F62_URL = `https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&secids=${BK.map(b => '90.' + b[0]).join(',')}&fields=f12,f14,f3,f62,f184`;
const F62_S1 = { tries: 3, opt: { budgetMs: 10000, tryTimeoutMs: 1200, backoffCapMs: 600 } };
const F62_S2 = { rounds: 2, gapMs: 12000, tries: 3, opt: { budgetMs: 3000, tryTimeoutMs: 1200, backoffCapMs: 400 } };
const f62Try = { stage1: null, stage2: [] };
jobs.bkEm = jget(F62_URL, MK, F62_S1.tries, F62_S1.opt);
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
// v7.12：日K 逐标的记账（来源／剪断位置），供兜底披露、技术位 fail-closed 与取数台账使用
const kmeta = {};
for (let i = 0; i < K_EM.length; i++) {
  const s = K_EM[i], o = R['k' + s];
  if (o.d?.data?.klines) { kl[s] = o.d.data.klines.map(x => { const p = x.split(','); return { d: p[0], c: +p[1], amt: +(p[2] || 0) }; }); kmeta[s] = { src: '东财', cut: null }; }
}
if (Object.keys(kl).length < K_EM.length) {
  src.kline = Object.keys(kl).length ? '东财push2+腾讯补' : '腾讯(备用)';
  const need = K_EM.filter(s => !kl[s]).map((_, j) => K_TX[K_EM.indexOf(_)]);
  const ks = await Promise.all(need.map(c => txKline(c)));
  need.forEach((code, idx) => { const key = '1.' + code.slice(2); if (ks[idx]) { kl[key] = ks[idx]; kmeta[key] = { src: '腾讯', cut: null }; } });
  // 腾讯也不可达时启用第三兜底（新浪·不复权）
  const miss2 = K_EM.filter(s => !kl[s]).map(s => K_TX[K_EM.indexOf(s)]);
  if (miss2.length) {
    const ks2 = await Promise.all(miss2.map(c => sinaKline(c)));
    const gotSina = [];
    miss2.forEach((code, idx) => { const key = '1.' + code.slice(2); if (ks2[idx]) { kl[key] = ks2[idx]; kmeta[key] = { src: '新浪', cut: null }; gotSina.push(key); } });
    if (gotSina.length) src.kline = (Object.keys(kl).length > miss2.length ? src.kline + '+' : '') + '新浪(兜底·不复权)';
    // 剪断除权跳空：510300 是趋势参照 → 先按单日跌幅剪它，再把它（剪断后）当其余标的的同日偏离基准
    if (gotSina.length) {
      const order = gotSina.includes('1.510300') ? ['1.510300', ...gotSina.filter(k => k !== '1.510300')] : gotSina;
      for (const key of order) {
        // 300 根内可能不止一次除权（拆分+分红）：逐次剪到最后一个跳空，剪完再扫，保证保留段口径一致
        let bars = kl[key], dropped = 0, at = null;
        for (;;) {
          const gi = findGapIndex(bars, key === '1.510300' ? null : kl['1.510300']);
          if (gi <= 0) break;
          dropped += gi; at = bars[gi].d; bars = bars.slice(gi);
        }
        if (at) { kmeta[key].cut = { at, dropped }; kl[key] = bars; }
      }
    }
  }
}
// v7.12 全有或全无：日K 覆盖不齐（任一参照标的缺失）即 exit 3，禁止给出任何买卖动作
const K_MISS = K_EM.filter(s => !kl[s]);
if (K_MISS.length) {
  const missCd = K_MISS.map(s => s.split('.')[1]);
  console.error(`FATAL: 行情日K覆盖不齐（东财 push2his + 腾讯 + 新浪三源仍缺 ${missCd.join('、')}），本次不得给出任何买卖动作`);
  appendTakeLog({ result: 'fatal', reason: 'kline-coverage', missing: missCd, quote: src.quote, kline: src.kline });
  process.exit(3);
}

// ---------- 4c. 板块 f62 第二段：跨窗口补两轮（v7.16）----------
// 走到这里时其余取数（行情／日K／净值／估值／榜单）已全部落定，跨窗口补取不再拖慢它们；
// 仍取不到就当缺数处理（v7.14），不阻塞、不替代。每次尝试与结果逐段落台账，
// 便于事后判断「紧堆就中了」还是「跨窗口才拿到」。
f62Try.stage1 = {
  attempts: R.bkEm.attempts ?? 0, ok: !!R.bkEm.d?.data?.diff, err: R.bkEm.err ?? null,
  ms: R.bkEm.ms ?? null, tries: F62_S1.tries, budgetMs: F62_S1.opt.budgetMs,
};
if (!f62Try.stage1.ok) {
  for (let round = 1; round <= F62_S2.rounds; round++) {
    await sleep(F62_S2.gapMs);
    const rr = await jget(F62_URL, MK, F62_S2.tries, F62_S2.opt);
    f62Try.stage2.push({ round, gapMs: F62_S2.gapMs, attempts: rr.attempts ?? 0, ok: !!rr.d?.data?.diff, err: rr.err ?? null, ms: rr.ms ?? null });
    if (rr.d?.data?.diff) { R.bkEm = rr; break; }
  }
}
const f62Fetch = {
  stage1: f62Try.stage1,
  stage2: f62Try.stage2,
  attempts: (f62Try.stage1.attempts || 0) + f62Try.stage2.reduce((t, x) => t + (x.attempts || 0), 0),
  elapsedMs: (f62Try.stage1.ms || 0) + f62Try.stage2.reduce((t, x) => t + (x.gapMs || 0) + (x.ms || 0), 0),
  result: f62Try.stage1.ok ? 'stage1' : (f62Try.stage2.some(x => x.ok) ? 'stage2' : 'failed'),
};

if (R.bkEm.d?.data?.diff) for (const x of R.bkEm.d.data.diff) (secIds[x.f12] = x);
const sect = {}; for (const x of (R.bkEm.d?.data?.diff || [])) sect[x.f12] = x;
const boardOK = !!(R.bkEm.d?.data?.diff);

const today = kl['1.510300'].slice(-1)[0].d;
// v7.8：复盘日＝--asof 指定值（补做历史日）或今日。today 仍是真实运行日，用于落库/日历/快照判定。
const ASOF = ASOF_ARG || today;
const IS_BACKFILL = !!(ASOF && today && ASOF !== today);

// ---------- 5a. v7.12 末根K线日期闸门（fail-closed）----------
// 报告日期必须与日K末根同日，否则「报告写 T 日、数据其实是 T-1」会悄悄错一天。
// 补做模式（--asof P）例外：只要求日K覆盖到 P（含）之后，末根不必等于运行日。
const _todayCN = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
const _lastBar = {}; for (const s of K_EM) _lastBar[s.split('.')[1]] = kl[s][kl[s].length - 1].d;
const _dateBad = Object.entries(_lastBar).filter(([, d]) => IS_BACKFILL ? d < ASOF : d !== _todayCN);
if (_dateBad.length) {
  console.error(`FATAL: 日K末根日期校验失败（${IS_BACKFILL ? `补做日 ${ASOF}` : `今天 ${_todayCN}`}）：${_dateBad.map(([c, d]) => `${c}=${d}`).join('、')} → 本次不得给出任何买卖动作（防止报告日期错一天）`);
  appendTakeLog({ result: 'fatal', reason: 'kline-last-date', expect: IS_BACKFILL ? ASOF : _todayCN, lastBar: _lastBar, quote: src.quote, kline: src.kline });
  process.exit(3);
}

// ---------- 5b. v7.12 兜底机制化披露（报告降级表逐条抄录）----------
const _sinaCds = Object.keys(kmeta).filter(k => kmeta[k].src === '新浪').map(k => k.split('.')[1]);
if (_sinaCds.length) {
  console.error(`⚠️ 日K 走新浪兜底（不复权）：${_sinaCds.join('、')}（共 ${_sinaCds.length} 只）→ 报告降级表须逐字抄录本行`);
  const _cuts = Object.keys(kmeta).filter(k => kmeta[k].src === '新浪' && kmeta[k].cut)
    .map(k => `${k.split('.')[1]}（跳空 ${kmeta[k].cut.at}，剪掉前 ${kmeta[k].cut.dropped} 根、保留 ${kl[k].length} 根）`);
  console.error(_cuts.length
    ? `⚠️ 兜底序列检出除权级跳空→已剪断：${_cuts.join('、')}｜MA200/250日高等技术位按 null、趋势判「数据缺失」、eqTarget=null`
    : `⚠️ 兜底序列 300 根窗口内未检出除权级跳空（单日跌幅≤${SINA_GAP_DROP}%、较 510300 同日多跌≤${SINA_GAP_DEV_DN}pp／多涨≤${SINA_GAP_DEV_UP}pp）`);
}
// 取数台账：当日来源留痕（.tmp_* 交付后删除，避免无痕）
appendTakeLog({
  d: today, asof: ASOF, backfill: IS_BACKFILL, session: INTRADAY_MODE() ? 'intraday' : 'close',
  quote: src.quote, kline: src.kline,
  klineSrc: Object.fromEntries(K_EM.map(s => [s.split('.')[1], kmeta[s].src])),
  lastBar: _lastBar,
  f62: f62Fetch,
  sinaCut: Object.fromEntries(Object.keys(kmeta).filter(k => kmeta[k].cut).map(k => [k.split('.')[1], { gapAt: kmeta[k].cut.at, keptBars: kl[k].length }])),
});

const refPct = {};
for (const s in kl) { refPct[s] = {}; for (let i = 1; i < kl[s].length; i++) refPct[s][kl[s][i].d] = (kl[s][i].c / kl[s][i - 1].c - 1) * 100; }

// ---------- 5b. 收盘快照判定 + 交易日历（2026-12-03 审计修复）----------
// 原落库条件只看 INTRADAY 环境变量：任何「非盘中」的手动跑（如 13:56 补做）都会把半日成交额
// 与盘中 f62 写成 close 档，污染历史（12-03 已发生）。改为按快照自身时间判定。
const _ld = d => d.toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
const _hm = d => d.toLocaleTimeString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' }).slice(0, 5);
const snapTs = snap['510300']?.f124 ? new Date(snap['510300'].f124 * 1000) : null;
const isCloseSnapshot = !!today && (snapTs
  ? (_ld(snapTs) === today && _hm(snapTs) >= '14:57')
  : (_ld(new Date()) === today && _hm(new Date()) >= '15:05'));

// 交易日历：每次运行用 510300 日K（280 根）补写，供 A0 缺口自愈判定「上一交易日」。
// 不能用 两市成交额.json 当基准——该文件恰恰在「漏跑那天」不会更新，自愈会因此跳过缺口（12-02 已发生）。
const CALF = DIR + '历史数据/交易日历.json';
let calendar = [];
try {
  const klDates = (kl['1.510300'] || []).map(x => x.d).filter(Boolean);
  let prev = [];
  try { const j = JSON.parse(fs.readFileSync(CALF, 'utf8')); prev = Array.isArray(j.dates) ? j.dates : []; } catch (e) { /* 首次运行 */ }
  calendar = [...new Set([...prev, ...klDates])].sort();
  if (calendar.length !== prev.length || calendar[calendar.length - 1] !== prev[prev.length - 1]) {
    fs.writeFileSync(CALF, JSON.stringify({ updated: hhmmss(), last: calendar[calendar.length - 1] ?? null, dates: calendar.slice(-900) }));
  }
} catch (e) { /* 写盘失败不影响主流程 */ }

// ---------- 5c. f62 连续性台账（机器维护；方向候选池表降为展示）----------
// 此前 Q4「连续 ≥3 日为正」靠人手抄一张 60KB 的 markdown 表 → 时点混用、漏记、乱序。
// 现由引擎逐日写 f62_history.jsonl（intraday/close 两个 session），连续性只用 close 记录计算。
const F62F = DIR + 'f62_history.jsonl';
const f62Session = process.env.INTRADAY === '1' ? 'intraday' : 'close';
let f62Hist = [];
try { f62Hist = fs.readFileSync(F62F, 'utf8').trim().split('\n').filter(Boolean).map(x => JSON.parse(x)); } catch (e) { /* 首次运行 */ }
const dayBoards = {};
for (const b of BK) { const x = sect[b[0]]; if (x && x.f62 !== undefined) dayBoards[b[0]] = { f62: x.f62, f184: x.f184, f3: x.f3 }; }
// 收盘档只在「快照确为收盘」时写入；盘中跑（INTRADAY=1）仍写 intraday 档
if (today && (f62Session === 'intraday' || isCloseSnapshot) && Object.keys(dayBoards).length) {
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
// ---------- v7.14（2026-12-21）：f62 缺数「可读、可升级、可断言」 ----------
// 缺陷背景：此前只给 closeDays（累计收盘档条数）与 lastClose，报告端把 closeDays=11 当成「已 11 天」，
// 而真实连续缺失只有 3 个交易日（12-16~12-18）；缺数时既无升级告警也无机器断言 → 第 4 章可以含糊过去。
// 现按 `历史数据/交易日历.json` 逐日判定：连续缺失＝末段「无 close 档」的交易日数目（不是累计缺失总数，
// 12-04~12-14 那 7 天与 12-16 起的这一轮之间隔着 12-15 的成功记录，不得合并计数）。
const F62_ALERT_DAYS = CFG.f62StaleAlertTradingDays ?? 5;
{
  const cut = ASOF || today;
  // 盘中跑（未到收盘且非补做）时「今天」尚无收盘档，不能算作缺失，否则每天都会凭空多 1 天
  const excludeToday = !IS_BACKFILL && (f62Session === 'intraday' || !isCloseSnapshot) && !f62.todayConfirmed;
  const span = (Array.isArray(calendar) ? calendar : [])
    .filter(d => d <= cut && !(excludeToday && d === today));
  const closeSet = new Set(closes.map(r => r.d));
  const run = [];
  for (let i = span.length - 1; i >= 0 && !closeSet.has(span[i]); i--) run.unshift(span[i]);
  f62.missingTradingDays = run.length;
  f62.missingDates = run;
  f62.alertThreshold = F62_ALERT_DAYS;
  f62.alert = run.length >= F62_ALERT_DAYS;
  f62.pause = !boardOK || run.length > 0;       // true＝第 4 章必须声明「本章暂停」
}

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
// v7.15：低波/黄金虽未在档案持仓表（份额=0），但仍需取净值用于目标与触发判定。
// v7.17：虚拟持仓已在 §2（取数队列构造之前）并入 holdings，此处不再重复追加。
const funds = {};
for (const h of holdings) {
  const rows = []; let pageFails = 0;
  for (let pi = 1; pi <= NAV_PAGES; pi++) { const l = R[`n${h.code}${pi}`]?.d?.Data?.LSJZList; if (l && l.length) rows.push(...l); else if (pi === 1 || (NAV_FULL && R[`n${h.code}${pi}`] !== undefined)) pageFails++; }
  const clean = rows.filter(x => x.FSRQ).sort((a, b) => a.FSRQ < b.FSRQ ? 1 : -1);
  funds[h.code] = { latest: clean[0] || null, seq: clean.slice().reverse(), n: clean.length, pageFails };
}
// ---------- 6a. 净值历史本地落盘与合并（v7.20，2026-12-29）----------
// 背景：盘中默认只取 3 页＝60 个净值点 → 黄金触发「近 252 交易日权益高点」实际只按 60 日窗口算；
// 且净值历史不落盘，盘中/盘后口径不一致、无法复盘。现：任何模式先读本地历史并入 seq（按日期去重）；
// --navfull 且非补做时再把各基金真实历史净值按日期合并落盘（只追加/覆盖真实 API 行，不写推算值）。
const NAV_HIST_F = DIR + '历史数据/基金净值历史.json';
let navHist = null;
try { navHist = JSON.parse(fs.readFileSync(NAV_HIST_F, 'utf8')); } catch (e) { navHist = null; }
if (!navHist || typeof navHist.data !== 'object' || navHist.data === null) navHist = { note: '', data: {} };
for (const h of holdings) {
  const loc = navHist.data[h.code] || {};
  const have = new Set(funds[h.code].seq.map(x => x.FSRQ));
  const extra = Object.keys(loc)
    .filter(d => !have.has(d) && loc[d] && Number.isFinite(+loc[d].dwjz) && d <= today)
    .sort()
    .map(d => ({ FSRQ: d, DWJZ: String(loc[d].dwjz), JZZZL: loc[d].jzzzl ?? '' }));
  if (extra.length) {
    funds[h.code].seq = [...extra, ...funds[h.code].seq].sort((a, b) => a.FSRQ < b.FSRQ ? -1 : 1);
    funds[h.code].n = funds[h.code].seq.length;
  }
}
if (NAV_FULL && !IS_BACKFILL) {
  let navHistChanged = false;
  for (const h of holdings) {
    const seq = funds[h.code].seq.filter(x => x.FSRQ && x.FSRQ <= today && Number.isFinite(+x.DWJZ));
    if (!seq.length) continue;
    const map = navHist.data[h.code] || {};
    for (const x of seq) {
      const dwjz = +(+x.DWJZ).toFixed(4);
      const jz = x.JZZZL != null ? String(x.JZZZL) : '';
      if (!map[x.FSRQ] || map[x.FSRQ].dwjz !== dwjz || map[x.FSRQ].jzzzl !== jz) { map[x.FSRQ] = { dwjz, jzzzl: jz }; navHistChanged = true; }
    }
    const ks = Object.keys(map).sort();
    navHist.data[h.code] = ks.length > 1500 ? Object.fromEntries(ks.slice(-1500).map(d => [d, map[d]])) : map;
  }
  if (navHistChanged) {
    navHist.note = '机器写入（_盘中引擎.mjs §6 段）：--navfull 且非补做时将各基金真实历史净值（日期 → {dwjz,jzzzl}）按日期合并落盘；盘中/补做只读不写。用于黄金触发「近252交易日权益高点」在盘中也有完整历史，并供复盘/回测复用。人工勿手改。';
    navHist.updatedAt = new Date().toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' });
    try { fs.writeFileSync(NAV_HIST_F, JSON.stringify(navHist)); } catch (e) { console.warn('⚠️ 净值历史落盘失败：' + e.message); }
  }
}
// v7.12（2026-12-16 审计 P0-1）：navOK 语义修正。原 `every(h => funds[h.code].latest)` 只判「有净值行」，
// 净值全是 T-1 ＋ β 推算时仍报「5/5 全部取到」并照算金额。现改为**只认当日真实净值**：
// 判定用的净值行必须与 §7 现值基准行完全同源（补做取 seq 中 ≤ ASOF 的最后一条，否则取 latest），且 FSRQ = ASOF。
const navRowOf = h => {
  const f = funds[h.code];
  return IS_BACKFILL ? (f.seq.filter(x => x.FSRQ <= ASOF).pop() || f.latest) : f.latest;
};
const navRealCodes = holdings.filter(h => { const r = navRowOf(h); return !!r && r.FSRQ === ASOF; }).map(h => h.code);
const navEstCodes = holdings.filter(h => !navRealCodes.includes(h.code)).map(h => h.code);
const navOK = navEstCodes.length === 0;   // 仅「全部为当日真实净值」时为 true

// ---------- 6b. 可卖（成熟）份额 —— 持仓成本表.md 第一节「其中成熟份额」列 ----------
// v7.12（2026-12-16 审计 P0-4）：卖出腿原来只看 `val > 0`，没有任何「可卖量」校验——持仓未成熟的份额
// 卖出会被平台拒绝或按 1.5% 收费。唯一事实源＝`持仓成本表.md`（规则禁止在其他文件复制该表）。
// 解析规则：单元格以数字开头 → 取该数（如 002987「5,890.61 份全部成熟…」）；
// 否则若含「全部」→ 视为全部份额成熟；两者都不满足 → null（**不可卖**，卖出腿拒绝产出）。
const sellableShares = {};
try {
  const costTxt = fs.readFileSync(DIR + '持仓成本表.md', 'utf8');
  for (const line of costTxt.split('\n')) {
    const c = line.split('|').map(x => x.trim());
    if (c.length < 13 || !/^\d{6}$/.test(c[1])) continue;
    const code = c[1], cell = (c[11] || '').replace(/\*/g, '').trim();
    const m = cell.match(/^([\d,]+(?:\.\d+)?)\s*份/);
    const all = /全部/.test(cell);
    const shares = holdings.find(h => h.code === code)?.shares ?? null;
    sellableShares[code] = m ? +m[1].replace(/,/g, '') : (all && shares !== null ? shares : null);
  }
} catch (e) { /* 成本表缺失 → sellableShares 为空 → 卖出腿一律不产出 */ }

const reg = {};
for (const h of holdings) {
  const s = '1.' + refOf[h.code], pairs = [];
  // v7.12：新浪兜底序列不复权 → 不得进入 β 回归（口径见 自动化指令.md §2）；样本不足时自动退回 fallbackBeta
  const refUsable = !kmeta[s] || kmeta[s].src !== '新浪';
  if (refUsable) for (const x of funds[h.code].seq) { if (!x.JZZZL || x.FSRQ === today) continue; if (refPct[s]?.[x.FSRQ] !== undefined) pairs.push([refPct[s][x.FSRQ], +x.JZZZL]); }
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
  reg[h.code] = { ...(o || FB[h.code]), n: pairs.length, usedFb: !o, betaSrc: o ? 'reg' : 'fb-nosample', drift: o ? +Math.abs(o.beta - FB[h.code].beta).toFixed(3) : null };
}

// ---------- 6c. v7.13（2026-12-18）：兜底 β 自动校正（写回状态文件）----------
// 只在「本次回归可信」时回写，回写粒度＝每只（各带自己的 asOf），不删除未达标的旧条目、不倒填日期。
const fbRefresh = { updated: [], kept: [], reason: '' };
{
  const promote = holdings.filter(h => reg[h.code].betaSrc === 'reg' && reg[h.code].n >= 40
    && Number.isFinite(reg[h.code].beta) && Number.isFinite(reg[h.code].alpha)
    && Number.isFinite(reg[h.code].sigma) && reg[h.code].sigma > 0);
  if (IS_BACKFILL) fbRefresh.reason = '补做模式（--asof）不写，防兜底 asOf 倒流';
  else if (!NAV_FULL) fbRefresh.reason = '非 --navfull（3 页≈60 点）不写，防低样本覆盖 280 点估计';
  else if (!promote.length) fbRefresh.reason = '本次无可信回归（配对<40 或参照序列不可用）';
  else {
    const next = { ...(fbStore || {}) };
    next.note = '机器写入（_盘中引擎.mjs 6c 段）：每次 --navfull 且该只回归成功（配对≥40）时逐只回写 β/α/σ/corr/n/asOf。人工勿手改；若手改必须连 asOf 一起改，否则陈旧度失真。_参数.json 的 fallbackBeta 仅作种子。';
    next.beta = { ...(fbStore?.beta || {}) };
    let changed = false;
    for (const h of promote) {
      const v = reg[h.code];
      const e = { beta: +v.beta.toFixed(4), alpha: +v.alpha.toFixed(4), sigma: +v.sigma.toFixed(4), corr: +v.corr.toFixed(4), n: v.n, asOf: ASOF };
      const p = next.beta[h.code];
      if (p && p.asOf === e.asOf && p.beta === e.beta && p.alpha === e.alpha && p.sigma === e.sigma && p.corr === e.corr && p.n === e.n) { fbRefresh.kept.push(h.code); continue; }
      next.beta[h.code] = e; fbRefresh.updated.push(h.code); changed = true;
    }
    if (changed) {
      next.source = 'β回归（--navfull，配对 ≥40）';
      next.updatedAt = new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' });
      next.asOf = Object.values(next.beta).map(x => x.asOf).filter(Boolean).sort().pop() ?? ASOF;
      try { fs.writeFileSync(FB_STORE, JSON.stringify(next, null, 1) + '\n'); fbStore = next; }
      catch (e) { fbRefresh.reason = '写回失败：' + e.message; }
    } else fbRefresh.reason = '已是最新（数值与 asOf 均未变）';
  }
}

// ---------- 7. 推算净值与仓位 ----------
const V = {}; let E = 0, Tech = 0, LowVol = 0, Elo = 0, Ehi = 0;
for (const h of holdings) {
  const f = funds[h.code]; if (!f.latest) { V[h.code] = { name: h.name, error: '净值未获取到', virtual: !!h.virtual }; continue; }
  const emRef = '1.' + refOf[h.code], s = snap[emRef.split('.')[1]];
  // v7.8.2：补做历史日时，基准净值必须取「复盘日已发布的真实净值」（seq 中 ≤ ASOF 的最后一条），
  // 不能拿运行日最新净值反推——否则 P 日净值已发布时也被 β 推算覆盖，E 变成估算值。
  // v7.12：与 navOK 判定共用同一个解析器，杜绝「navOK 判的行」与「实际用的行」不一致。
  const navRow = navRowOf(h);
  const base = +navRow.DWJZ;
  // v7.8：参照涨跌按复盘日取——今日用实时 f3；补做历史日用该日已收盘的参照涨跌（refPct），
  // 否则会拿运行日 T 的涨跌去推算 P 日净值，E 变成「T 日估算值」而非「P 日真实值」。
  const chg = IS_BACKFILL
    ? (refPct[emRef]?.[ASOF] != null ? +refPct[emRef][ASOF].toFixed(4) : null)
    : (s && s.f3 != null ? +s.f3 : null);
  const r = reg[h.code];
  // v7.13：兜底系数的两条触发路径都必须在 V 里留痕——回归失败（fb-nosample）与 β 漂移>0.15（fb-drift）。
  // 旧版只标 usedFb（＝回归失败），漂移改兜底那条在摘要里既无日期也无陈旧天数。
  const driftOverride = r.drift !== null && r.drift > 0.15;
  const coef = driftOverride ? FB[h.code] : r;
  const betaSrc = driftOverride ? 'fb-drift' : (r.betaSrc || 'reg');
  const fbMeta = betaSrc === 'reg' ? null : FB[h.code];
  const fbAsOf = fbMeta ? (fbMeta.asOf ?? null) : null;
  const fbAge = (fbAsOf && /^\d{4}-\d{2}-\d{2}$/.test(String(fbAsOf)))
    ? Math.max(0, Math.round((new Date(ASOF) - new Date(fbAsOf)) / 864e5)) : null;   // 陈旧度一律按复盘日 ASOF 计
  let est = base, lo = base, hi = base;
  // 复盘日真实净值已发布（FSRQ = ASOF）→ 不得再用 β 推算覆盖（§E-4）
  const isReal = navRow.FSRQ === ASOF;
  if (chg !== null && !isReal) { const pred = coef.alpha + coef.beta * chg; est = base * (1 + pred / 100); lo = base * (1 + (pred - coef.sigma) / 100); hi = base * (1 + (pred + coef.sigma) / 100); }
  const fbApplied = !!fbMeta && chg !== null && !isReal;   // 兜底系数是否真的进了 est/lo/hi（而非仅被选中）
  const val = h.shares * est; E += val; Elo += h.shares * lo; Ehi += h.shares * hi;
  if (TECH.includes(h.code)) Tech += val;
  if (h.code === LOW_VOL_CODE) LowVol += val;
  const perShareYuan = est;
  V[h.code] = {
    name: h.name, shares: h.shares, fsrq: navRow.FSRQ, base, ref: refOf[h.code], refName: s ? s.f14 : null, refChg: chg,
    beta: +coef.beta.toFixed(3), sigma: +coef.sigma.toFixed(3), corr: +coef.corr.toFixed(3), usedFb: r.usedFb, drift: r.drift, coefWarn: driftOverride,
    // v7.13：兜底 β 的来源与陈旧度（calc 必带；摘要逐只标注、_自检引擎 据此断言）
    betaSrc, betaAsOf: fbAsOf, betaAgeDays: fbAge, betaStale: fbAge !== null && fbAge > FB_MAX_AGE,
    betaSrcFile: fbMeta ? (fbMeta.src ?? null) : null, fbApplied,
    // v5.5.1：α 与 t 值单列（§1.4f α 闸门；α 单位＝日涨跌 %，年化≈α×242）
    alpha: r.alpha !== undefined ? +r.alpha.toFixed(4) : null, tAlpha: r.tAlpha ?? null,
    est: +est.toFixed(4), lo: +lo.toFixed(4), hi: +hi.toFixed(4), val: +val.toFixed(2), cap40: +(val * (CFG.strategy?.singleFundCapOfVal ?? 0.4)).toFixed(0),
    isReal, virtual: !!h.virtual,
    sgzt: navRow.SGZT, shzt: navRow.SHZT, navPts: f.n, pageFails: f.pageFails,
    // 份额换算：报告里除金额外还要给「约多少份」（销售平台常按份受理）
    sharesFor10k: +(10000 / perShareYuan).toFixed(0)
  };
}
const TOT = E + CASH;


// ---------- 8. 参照标的技术位（MA 含当日盘中根）----------
const refs = {};
for (const s in kl) {
  const cd = s.split('.')[1], a = kl[s], sn = snap[cd], price = sn ? sn.f2 : null;
  // v7.12：新浪兜底序列已剪断（不复权）→ 200／250 日级技术位一律不判，返回 null
  const cut = kmeta[s]?.cut ?? null;
  const arr = a.map((x, i) => (i === a.length - 1 && x.d === today && price !== null) ? { ...x, c: price } : x);
  const m = n => arr.length < n ? null : +(arr.slice(-n).reduce((t, x) => t + x.c, 0) / n).toFixed(4);
  const w250 = a.slice(-251, -1), lows = w250.map(x => x.c);
  const win250OK = !cut && lows.length >= 250;   // 剪断后窗口不满 → 250 日级读数全部 null
  const prev3 = a.slice(-4, -1).map(x => x.c);
  // ⚠️ consec 的口径＝「今日收盘低于前 3 日收盘的天数」，不是「连续创 250 日收盘新低天数」（2026-11-02 发现的字段语义缺陷，11-03 修注）
  let consec = 0; if (price !== null) for (const pv of prev3) if (price < pv) consec++;
  // 真正口径：从最新一根往回数，逐日 vs 该日之前 250 根的最低收盘
  let newLowStreak250 = 0;
  if (!cut) for (let i = arr.length - 1; i >= Math.max(1, arr.length - 10); i--) {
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
    ma20: m(20), ma60: m(60), ma120: m(120), ma200: cut ? null : m(200), vma20: price && m(20) ? +((price / m(20) - 1) * 100).toFixed(2) : null,
    vma200: !cut && price && m(200) ? +((price / m(200) - 1) * 100).toFixed(2) : null,
    vma120: price && m(120) ? +((price / m(120) - 1) * 100).toFixed(2) : null,
    aboveMA20Streak: aboveStreak(20, 5), aboveMA120Streak: aboveStreak(120, 5), belowMA120Streak: belowStreak(120, 5),
    min250prev: win250OK ? Math.min(...lows) : null, newLow: (win250OK && price !== null) ? price < Math.min(...lows) : null,
    // 2026-11-30 补齐：Q1(b) 的显著性安全垫需要 σ_daily 与新低幅度，此前报告只能手算
    sigmaDaily: (() => { const rs = []; for (let i = Math.max(1, a.length - 60); i < a.length; i++) rs.push((a[i].c / a[i - 1].c - 1) * 100); if (rs.length < 20) return null; const mu = rs.reduce((t, x) => t + x, 0) / rs.length; return +Math.sqrt(rs.reduce((t, x) => t + (x - mu) ** 2, 0) / (rs.length - 1)).toFixed(2); })(),
    newLowPct: (win250OK && price !== null) ? +((price / Math.min(...lows) - 1) * 100).toFixed(2) : null,
    belowPrev3Days: consec, newLowStreak250, cumDrop3d: price && prev3.length ? +((price / a[a.length - 4].c - 1) * 100).toFixed(2) : null,
    h250: win250OK ? Math.max(...lows) : null, vhigh250: (win250OK && price) ? +((price / Math.max(...lows) - 1) * 100).toFixed(2) : null,
    avg5AmtYi: avg5 ? +(avg5 / 1e8).toFixed(2) : null,
    amtVs5dPct: avg5 && todayAmt ? +((todayAmt / avg5 - 1) * 100).toFixed(1) : null,
    // Q1 替代触发：连续 ≥3 个交易日创收盘新低 且 3 日累计跌幅 >3%
    // v4.9（2026-11-04 用户授权裁决）改读真口径 newLowStreak250；此前读 consec（＝「今日收盘低于前 3 日收盘的天数」）与字段语义不符，10-29／10-30 两轮曾据此误写「连续 3 日创收盘新低」（实算无一日创新低）。3 日／3% 阈值一字未改。
    q1Alt: newLowStreak250 >= 3 && price && prev3.length ? ((price / a[a.length - 4].c - 1) * 100 < -3) : false,
    // 多维度读数（价/量/动能/摆动；资金维由报告从记录表填）
    ma5: m(5), vma5: price && m(5) ? +((price / m(5) - 1) * 100).toFixed(2) : null,
    dif: difA.length ? +difA[iL].toFixed(4) : null, dea: deaA.length ? +deaA[iL].toFixed(4) : null,
    hist: histA.length ? +histA[iL].toFixed(4) : null, histPrev: histA.slice(-5, -1).map(x => +x.toFixed(4)),
    histConverging, macdCross, rsi14, dims,
    // v7.12：日K来源与剪断标记（报告降级表与本摘要行据此披露）
    klineSrc: kmeta[s]?.src ?? null, truncatedAt: cut ? cut.at : null
  };
}
// ---------- 5a. v6.0：结构固定 宽基 60% / 科技 40%（不再有上/中/下行三态切换）----------
const STR = CFG.strategy || {};
const _TECH_CAP = STR.techShare ?? 0.4;
const twoVol = snap['000001'] && snap['399106'] ? (snap['000001'].f6 + snap['399106'].f6) : null;
// 两市成交额：仅披露与落库（v6.0 起不作闸门）
const TVF = DIR + '历史数据/两市成交额.json';
let tvHist = { data: {} };
try { const j = JSON.parse(fs.readFileSync(TVF, 'utf8')); if (j && j.data) tvHist = j; } catch (e) { /* 首次运行或未落盘 */ }
if (!INTRADAY_MODE() && isCloseSnapshot && today && twoVol) {
  tvHist.data = tvHist.data || {};
  tvHist.data[today] = { sh: +(snap['000001']?.f6 / 1e12).toFixed(4), sz: +(snap['399106']?.f6 / 1e12).toFixed(4), tot: +(twoVol / 1e12).toFixed(4) };
  try { fs.writeFileSync(TVF, JSON.stringify(tvHist)); } catch (e) { /* 目录不存在则跳过，不影响主流程 */ }
}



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
// ---------- 估值（沪深300，蛋卷 SH000300，T-1）：v6.0 唯一估值输入 ----------
const evaRaw = (R.evaHs300 && R.evaHs300.d && R.evaHs300.d.result_code === 0) ? R.evaHs300.d.data : null;
let evaOut;
if (!evaRaw || !Number.isFinite(+evaRaw.pb_percentile) || !Number.isFinite(+evaRaw.pe_percentile)) {
  evaOut = { ok: false, err: R.evaHs300 ? (R.evaHs300.err || 'result_code≠0/字段缺失') : '未取到' };
} else {
  const pbPct = +evaRaw.pb_percentile, pePct = +evaRaw.pe_percentile;
  const y = String(today).slice(0, 4);
  let fullDate = /^\d{2}-\d{2}$/.test(String(evaRaw.date)) ? `${y}-${evaRaw.date}` : String(evaRaw.date);
  if (fullDate > String(today)) fullDate = `${+y - 1}-${evaRaw.date}`;
  const prevTD = (typeof kl !== 'undefined' && kl['1.510300'] && kl['1.510300'].length >= 2) ? kl['1.510300'].slice(-2)[0].d : null;
  const stale = prevTD ? (fullDate < prevTD) : ((new Date(today) - new Date(fullDate)) / 864e5 > 7);
  evaOut = { ok: !stale, stale, pb: pbPct, pe: pePct, peVal: evaRaw.pe, pbVal: evaRaw.pb, date: evaRaw.date, fullDate, pbExpand: null };
  if (stale) evaOut.err = `数据日期 ${fullDate} 早于 T-3`;
  // 口径交叉校验：本地周频序列（`历史数据/沪深300估值-蛋卷.json`，自 2016-11）自算分位，
  // 与 `_回测.mjs` 的 pbPctAt **同一公式、同一序列**；蛋卷 API 的 pb_percentile 是厂商日频自算。
  // v7.7（2026-12-03 复核）：实测两源历史 PB 基期不同（2016-2026 区间蛋卷中位 1.456／iFinD 1.372，
  // 同一交易日可差 9%~14%），分位差可达 34pp；而 PB 分布极窄（本地序列 20%→40% 档线仅差 0.08 PB）。
  // 因此决策主口径改本地序列，蛋卷 API 降为实时校验；跨源差 > valuationMaxSpreadPp 时取较低档。
  // v7.12（2026-12-16 审计 P0-3）：**决策分位只读本地文件序列**——原来把 API 当日点并入序列，
  // 与 `_回测.mjs`（只读文件）不同源：实测同一序列只读文件 30.6%、并入一个日频点 29.7%，
  // 而档位对 PB 极敏感（1.335→19.9% 走 50% 档，1.34→21.4% 走 45% 档，0.005 PB ≈ 5pp 权益）。
  // 现 API 当日点只作**校验列**：另算「并入 API 点」的分位做 drift 对照，超阈值或跨档时显式告警，不参与决策。
  try {
    const j = JSON.parse(fs.readFileSync(DIR + '历史数据/沪深300估值-蛋卷.json', 'utf8'));
    const hist = (j.pb || []).filter(x => Number.isFinite(+x.pb));
    const byDate = new Map(hist.map(x => [x.d, +x.pb]));
    // v7.8.1：按**复盘日**截断，与 `_回测.mjs` 的 pbPctAt(d)（只取 x.d <= d）严格同口径。
    // 若本地序列已更新到 T-1 而补做更早的 ASOF，或 API 日期晚于 ASOF，原「全序列」会把未来数据计入 → 前视。
    const cutoff = ASOF || fullDate || null;
    const pctOf = a => (a.length >= 100 ? +(a.filter(v => v < a[a.length - 1]).length / a.length * 100).toFixed(1) : null);
    // ① 决策口径：**只读文件序列**（与 _回测.mjs pbPctAt 完全一致：截断 → 末点为当前值 → 严格小于计数）
    const dates = [...byDate.keys()].filter(d => !cutoff || d <= cutoff).sort();
    const arr = dates.map(d => byDate.get(d));
    evaOut.pbExpand = pctOf(arr);
    evaOut.pbLocalDate = dates.length ? dates[dates.length - 1] : null;
    // 文件新鲜度只看**本地文件末点**（不会被 API 日期「撑新」，否则本地长期不更新也永远判在期）
    evaOut.pbFileDate = hist.length ? hist[hist.length - 1].d : null;
    evaOut.pbLocalN = arr.length;
    // v7.8.1：补做时展示的 PB 必须与「截断后的分位」同源，否则报告里会出现「PB 1.3544 / 分位 28.3%」的错配
    if (IS_BACKFILL && dates.length) evaOut.pbValAsOf = +byDate.get(dates[dates.length - 1]).toFixed(4);
    evaOut.pbLocalDupFixed = hist.length > 0 && hist[hist.length - 1].d === fullDate;
    // ② 校验口径：把 API 当日 PB 并入同一条序列（仅在 API 日期 ≤ 截断日时并入，避免前视），只用于 drift 对照
    evaOut.pbApiDate = fullDate;
    if (fullDate && (!cutoff || fullDate <= cutoff)) {
      const m2 = new Map(byDate); m2.set(fullDate, +evaRaw.pb);
      const d2 = [...m2.keys()].sort();
      evaOut.pbWithApi = pctOf(d2.map(d => m2.get(d)));
      evaOut.pbWithApiN = d2.length;
    }
    evaOut.pbDriftPp = (evaOut.pbExpand !== null && evaOut.pbWithApi != null) ? +Math.abs(evaOut.pbWithApi - evaOut.pbExpand).toFixed(1) : null;
    // v7.7.2：PE 分位与「PB-PE 背离」「隐含 ROE 分位」也走**同一条本地序列**（§4 报告要求写背离，此前需手算）
    // v7.12：同样不再并入 API 当日点，保持与 PB 同一条文件序列
    const peHist = (j.pe || []).filter(x => Number.isFinite(+x.pe));
    const byDatePe = new Map(peHist.map(x => [x.d, +x.pe]));
    const peDates = [...byDatePe.keys()].filter(d => !cutoff || d <= cutoff).sort();
    const arrPe = peDates.map(d => byDatePe.get(d));
    evaOut.peLocal = pctOf(arrPe);
    // 隐含 ROE＝PB/PE（两序列同日对齐）；用于识别「PB 便宜但 ROE 崩」的价值陷阱
    const roeDates = dates.filter(d => byDatePe.has(d) && byDate.has(d));
    const roeArr = roeDates.map(d => byDate.get(d) / byDatePe.get(d) * 100);
    if (roeArr.length >= 100) {
      const c = roeArr[roeArr.length - 1];
      evaOut.roeNow = +c.toFixed(2);
      evaOut.roeLocal = +(roeArr.filter(v => v < c).length / roeArr.length * 100).toFixed(1);
    }
  } catch (e) { /* 历史文件缺失 → 只报蛋卷口径 */ }
}

const out = {
  clock: { start: hhmmss(new Date(T0)), landed: hhmmss(), fetchSec: +((Date.now() - T0) / 1000).toFixed(1), todayKlineDate: today, asof: ASOF, backfill: IS_BACKFILL, snapshotTs: snap['510300']?.f124 ? new Date(snap['510300'].f124 * 1000).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) : null },
  source: src, boardOK, navOK,
  // v7.12（P0-1）：navEstimated 单出标记——true 表示「至少一只用 β 推算净值」，此时本日强制不动作
  navEstimated: navEstCodes.length > 0,
  navRealCount: navRealCodes.length,
  navRealCodes, navEstimatedCodes: navEstCodes,
  twoVolYi: twoVol ? +(twoVol / 1e8).toFixed(1) : null,
  idx: { sh: snap['000001'], szc: snap['399106'], hs300: snap['000300'], kc50: snap['000688'] },
  V, E: +E.toFixed(2), Elo: +Elo.toFixed(2), Ehi: +Ehi.toFixed(2), Tech: +Tech.toFixed(2), LowVol: +LowVol.toFixed(2), TOT: +TOT.toFixed(2), CASH, BULLET_CAP,
  eqPct: +(E / TOT * 100).toFixed(2), techPct: +(Tech / E * 100).toFixed(2), lowVolPct: +(LowVol / E * 100).toFixed(2),
  techCap: _TECH_CAP,
  techRoom: +(_TECH_CAP * E - Tech).toFixed(0),
  lowVolCode: LOW_VOL_CODE, goldCode: GOLD_CODE,
  holdingsCount: holdings.length,
  refs, sect, blocked, uncertain, corr, navFullPages, valuation: evaOut, f62,
  calendar: calendar.slice(-8), isCloseSnapshot,

  trend: (R.trend.d?.data?.trends || []).length ? (() => { const t = R.trend.d.data.trends.map(s => s.split(',')); return { n: t.length, from: t[0][0], to: t[t.length - 1][0], tail: t.slice(-3).map(x => `${x[0].slice(11)} ${x[2]}`) }; })() : { error: '分时未获取到' },
  board: NO_BOARD ? 'skipped' : {
    indIn: (R.i1.d?.data?.diff || []).slice(0, 8).map(d => `${d.f14}:${(d.f62 / 1e8).toFixed(1)}亿(${d.f3}%)`),
    indOut: (R.i0.d?.data?.diff || []).slice(0, 8).map(d => `${d.f14}:${(d.f62 / 1e8).toFixed(1)}亿(${d.f3}%)`),
    cptIn: (R.c1.d?.data?.diff || []).slice(0, 8).map(d => `${d.f14}:${(d.f62 / 1e8).toFixed(1)}亿(${d.f3}%)`),
    cptOut: [...(R.c0.d?.data?.diff || [])].sort((a, b) => a.f62 - b.f62).slice(0, 8).map(d => `${d.f14}:${(d.f62 / 1e8).toFixed(1)}亿(${d.f3}%)`)
  }
};
// ---------- 8d. v7.13：兜底 β 陈旧度汇总（calc 必带；摘要与 _自检引擎 据此断言）----------
{
  const used = Object.entries(V).filter(([, v]) => v.betaSrc && v.betaSrc !== 'reg');
  out.fallbackBeta = {
    maxAgeDays: FB_MAX_AGE,
    storeFile: '历史数据/兜底β.json',
    storeAsOf: fbStore?.asOf ?? null,
    seedAsOf: CFG.fallbackBetaAsOf ?? null,
    usedCodes: used.map(([c]) => c),
    appliedCodes: used.filter(([, v]) => v.fbApplied).map(([c]) => c),
    staleCodes: used.filter(([, v]) => v.betaStale).map(([c]) => c),
    stale: used.some(([, v]) => v.betaStale),
    perFund: Object.fromEntries(used.map(([c, v]) => [c, {
      asOf: v.betaAsOf, ageDays: v.betaAgeDays, betaSrc: v.betaSrc,
      srcFile: v.betaSrcFile, applied: v.fbApplied, stale: v.betaStale
    }])),
    refreshed: { updated: fbRefresh.updated, kept: fbRefresh.kept, note: fbRefresh.reason }
  };
}
// ---------- 8e. 策略目标仓（v6.0 唯一决策：估值定中枢 × 趋势折扣）----------
{
  const ST = CFG.strategy || {};
  const tiers = ST.pbTiers || [[20, 0.50], [40, 0.45], [60, 0.35], [80, 0.25], [100, 0.15]];
  const tierOfPct = p => p === null ? null : (tiers.find(([hi]) => p < hi) || tiers[tiers.length - 1])[1];
  // v7.7（2026-12-03 口径复核）三条约束：
  //   ① 决策主口径＝本地周频序列自算分位（与 _回测.mjs pbPctAt 同公式同序列）→ 实盘与回测严格同源；
  //   ② 蛋卷 API pb_percentile 降为实时校验（厂商日频自算，历史 PB 基期与本地/iFinD 均不同）；
  //   ③ 跨源差 > valuationMaxSpreadPp 或两口径跨档 → 取**较低档**（保守），并在报告并列两值。
  // v7.12（P0-3）：决策分位**只用文件序列**（pbLocal）；API 当日值（pbApi）与「并入 API 点的分位」
  // 只作校验列。文件缺失 → 分位视为未取到（降级、不出目标仓），不再静默切到蛋卷厂商口径，
  // 否则「引擎 vs 回测」又会变成两套口径。
  const pbApi = evaOut.ok ? +(evaOut.pb * 100).toFixed(1) : null;              // 蛋卷厂商口径（校验列）
  const pbLocal = evaOut.ok ? (evaOut.pbExpand ?? null) : null;                // 本地文件序列口径（决策·回测同源）
  const pbFreshRef = evaOut.pbFileDate ?? evaOut.pbLocalDate ?? null;
  const pbLocalStale = !!(evaOut.ok && pbFreshRef && ((new Date(today) - new Date(pbFreshRef)) / 864e5 > 21));
  const pbSrc = 'local';
  const pb = pbLocal;                                                          // 决策分位＝文件序列，唯一来源
  const pbE = pbLocal;                                                         // 扩张窗口分位＝同一条文件序列
  const pbSpread = (pbApi !== null && pbLocal !== null) ? +Math.abs(pbApi - pbLocal).toFixed(1) : null;
  // 校验列：API 当日点并入序列后的分位（只用于 drift 告警，不参与决策）
  const pbDriftPp = evaOut.pbDriftPp ?? null;
  const pbWithApi = evaOut.pbWithApi ?? null;
  const pbDriftTh = ST.valuationDriftPp ?? 1;
  // 补做历史日时，API 仍是 T-1（晚于复盘日）→ 与截断后的本地分位不同日，差值不可比，不得触发跨源闸门
  const valConflict = !IS_BACKFILL && pbSpread !== null && pbSpread > (ST.valuationMaxSpreadPp ?? 8);
  const eqBaseA = tierOfPct(pbApi), eqBaseB = tierOfPct(pbLocal);
  let eqBase = tierOfPct(pb);
  if (eqBaseA !== null && eqBaseB !== null && (valConflict || eqBaseA !== eqBaseB)) eqBase = Math.min(eqBaseA, eqBaseB);
  const caliberDiff = eqBaseA !== null && eqBaseB !== null && eqBaseA !== eqBaseB;
  // v7.12（P0-3）：drift 超阈或「并入 API 点」会跨档 → 显式告警（口径敏感，0.005 PB≈5pp 权益）
  const driftWarn = !IS_BACKFILL && pbDriftPp !== null
    && (pbDriftPp > pbDriftTh || tierOfPct(pbWithApi) !== tierOfPct(pbLocal));

  const trendCode = ST.trendRef || '510300';
  const refC = refs[trendCode] || {};
  const maN = ST.trendMa || 200;
  // 均线按 trendMa 现算（旧版写死 `maN===200 ? ma200 : null`，改参数会静默变成趋势关闭）
  const klRef = kl['1.' + trendCode] || [];
  // v7.8：补做历史日时，趋势必须用「复盘日收盘 vs 截至复盘日的 MA」，不得用运行日的实时价/盘中根
  // v7.12：新浪兜底序列已剪断（不复权）→ 趋势不可判，按「数据缺失」处理（fail-closed）
  const trendCut = kmeta['1.' + trendCode]?.cut ?? null;
  let px, maVal;
  if (IS_BACKFILL) {
    const upto = klRef.filter(x => x.d <= ASOF);
    px = upto.length ? upto[upto.length - 1].c : null;
    maVal = upto.length >= maN ? +(upto.slice(-maN).reduce((t, x) => t + x.c, 0) / maN).toFixed(4) : null;
  } else {
    maVal = refC['ma' + maN] ?? (klRef.length >= maN
      ? +(klRef.slice(-maN).reduce((t, x) => t + x.c, 0) / maN).toFixed(4) : null);
    px = refC.price ?? null;
  }
  if (trendCut) maVal = null;
  const trendKnown = maVal !== null && px !== null;
  const trendOn = trendKnown ? px >= maVal : null;   // 文档口径＝收盘 ≥ MA200
  // v6.4（2026-12-03 审计裁决）：阈值 20→12；折扣判定取两口径中**较高**的分位（都低于阈值才不打折＝保守侧）
  const boldBelow = ST.trendBoldPbBelow ?? 12;
  const boldDamp = ST.trendOffFactorBold ?? 1.0;
  const pbBold = (pbApi === null && pbLocal === null) ? null : (pbApi !== null && pbLocal !== null ? Math.max(pbApi, pbLocal) : (pbApi ?? pbLocal));
  const damp = (pbBold !== null && pbBold < boldBelow) ? boldDamp : (ST.trendOffFactor ?? 0.55);
  const cap = ST.equityHardCapPct ?? 50;
  const eqTargetFrac = (eqBase === null || !trendKnown) ? null
    : Math.min(eqBase * (trendOn ? 1 : damp), cap / 100);
  const eqTarget = eqTargetFrac === null ? null : +(eqTargetFrac * 100).toFixed(2);

  // 复核日：v6.3（2026-12-01 用户指令）已取消闸门，every<=1 → 每交易日均可动；recheckAnchor 仅作计数起点
  const anchor = ST.recheckAnchor || null;
  const every = ST.checkEveryTradingDays ?? 20;
  const klEnough = !!(anchor && klRef.length && klRef[0].d <= anchor);
  const nSince = klEnough ? klRef.filter(x => x.d > anchor && (!ASOF || x.d <= ASOF)).length : null;
  const isRecheckDay = nSince === null ? null : (every <= 1 ? true : nSince % every === 0);
  const nextInDays = nSince === null ? null : (every <= 1 ? 0 : (nSince % every === 0 ? every : every - (nSince % every)));

  const wideShare = ST.wideShare ?? 0.5, techShare = ST.techShare ?? 0.35, lowVolShare = ST.lowVolShare ?? 0.15;
  const curPct = +(E / TOT * 100).toFixed(2);
  const gapPp = eqTarget === null ? null : +(eqTarget - curPct).toFixed(2);
  const db = ST.deadbandPp ?? 5;
  const beyond = gapPp === null ? false : Math.abs(gapPp) > db;
  const needYuan = eqTarget === null ? null : +((eqTarget / 100) * TOT - E).toFixed(0);
  const single = needYuan === null ? null : Math.floor(Math.abs(needYuan) * (ST.maxSingleTradeOfGap ?? 0.5) / 100) * 100;
  // v7.8.1 边界：缺口只有几十元时 floor 会把单笔压成 0，摘要却仍写「买入 X 元（单笔 ≤0 元）」——判为不动作
  const singleTooSmall = single !== null && single < 100;
  // v7.12（P0-1）：净值含推算 → 强制不动作（§6「净值全部未出：当次不动作」的机器化）
  const navGate = !navOK;
  let act = !!(beyond && isRecheckDay === true && !singleTooSmall && !navGate);
  // v7.15：三腿现值（宽基＝E − 科技 − 低波；黄金不计入 E）
  const wideCur = E - Tech - LowVol, techCur = Tech, lowVolCur = LowVol;
  const wideTarget = eqTargetFrac === null ? null : +(eqTargetFrac * TOT * wideShare).toFixed(0);
  const techTarget = eqTargetFrac === null ? null : +(eqTargetFrac * TOT * techShare).toFixed(0);
  const lowVolTarget = eqTargetFrac === null ? null : +(eqTargetFrac * TOT * lowVolShare).toFixed(0);
  const wideDevPp = +(wideCur / E * 100 - wideShare * 100).toFixed(1);
  const techDevPp = +(techCur / E * 100 - techShare * 100).toFixed(1);
  const lowVolDevPp = +(lowVolCur / E * 100 - lowVolShare * 100).toFixed(1);

  // v7.7.2：缺口买入腿与「申购间隔屏蔽」显式输出——此前引擎只打 `blocked` 提示行，
  // 缺口买入「买哪只、是否被 5 日间隔挡住」全靠报告层人脑套 §1.2 优先序，§0.7 承诺的「自动屏蔽」名不副实。
  // 规则 §1.2／§1.5：宽基→002987（次选 007045）；科技→011609（次选 007301；025209 限制大额不买）。
  const buyLeg = (gapPp !== null && gapPp > 0 && wideTarget !== null)
    ? ((wideTarget - wideCur) >= (techTarget - techCur) ? 'wide' : 'tech') : null;
  const buyPlan = (() => {
    if (!buyLeg) return null;
    if (!single || single < 100) return { leg: buyLeg, legName: buyLeg === 'wide' ? '宽基' : '科技', firstCode: null, firstOk: false, firstBlocked: false, altCode: null, altOk: false, altBlocked: false, pickCode: null, pickName: null, pickOk: false, note: `缺口折算单笔 ${single} 元 < 100 → 本日不买` };
    const first = buyLeg === 'wide' ? '002987' : '011609';
    const alt = buyLeg === 'wide' ? '007045' : '007301';
    const okOf = c => !!(V[c] && /开放申购/.test(String(V[c].sgzt || '')));
    const blkOf = c => blocked.some(x => String(x).startsWith(c));
    const pick = (!okOf(first) || blkOf(first)) ? alt : first;
    const baseNote = !okOf(first) ? `${first} 非「开放申购」→ 顺延次选 ${alt}`
      : (blkOf(first) ? `${first} 申购 5 日间隔未满 → 顺延次选 ${alt}` : `按 §1.2 优先序买 ${first}`);
    return {
      leg: buyLeg, legName: buyLeg === 'wide' ? '宽基' : '科技',
      firstCode: first, firstOk: okOf(first), firstBlocked: blkOf(first),
      altCode: alt, altOk: okOf(alt), altBlocked: blkOf(alt),
      pickCode: pick, pickName: V[pick]?.name ?? null,
      pickOk: okOf(pick) && !blkOf(pick),
      navGate,
      note: navGate ? `⚠️ 净值含推算（真实 ${navRealCodes.length}/${holdings.length}）→ 本日不买入、不出金额｜${baseNote}` : baseNote
    };
  })();

  // v7.8.1：缺口**卖出**腿同样必须显式给标——减仓比加仓更需要确定性（卖错标的＝多付年费/赎回费）。
  // 规则 §1.2：卖出优先 宽基→007045（1.25%/年，且**不含 002987 定投标的**）；科技→025209（2.00%）→007301→011609。
  const sellLeg = (gapPp !== null && gapPp < 0 && wideTarget !== null)
    ? ((wideCur - wideTarget) >= (techCur - techTarget) ? 'wide' : 'tech') : null;
  const sellPlan = (() => {
    if (!sellLeg) return null;
    if (!single || single < 100) return { leg: sellLeg, legName: sellLeg === 'wide' ? '宽基' : '科技', sellCode: null, note: `缺口折算单笔 ${single} 元 < 100 → 本日不卖` };
    const order = sellLeg === 'wide' ? ['007045'] : ['025209', '007301', '011609'];
    const cands = order.filter(c => V[c] && V[c].val > 0);
    if (!cands.length) return { leg: sellLeg, legName: sellLeg === 'wide' ? '宽基' : '科技', sellCode: null, note: `§1.2 卖出顺位（${order.join('→')}）内无可卖标的 → 本日不卖` };
    // v7.12（P0-4）：顺位内只挑「可卖（成熟）份额 > 0」的标的；可卖量读不到 → 视为不可卖，不得凭 val>0 硬卖
    const pick = cands.find(c => (sellableShares[c] ?? 0) > 0) || null;
    if (!pick) return {
      leg: sellLeg, legName: sellLeg === 'wide' ? '宽基' : '科技', sellCode: null,
      note: `顺位内标的均无可用可卖（成熟）份额（${cands.map(c => `${c}：${sellableShares[c] === null || sellableShares[c] === undefined ? '可卖份额未能校验（持仓成本表.md）' : `可卖 ${sellableShares[c]} 份`}`).join('；')}）→ 本日不卖`
    };
    const est = V[pick].est, mature = sellableShares[pick];
    // v7.12（P0-4）三条约束同时生效：单笔 ≤ 缺口 50%｜≤ 现值 40%（singleFundCapOfVal）｜≤ 可卖份额×净值
    const cap40 = Math.floor(V[pick].val * (ST.singleFundCapOfVal ?? 0.4) / 100) * 100;
    const capShares = est > 0 ? Math.floor(est * mature / 100) * 100 : 0;
    const amt = Math.min(single, Math.floor(V[pick].val / 100) * 100, cap40, capShares);
    const baseNote = `按 §1.2 卖出顺位卖 ${pick}；可卖（成熟）${mature} 份≈${capShares} 元、现值 40% 上限 ${cap40} 元、单笔上限 ${single} 元 → 取最小 ${amt} 元；赎回不受 5 日间隔限制，但须「上一笔已回报确认」`;
    if (!(amt >= 100)) return {
      leg: sellLeg, legName: sellLeg === 'wide' ? '宽基' : '科技',
      sellCode: pick, sellName: V[pick].name, amt: null, shares: null, est, matureShares: mature, cap40, capShares, navGate,
      note: `约束后单笔 ${amt} 元 < 100（可卖 ${mature} 份≈${capShares} 元／现值 40% 上限 ${cap40} 元）→ 本日不卖`
    };
    const shares = Math.min(Math.floor(amt / est), Math.floor(mature));
    // v7.12（P0-1）：净值含推算时不得「金额照算」——标的可备查，金额/份数一律不出
    if (navGate) return {
      leg: sellLeg, legName: sellLeg === 'wide' ? '宽基' : '科技',
      sellCode: pick, sellName: V[pick].name, amt: null, shares: null, est, matureShares: mature, cap40, capShares, navGate,
      note: `⚠️ 净值含推算（真实 ${navRealCodes.length}/${holdings.length}）→ 本日不卖出、不出金额｜${baseNote}`
    };
    return {
      leg: sellLeg, legName: sellLeg === 'wide' ? '宽基' : '科技',
      sellCode: pick, sellName: V[pick].name, amt, shares, est, matureShares: mature, cap40, capShares, navGate,
      note: baseNote
    };
  })();

  // v7.12（P0-4）：卖出方向若无「可卖标的/可卖额度」，本日不得执行——否则摘要写「卖出 X 元」而操作卡写
  // 「无可卖标的」，属于「指令与执行不一致」。缺口卖出腿是唯一执行路径，缺它即判不动作。
  const sellVeto = !!(act && gapPp < 0 && !(sellPlan && sellPlan.sellCode && sellPlan.amt > 0));
  if (sellVeto) act = false;

  // 结构等额换仓（v6.1，2026-11-30 专家裁决；v7.15 扩展到三腿）：三腿比例是设计约束，长期不对冲等于没有结构。
  // v6.3（2026-12-01）：复核日闸门取消后，偏离 > structureBandPp 即做一笔**等额**换仓（不改总仓、不改 E*、C 类份额成熟 → F=0），
  // 单笔 ≤ min(偏离金额一半, structureMaxPerCheck)，买入腿须「开放申购」且未撞 5 日申购间隔。
  // v7.15：三腿偏离判定口径——宽基偏离＝实际宽基占比 − 50%；科技偏离＝实际科技占比 − 35%；低波偏离＝实际低波占比 − 15%。
  // 10pp 门槛作用于每条腿各自的偏离（任一腿 |偏离| > 10pp 即触发换仓），而不是三腿合计偏离。
  const sBand = ST.structureBandPp ?? 10;
  const sMax = ST.structureMaxPerCheck ?? 5000;
  const devYuanWide = +(wideCur - wideShare * E).toFixed(0);   // >0 宽基超配
  const devYuanTech = +(techCur - techShare * E).toFixed(0);   // >0 科技超配
  const devYuanLowVol = +(lowVolCur - lowVolShare * E).toFixed(0);   // >0 低波超配
  // 找出偏离最大的腿（绝对值）
  const devs = [
    { leg: 'wide', devPp: wideDevPp, devYuan: devYuanWide },
    { leg: 'tech', devPp: techDevPp, devYuan: devYuanTech },
    { leg: 'lowVol', devPp: lowVolDevPp, devYuan: devYuanLowVol }
  ];
  const maxDev = devs.reduce((a, b) => Math.abs(b.devPp) > Math.abs(a.devPp) ? b : a);
  const sPlan = (() => {
    if (isRecheckDay !== true) return { act: false, reason: '非复核日' };
    if (Math.abs(maxDev.devPp) <= sBand) return { act: false, reason: `三腿偏离 ${devs.map(d => `${d.leg} ${d.devPp > 0 ? '+' : ''}${d.devPp}pp`).join('／')} 均 ≤ ${sBand}pp` };
    // 换仓规则（v7.15 明确定义）：
    // 宽基超配 → 卖 007045、买 011609（科技低配）或 027138（低波低配）；
    // 宽基低配 → 卖 025209（科技超配）或 027138（低波超配）、买 002987；
    // 科技超配 → 卖 025209、买 002987 或 027138；
    // 科技低配 → 卖 007045 或 027138、买 011609；
    // 低波超配 → 卖 027138、买 002987 或 011609；
    // 低波低配 → 卖 007045 或 025209、买 027138。
    let sellCode = null, buyCode = null, sellLeg = null, buyLeg = null;
    if (maxDev.leg === 'wide' && maxDev.devYuan > 0) {
      sellLeg = 'wide'; sellCode = '007045';
      if (techDevPp < -sBand) { buyLeg = 'tech'; buyCode = '011609'; }
      else if (lowVolDevPp < -sBand) { buyLeg = 'lowVol'; buyCode = LOW_VOL_CODE; }
      else { buyLeg = 'tech'; buyCode = '011609'; }   // 默认补科技
    } else if (maxDev.leg === 'wide' && maxDev.devYuan < 0) {
      buyLeg = 'wide'; buyCode = '002987';
      if (techDevPp > sBand) { sellLeg = 'tech'; sellCode = '025209'; }
      else if (lowVolDevPp > sBand) { sellLeg = 'lowVol'; sellCode = LOW_VOL_CODE; }
      else { sellLeg = 'tech'; sellCode = '025209'; }   // 默认减科技
    } else if (maxDev.leg === 'tech' && maxDev.devYuan > 0) {
      sellLeg = 'tech'; sellCode = '025209';
      if (wideDevPp < -sBand) { buyLeg = 'wide'; buyCode = '002987'; }
      else if (lowVolDevPp < -sBand) { buyLeg = 'lowVol'; buyCode = LOW_VOL_CODE; }
      else { buyLeg = 'wide'; buyCode = '002987'; }   // 默认补宽基
    } else if (maxDev.leg === 'tech' && maxDev.devYuan < 0) {
      buyLeg = 'tech'; buyCode = '011609';
      if (wideDevPp > sBand) { sellLeg = 'wide'; sellCode = '007045'; }
      else if (lowVolDevPp > sBand) { sellLeg = 'lowVol'; sellCode = LOW_VOL_CODE; }
      else { sellLeg = 'wide'; sellCode = '007045'; }   // 默认减宽基
    } else if (maxDev.leg === 'lowVol' && maxDev.devYuan > 0) {
      sellLeg = 'lowVol'; sellCode = LOW_VOL_CODE;
      if (wideDevPp < -sBand) { buyLeg = 'wide'; buyCode = '002987'; }
      else if (techDevPp < -sBand) { buyLeg = 'tech'; buyCode = '011609'; }
      else { buyLeg = 'wide'; buyCode = '002987'; }   // 默认补宽基
    } else if (maxDev.leg === 'lowVol' && maxDev.devYuan < 0) {
      buyLeg = 'lowVol'; buyCode = LOW_VOL_CODE;
      if (wideDevPp > sBand) { sellLeg = 'wide'; sellCode = '007045'; }
      else if (techDevPp > sBand) { sellLeg = 'tech'; sellCode = '025209'; }
      else { sellLeg = 'wide'; sellCode = '007045'; }   // 默认减宽基
    }
    if (!sellCode || !buyCode) return { act: false, reason: '换仓规则未匹配（两腿同时超/低配）' };
    const amt0 = Math.min(Math.floor(Math.abs(maxDev.devYuan) * 0.5 / 100) * 100, sMax);
    const buyOk = !!(V[buyCode] && /开放申购/.test(String(V[buyCode].sgzt || '')));
    const gapBlocked = blocked.some(x => String(x).startsWith(buyCode));
    // v7.12（P0-4）：卖出腿必须校验「该标的存在、有现值、可卖（成熟）份额够卖」
    const sellV = V[sellCode];
    const sellExists = !!(sellV && sellV.val > 0);
    const sellMature = sellableShares[sellCode];
    const sellEst = sellV?.est ?? null;
    const cap40S = sellV ? Math.floor(sellV.val * (ST.singleFundCapOfVal ?? 0.4) / 100) * 100 : 0;
    const capSharesS = (sellEst > 0 && sellMature) ? Math.floor(sellEst * sellMature / 100) * 100 : 0;
    const amt = sellExists ? Math.min(amt0, cap40S, capSharesS) : 0;
    const sharesNeed = (sellEst > 0 && amt > 0) ? Math.ceil(amt / sellEst) : null;
    const sellOK = sellExists && sellMature !== null && sellMature !== undefined && sellMature > 0 && amt >= 100 && sharesNeed !== null && sharesNeed <= sellMature;
    // v7.12（P0-1）：净值含推算 → 结构换仓同样不得执行（同 §6 降级）
    const act = sellOK && buyOk && !gapBlocked && !navGate;
    const sellReason = !sellExists ? `卖出标的 ${sellCode} 不存在或无现值`
      : (sellMature === null || sellMature === undefined) ? `${sellCode} 可卖份额未能校验（持仓成本表.md）`
        : (!(sellMature > 0)) ? `${sellCode} 可卖（成熟）份额为 0`
          : (amt < 100 ? `约束后单笔 ${amt} 元 < 100（可卖 ${sellMature} 份≈${capSharesS} 元／现值 40% ${cap40S} 元）` : null);
    return {
      act, amt: sellOK ? amt : 0, sellCode, sellName: V[sellCode]?.name ?? null, sellLeg,
      sellExists, sellMatureShares: sellMature ?? null, sellSharesNeed: sharesNeed, sellCap40: cap40S, sellCapShares: capSharesS,
      buyCode, buyName: V[buyCode]?.name ?? null, buyLeg, buyOk, gapBlocked,
      devPp: maxDev.devPp, devYuan: maxDev.devYuan,
      reason: navGate ? `净值含推算（真实 ${navRealCodes.length}/${holdings.length}）→ 本日不换仓`
        : (sellReason ? `卖出腿不成立：${sellReason}` : (!buyOk ? `${buyCode} 非「开放申购」` : (gapBlocked ? `${buyCode} 申购 5 日间隔未满` : `${maxDev.leg}${maxDev.devYuan > 0 ? '超配' : '低配'} ${maxDev.devPp}pp → 卖 ${sellCode}（≤可卖 ${sellMature} 份、≤现值 40%）${amt} 元、买 ${buyCode}`)))
    };
  })();

  // v7.12（P0-4）：`盘中操作指令.md` §1.2 仓位护栏——「结构换仓与缺口动作同日发生时，两笔卖出合计 ≤ 当日 E 的 10%」。
  // 原来代码与自检都没有这条约束：缺口卖出（单笔≤缺口50%）＋结构换仓（≤5000）可同日叠加到远超 10% E。
  // v7.15：三腿合计封顶——缺口卖出＋结构卖出＋黄金退出 同日合计 ≤ 10% E。
  // v7.17（2026-12-25 审查修复）：买入侧同样需要封顶——缺口买入＋结构买入＋低波建仓＋黄金建仓 同日合计 ≤ 10% E。
  // 原实现（v7.15）只截断了卖出侧，买入侧无任何合计约束：四条买入腿同日可叠加到 4×5%E。
  const SELL_CAP_PCT = 0.10;
  const BUY_CAP_PCT = 0.10;
  const sellCapYuan = Math.floor(E * SELL_CAP_PCT / 100) * 100;
  const buyCapYuan = Math.floor(E * BUY_CAP_PCT / 100) * 100;
  let gapSellAmt = (act && sellPlan && sellPlan.amt > 0) ? sellPlan.amt : 0;
  let gapBuyAmt = (act && buyPlan && buyPlan.pickOk && single > 0) ? single : 0;
  let sellCapTrimmed = 0;
  let buyCapTrimmed = 0;
  // v7.15：低波/黄金分批建仓计划（独立于缺口与结构换仓）
  const LOW_VOL_TRANCHE_PCT = ST.lowVolTranchePct ?? 0.05;
  const LOW_VOL_INTERVAL = ST.lowVolTrancheIntervalDays ?? 5;
  const GOLD_TRIGGER_DD = ST.goldTriggerDrawdown ?? 0.10;
  const GOLD_EXIT_DD = ST.goldExitDrawdown ?? 0.05;
  const GOLD_CAP_PCT = ST.goldCapPct ?? 0.10;
  const GOLD_TRANCHE_PCT = ST.goldTranchePct ?? 0.05;
  const GOLD_INTERVAL = ST.goldTrancheIntervalDays ?? 5;
  // 黄金回撤口径：与报告既有权益高点/回撤算法一致（q2.hi＝近 252 交易日权益净值高点、q2.dd＝(E − hi)/hi）
  // v7.17（2026-12-25 审查修复）：原实现用 funds['002987'].seq（单只宽基基金净值）近似 E——
  // ① 002987 只占 E 的 ~15%，用它的净值回撤代表组合权益回撤会系统性失真（实测 12-25：002987 口径 -19.82% vs 真实组合 E 口径约 -30%）；
  // ② 单只基金净值不含科技腿（波动更大）与低波腿，回撤深度被低估 → 黄金触发被推迟或退出线被误判。
  // 现改为「组合 E 近似序列」：用当前持仓份额（holdings 中非虚拟、即 5 只常驻）× 各自净值历史（funds[code].seq 的 DWJZ）按日期对齐加权求和，
  // 得到 E 的历史近似序列，再在近 252 个交易日窗口内求高点与回撤。这与"账户权益回撤"的设计意图一致（对冲账户损失，不是对冲市场下跌）。
  // 注：低波 027138/黄金 000217 当前份额=0（虚拟持仓），不计入 E 近似序列；若未来份额>0，本序列自动包含。
  const goldTrigger = (() => {
    const realHoldings = holdings.filter(h => !h.virtual && h.shares > 0);
    // 按日期对齐：每个交易日的 E 近似 = Σ shares × DWJZ
    const dateMap = new Map();
    for (const h of realHoldings) {
      for (const row of (funds[h.code]?.seq || [])) {
        if (!row.FSRQ || !Number.isFinite(+row.DWJZ)) continue;
        dateMap.set(row.FSRQ, (dateMap.get(row.FSRQ) || 0) + h.shares * +row.DWJZ);
      }
    }
    // 只保留「5 只常驻全部有净值」的日期（避免科技腿缺失时 E 被低估）
    const fullDates = [...dateMap.keys()].sort();
    if (fullDates.length < 20) return { enabled: false, dd: null, hi: null, reason: '组合 E 近似序列不足 20 日（净值历史未取齐），无法计算回撤' };
    const eSeries = fullDates.map(d => ({ d, e: dateMap.get(d) }));
    const recent = eSeries.slice(-252);
    const hi = Math.max(...recent.map(x => x.e));
    const curE = eSeries[eSeries.length - 1].e;
    const dd = hi > 0 ? (curE - hi) / hi : null;
    const enabled = dd !== null && dd < -GOLD_TRIGGER_DD;   // 回撤 >10%（即 dd < -0.10）
    const exit = dd !== null && dd >= -GOLD_EXIT_DD;        // 回撤修复 ≤5%（即 dd ≥ -0.05）
    const goldVal = V[GOLD_CODE]?.val || 0;
    const goldCapYuan = Math.floor(E * GOLD_CAP_PCT / 100) * 100;
    const trancheYuan = Math.floor(E * GOLD_TRANCHE_PCT / 100) * 100;
    const hiDate = recent.find(x => x.e === hi)?.d ?? null;
    return {
      enabled, exit, dd: dd !== null ? +(dd * 100).toFixed(2) : null, hi: +hi.toFixed(2), hiDate,
      basis: '组合E近似（5只常驻份额×净值历史对齐加权）', eSeriesPoints: eSeries.length,
      triggerPct: GOLD_TRIGGER_DD, exitPct: GOLD_EXIT_DD, capPct: GOLD_CAP_PCT,
      goldVal: +goldVal.toFixed(2), goldCapYuan, trancheYuan,
      reason: enabled ? `组合 E 回撤 ${(dd * 100).toFixed(2)}%（高点 ${hiDate} ${hi.toFixed(0)} 元）< -${(GOLD_TRIGGER_DD * 100).toFixed(0)}% → 启用黄金对冲位`
        : (exit ? `组合 E 回撤 ${(dd * 100).toFixed(2)}% ≥ -${(GOLD_EXIT_DD * 100).toFixed(0)}% → 退出黄金对冲位`
          : `组合 E 回撤 ${dd !== null ? (dd * 100).toFixed(2) + '%' : '—'}（高点 ${hiDate ?? '—'} ${hi.toFixed(0)} 元）未达触发线 -${(GOLD_TRIGGER_DD * 100).toFixed(0)}% → 不启用`)
    };
  })();
  // 低波分批建仓计划
  // v7.17（2026-12-25 审查修复）：结构腿若指向低波（买 027138），其金额必须并入本计划、不得同日再出一条独立的低波买入腿——
  // 否则同一次运行会给出「结构换仓：买 027138 X 元」＋「低波建仓：买 027138 Y 元」两条买入指令，同一标的同日两笔申购，
  // 且卖出宽基被重复计算（12-25 上午实测：结构腿 5,000 元＋低波腿 3,800 元同时指向 027138）。
  // 合并规则：结构腿买低波的金额 = 当日低波建仓批次（不再另行叠加 trancheYuan）；结构腿的卖出（007045/025209）保持不变，
  // 因为卖出侧已有 10%E 合计封顶（见下方截断块）。合并后动作语义：「卖宽基 X 元 → 买 027138 X 元（计入低波第 N 批）」一条指令。
  const lowFromStructure = (sPlan.act && sPlan.buyCode === LOW_VOL_CODE) ? sPlan.amt : 0;
  // v7.18（2026-12-28）：批次大小按银行估值分位分档（证据：H30269 银行权重 54.52%、中证银行 PB 近5年分位 96%~99%、红利低波 PB 近10年分位 90.77%、512890 距高点 -1.65%；回测样本仅 3 个入场点）
  const BANK_VAL = ST.bankValuation || {};
  const BANK_WEIGHT = ST.lowVolBankWeight ?? 0.545;
  const snapAsOf = BANK_VAL.asOf ? new Date(BANK_VAL.asOf) : null;
  const snapAgeDays = snapAsOf ? Math.floor((Date.now() - snapAsOf.getTime()) / 86400000) : null;
  const snapStale = snapAgeDays !== null && snapAgeDays > 30;
  const k512890 = kl['1.512890'] || [];
  const recent512890 = k512890.slice(-250);
  const high512890 = recent512890.length ? Math.max(...recent512890.map(x => x.c)) : null;
  const last512890 = k512890.length ? k512890[k512890.length - 1].c : null;
  const dd512890 = (high512890 && last512890) ? (last512890 - high512890) / high512890 : null;
  const recoverBankPb = (BANK_VAL.pbPctFen5y ?? 1) < 0.80;
  const recoverLowVolPb = (BANK_VAL.lowVolPbPctFen10y ?? 1) < 0.70;
  const recoverDd512890 = dd512890 !== null && dd512890 <= -0.08;
  const recoverTriggered = recoverBankPb || recoverLowVolPb || recoverDd512890;
  const bankPbPct = BANK_VAL.pbPctFen5y ?? 1;
  const trancheTier = recoverTriggered ? 5000 : (bankPbPct > 0.90 ? 3000 : 5000);
  const lowVolPlan = (() => {
    const targetYuan = lowVolTarget ?? 0;
    const curYuan = lowVolCur;
    const gapYuan = targetYuan - curYuan;
    if (gapYuan <= 0) return { act: false, reason: '低波已达目标或超配', trancheYuan: 0, gapYuan, fromStructure: 0 };
    // v7.18：批次大小由银行分位分档决定（不再固定 5%E）
    const trancheYuan = trancheTier;
    // 检查申购间隔
    const blockedLowVol = blocked.some(x => String(x).startsWith(LOW_VOL_CODE));
    const buyOk = !!(V[LOW_VOL_CODE] && /开放申购/.test(String(V[LOW_VOL_CODE].sgzt || '')));
    // 结构腿已承担买入 → 本腿不再独立出单；金额 = 结构腿金额（已含 40% 现值上限与可卖份额约束）
    const effectiveTranche = lowFromStructure > 0 ? lowFromStructure : trancheYuan;
    const act = buyOk && !blockedLowVol && !navGate && lowFromStructure === 0;
    const batchIdx = Math.ceil((targetYuan - curYuan) / trancheYuan);
    const tierReason = recoverTriggered
      ? `恢复条件成立（银行PB ${(bankPbPct*100).toFixed(0)}%<80%=${recoverBankPb}／低波PB ${((BANK_VAL.lowVolPbPctFen10y??0)*100).toFixed(1)}%<70%=${recoverLowVolPb}／512890回撤 ${dd512890!==null?(dd512890*100).toFixed(2)+'%':'—'}≥8%=${recoverDd512890}）→ 批次回到 ${trancheTier} 元档`
      : (bankPbPct > 0.90 ? `银行 PB 分位 ${(bankPbPct*100).toFixed(0)}% >90% → 压降档每批 ${trancheTier} 元` : `银行 PB 分位 ${(bankPbPct*100).toFixed(0)}% → 正常档每批 ${trancheTier} 元`);
    return {
      act, trancheYuan: effectiveTranche, gapYuan, fromStructure: lowFromStructure, batchIdx, trancheTier,
      bankPbPct, recoverTriggered, snapStale, snapAgeDays,
      reason: navGate ? '净值含推算 → 本日不建仓'
        : (lowFromStructure > 0 ? `结构换仓已并入低波建仓：卖 ${sPlan.sellCode} ${lowFromStructure} 元 → 买 ${LOW_VOL_CODE} ${lowFromStructure} 元（计入低波第 ${batchIdx} 批，同日不重复出单；${tierReason}）`
          : (blockedLowVol ? '低波申购 5 日间隔未满 → 顺延'
            : (!buyOk ? '低波非「开放申购」'
              : `低波缺口 ${gapYuan} 元 → 建仓第 ${batchIdx} 批 ${trancheYuan} 元（${tierReason}${snapStale ? `；⚠️ 银行估值快照已陈旧 ${snapAgeDays} 天（>30 天），批次分档可能失真` : ''}`)))
    };
  })();
  // v7.18：银行敞口计算（宽基腿银行权重×宽基市值 + 低波腿×0.545）占 E 的比例
  const WIDE_BANK_WEIGHT = 0.15; // 沪深300 银行权重（近似，申万一级）
  const bankExposureYuan = (wideCur * WIDE_BANK_WEIGHT) + (lowVolCur * BANK_WEIGHT);
  const bankExposurePp = E > 0 ? (bankExposureYuan / E) * 100 : 0;
  if (gapSellAmt > 0 && sPlan.act) {
    // ① 缺口腿本身已超上限 → 先截缺口腿（护栏优先于「单笔 ≤ 缺口 50%」）
    if (gapSellAmt > sellCapYuan) {
      const from = gapSellAmt;
      gapSellAmt = sellCapYuan;
      sellCapTrimmed += from - sellCapYuan;
      sellPlan.amt = gapSellAmt;
      sellPlan.shares = Math.floor(gapSellAmt / sellPlan.est);
      sellPlan.note += `；⚠️ 与结构换仓同日：当日卖出合计 ≤10% E（${sellCapYuan} 元）→ 本笔由 ${from} 元截断至 ${gapSellAmt} 元`;
    }
    // ② 剩余额度给结构腿，不足 100 元则不执行（护栏是硬约束，不能靠「截结构」绕开）
    const room = Math.max(0, Math.floor((sellCapYuan - gapSellAmt) / 100) * 100);
    if (sPlan.amt > room) {
      const from = sPlan.amt;
      sellCapTrimmed += from - room;
      if (room >= 100) {
        sPlan.amt = room;
        sPlan.reason += `；⚠️ 与缺口卖出同日：合计卖出 ≤10% E（${sellCapYuan} 元）→ 结构腿由 ${from} 元截断至 ${room} 元`;
      } else {
        sPlan.amt = 0; sPlan.act = false;
        sPlan.reason += `；⚠️ 与缺口卖出同日且当日卖出额度已用满（10% E＝${sellCapYuan} 元）→ 结构腿不执行（原 ${from} 元被截）`;
      }
    }
  }
  const sellTotalAmt = gapSellAmt + (sPlan.act ? sPlan.amt : 0);

  // ---------- v7.17（2026-12-25 审查修复）：买入侧 10%E 合计封顶（与卖出侧对称） ----------
  // 顺序：缺口买入 → 结构买入 → 低波建仓 → 黄金建仓。任一腿超上限时先截本腿，再让后续腿用剩余额度。
  // 注意：低波建仓腿若已被结构腿并入（lowFromStructure>0），则不再单独占额度——结构买入已计入。
  let structureBuyAmt = sPlan.act ? sPlan.amt : 0;
  let lowVolBuyAmt = (lowVolPlan.act && lowFromStructure === 0) ? lowVolPlan.trancheYuan : 0;
  let goldBuyAmt = (goldTrigger.enabled && !navGate && (V[GOLD_CODE] && /开放申购/.test(String(V[GOLD_CODE].sgzt || '')))) ? goldTrigger.trancheYuan : 0;
  // 黄金建仓不得超过黄金 10%E 上限的剩余空间
  goldBuyAmt = Math.min(goldBuyAmt, Math.max(0, goldTrigger.goldCapYuan - (V[GOLD_CODE]?.val || 0)));
  {
    let used = 0;
    // ① 缺口买入
    if (gapBuyAmt > buyCapYuan) { const from = gapBuyAmt; gapBuyAmt = buyCapYuan; buyCapTrimmed += from - buyCapYuan; }
    used += gapBuyAmt;
    // ② 结构买入（结构是等额换仓：买入金额 = 卖出金额，已在 sellCap 内被截断；买入侧只做不重复占额度的提示）
    //    —— 结构腿买低波时已并入低波建仓，这里结构买入只在买科技/宽基时单独计
    if (sPlan.act && sPlan.buyCode !== LOW_VOL_CODE) {
      const room = Math.max(0, Math.floor((buyCapYuan - used) / 100) * 100);
      if (structureBuyAmt > room) {
        const from = structureBuyAmt; buyCapTrimmed += from - room;
        if (room >= 100) { sPlan.amt = room; structureBuyAmt = room; sPlan.reason += `；⚠️ 同日买入合计 ≤10% E（${buyCapYuan} 元）→ 结构买入由 ${from} 元截断至 ${room} 元（等额换仓，卖出同步截）`; }
        else { sPlan.amt = 0; sPlan.act = false; structureBuyAmt = 0; sPlan.reason += `；⚠️ 同日买入额度已用满（10% E＝${buyCapYuan} 元）→ 结构腿不执行（原 ${from} 元被截）`; }
      }
    }
    used += structureBuyAmt;
    // ③ 低波建仓（独立批，非结构并入时）
    if (lowVolPlan.act && lowFromStructure === 0) {
      const room = Math.max(0, Math.floor((buyCapYuan - used) / 100) * 100);
      if (lowVolBuyAmt > room) {
        const from = lowVolBuyAmt; buyCapTrimmed += from - room;
        if (room >= 100) { lowVolBuyAmt = room; lowVolPlan.trancheYuan = room; lowVolPlan.reason += `；⚠️ 同日买入合计 ≤10% E（${buyCapYuan} 元）→ 低波批由 ${from} 元截断至 ${room} 元`; }
        else { lowVolPlan.act = false; lowVolBuyAmt = 0; lowVolPlan.reason = `当日买入额度已用满（10% E＝${buyCapYuan} 元）→ 低波批顺延（原 ${from} 元被截）`; }
      }
    }
    used += lowVolBuyAmt;
    // ④ 黄金建仓
    if (goldTrigger.enabled && !navGate) {
      const room = Math.max(0, Math.floor((buyCapYuan - used) / 100) * 100);
      if (goldBuyAmt > room) {
        const from = goldBuyAmt; buyCapTrimmed += from - room;
        if (room >= 100) { goldBuyAmt = room; goldTrigger.trancheYuan = room; goldTrigger.reason += `；⚠️ 同日买入合计 ≤10% E（${buyCapYuan} 元）→ 黄金批由 ${from} 元截断至 ${room} 元`; }
        else { goldTrigger.enabledToday = false; goldBuyAmt = 0; goldTrigger.reason += `；⚠️ 当日买入额度已用满（10% E＝${buyCapYuan} 元）→ 黄金批顺延（原 ${from} 元被截）`; }
      }
    }
  }
  const buyTotalAmt = gapBuyAmt + structureBuyAmt + lowVolBuyAmt + goldBuyAmt;

  // ---------- v7.1（2026-12-02）：盘中层＝提前执行＋风险控制，不做方向预测 ----------
  const IN = CFG.intraday || {};
  const iBuf = IN.bufferPp ?? 1;
  const eqLowPct = +(Elo / TOT * 100).toFixed(2);
  const eqHighPct = +(Ehi / TOT * 100).toFixed(2);
  const robustGapPp = gapPp === null ? null : +(gapPp > 0 ? (eqTarget - eqHighPct) : (eqTarget - eqLowPct)).toFixed(2);
  const gatePp = Math.max(db + iBuf, IN.minGapPp ?? 10);
  const buyGate = gapPp !== null && gapPp > 0 && robustGapPp > gatePp;
  const sellGate = gapPp !== null && gapPp < 0 && robustGapPp < -gatePp;
  const ciPass = !!(buyGate || sellGate);
  const extremeRefs = [...new Set(Object.values(CFG.refOf))].map(c => refs[c]).filter(r => r && r.chg !== null && Math.abs(r.chg) > (IN.extremePct ?? 7)).map(r => r.name);
  const intradayAct = !!(act && ciPass && (gapPp < 0 || extremeRefs.length === 0));
  const robustE = gapPp === null ? null : (gapPp > 0 ? Ehi : Elo);
  const robustNeed = (eqTarget === null || robustE === null) ? null : +((eqTarget / 100) * TOT - robustE).toFixed(0);
  const intradaySingleRaw = robustNeed === null ? null : Math.floor(Math.abs(robustNeed) * (ST.maxSingleTradeOfGap ?? 0.5) * (IN.sizeFactor ?? 0.5) / 100) * 100;
  // v7.12（P0-4）：盘中「提前卖出」的金额同样是卖出指令，必须受卖出腿约束（可卖份额／现值 40%／10% E 截断）
  const intradaySingle = (intradaySingleRaw === null || gapPp === null || gapPp >= 0) ? intradaySingleRaw
    : (sellPlan && sellPlan.amt > 0 ? Math.min(intradaySingleRaw, sellPlan.amt) : null);
  const intradayStructureAct = !!(sPlan.act && Math.abs(wideDevPp) > (IN.structureBandPp ?? 15));

  const head = pb === null
    ? `PB 分位未取到（本地文件序列不可用${pbLocalStale ? '／已超 21 日未更新' : ''}）→ 不出目标仓（按 §4 降级，只写事实；校验列 蛋卷 ${pbApi ?? '—'}% 仅供参考，不参与决策）`
    : `PB 分位 ${pb}%（**决策＝本地文件序列·回测同源**${IS_BACKFILL ? '·按复盘日截断' : ''}｜校验列 蛋卷厂商 ${pbApi ?? '—'}%／并入 API 当日点 ${pbWithApi ?? '—'}%${pbDriftPp !== null ? `（drift ${pbDriftPp}pp）` : ''}${pbLocalStale ? ' ⚠️ 本地文件超 21 日未更新→分位可能冻结，须立即跑 _更新估值.mjs（不退回厂商口径，否则与回测不同源）' : ''}）${valConflict ? ` ⚠️ 跨源差 ${pbSpread}pp>阈值 ${ST.valuationMaxSpreadPp ?? 8}pp → 取较低档` : ''}${driftWarn ? ` ⚠️ 口径敏感：API 当日点并入会把分位从 ${pb}% 拉到 ${pbWithApi}%（drift ${pbDriftPp}pp > ${pbDriftTh}pp 或跨档）→ 决策只认文件序列` : ''} → 档位 ${(eqBase * 100).toFixed(0)}%${caliberDiff ? `｜两口径跨档（${(eqBaseA * 100).toFixed(0)}%／${(eqBaseB * 100).toFixed(0)}%）→ 取较低档` : ''}｜${trendCode} ${px} vs MA${maN} ${maVal ?? '—'} → 趋势${!trendKnown ? '数据缺失' : (trendOn ? '开（系数 1.0）' : `关（×${damp}${pbBold !== null && pbBold < boldBelow ? `，两口径均<${boldBelow}% 底部区不打折` : ''}）`)}${eqTarget === null ? '' : ` → **目标权益 ${eqTarget}%**｜实际 ${curPct}%｜差 ${gapPp > 0 ? '+' : ''}${gapPp}pp`}`;
  const tail = eqTarget === null ? '（趋势/估值数据不全，本次不出动作）'
    : (navGate ? ` → **净值含推算（真实 ${navRealCodes.length}/${holdings.length}，推算：${navEstCodes.join('、')}）→ 本日强制不动作、不出金额**（§6 降级）`
      : (!beyond ? ` ≤ 死区 ${db}pp → **不动作**`
        : (singleTooSmall ? ` ＞ 死区 ${db}pp，但缺口折算的单笔不足 100 元 → **不动作（金额过小）**`
          : (isRecheckDay === null ? ` ＞ 死区 ${db}pp，但复核日无法判断（日K不足）→ 只记录、不动作`
            : (isRecheckDay === false ? ` ＞ 死区 ${db}pp，但**今天是第 ${nSince}/${every} 个交易日＝非复核日 → 只记录、不动作**（还需 ${nextInDays} 个交易日）`
              : (sellVeto ? ` ＞ 死区 ${db}pp 且在复核日，但**卖出腿无可用标的/可卖份额不足（${sellPlan?.note ?? '无可卖标的'}）→ 只记录、不动作**`
                : ` ＞ 死区 ${db}pp 且在复核日 → **${gapPp > 0 ? '买入' : '卖出'} ${Math.abs(needYuan)} 元（本次单笔 ≤${(gapPp < 0 && sellPlan && sellPlan.amt > 0) ? sellPlan.amt : single} 元${(gapPp < 0 && sellPlan && sellPlan.amt > 0 && sellPlan.amt !== single) ? `，已按可卖份额/现值 40%/10% E 约束下调` : ''}）**`))))));
  out.strategyTarget = {
    asof: ASOF, backfill: IS_BACKFILL,
    pbPct: pb, pbExpand: pbE, pbApi, pbLocal, pbSpreadPp: pbSpread, valuationSource: pbSrc, valuationConflict: valConflict,
    pbWithApi, pbDriftPp, pbDriftThreshold: pbDriftTh, valuationDriftWarn: driftWarn,
    pbLocalDate: evaOut.pbLocalDate ?? null, pbLocalStale,
    pePct: evaOut.peLocal ?? null, pbPeDivergence: (pb !== null && evaOut.peLocal != null) ? +(evaOut.peLocal - pb).toFixed(1) : null,
    roeNow: evaOut.roeNow ?? null, roePct: evaOut.roeLocal ?? null,
    tierThreshold: eqBase === null ? null : +(eqBase * 100).toFixed(0), eqBasePct: eqBase === null ? null : +(eqBase * 100).toFixed(0),
    trendRef: trendCode, trendMa: maN, trendOn, trendPrice: px, trendMaVal: maVal, trendOffFactor: damp,
    eqTargetPct: eqTarget, curEqPct: curPct, gapPp, deadbandPp: db, actNow: act, needYuan, singleTrade: single, singleTooSmall,
    navGate, navOK, navRealCount: navRealCodes.length, navEstimatedCodes: navEstCodes,
    wideTargetYuan: wideTarget, techTargetYuan: techTarget, lowVolTargetYuan: lowVolTarget,
    wideCurYuan: +wideCur.toFixed(0), techCurYuan: +techCur.toFixed(0), lowVolCurYuan: +lowVolCur.toFixed(0),
    wideDevPp, techDevPp, lowVolDevPp,
    eqLowPct, eqHighPct, robustGapPp, ciPass, intradayAct, intradaySingle,
    intradayBufferPp: iBuf, intradaySizeFactor: IN.sizeFactor ?? 0.5,
    extremeRefs, intradayStructureAct, intradayStructureBandPp: IN.structureBandPp ?? 15,
    structureAct: sPlan.act, structureAmt: sPlan.amt ?? 0, structureSellCode: sPlan.sellCode ?? null, structureSellName: sPlan.sellName ?? null,
    structureSellMatureShares: sPlan.sellMatureShares ?? null, structureSellSharesNeed: sPlan.sellSharesNeed ?? null,
    sellCapPct: SELL_CAP_PCT, sellCapYuan, gapSellAmt, structureSellAmt: sPlan.act ? sPlan.amt : 0, sellTotalAmt, sellCapTrimmed,
    buyCapPct: BUY_CAP_PCT, buyCapYuan, gapBuyAmt, structureBuyAmt, lowVolBuyAmt, goldBuyAmt, buyTotalAmt, buyCapTrimmed,
    lowFromStructure,
    structureBuyCode: sPlan.buyCode ?? null, structureBuyName: sPlan.buyName ?? null, structureReason: sPlan.reason,
    buyPlan, sellPlan,
    recheckAnchor: anchor, recheckEvery: every, tradingDaysSinceCheck: nSince, isRecheckDay, nextCheckInDays: nextInDays,
    note: head + tail
  };
  // v7.15：低波分批建仓与黄金触发写入 calc 供报告引用
  out.lowVolPlan = {
    targetYuan: lowVolTarget, curYuan: +lowVolCur.toFixed(0), gapYuan: +(lowVolTarget - lowVolCur).toFixed(0),
    trancheYuan: lowVolPlan.trancheYuan, trancheIdx: Math.ceil((lowVolTarget - lowVolCur) / lowVolPlan.trancheYuan),
    shares: lowVolPlan.trancheYuan > 0 && V[LOW_VOL_CODE]?.est ? Math.floor(lowVolPlan.trancheYuan / V[LOW_VOL_CODE].est) : 0,
    act: lowVolPlan.act, reason: lowVolPlan.reason,
    trancheTier: lowVolPlan.trancheTier, bankPbPct: lowVolPlan.bankPbPct,
    recoverTriggered: lowVolPlan.recoverTriggered, snapStale: lowVolPlan.snapStale, snapAgeDays: lowVolPlan.snapAgeDays
  };
  out.goldTrigger = goldTrigger;
  // v7.18：银行敞口输出
  out.bankExposure = {
    bankYuan: +bankExposureYuan.toFixed(0), bankPp: +bankExposurePp.toFixed(1),
    lowVolBankWeight: BANK_WEIGHT, wideBankWeight: WIDE_BANK_WEIGHT,
    snapStale, snapAgeDays
  };
}
// v7.12（2026-12-16 审计 P0-2）：补做（--asof P）的 calc 写到**独立文件** `.tmp_calc_<P>.json`，
// 绝不覆盖当日 `.tmp_calc.json`——否则后续 _检查报告 会拿「日期字段=T、内容=P」的 calc 去核对，恒误报。
const CALC_FILE = IS_BACKFILL ? `.tmp_calc_${ASOF}.json` : '.tmp_calc.json';
const RAW_FILE = IS_BACKFILL ? `.tmp_raw_${ASOF}.json` : '.tmp_raw.json';
fs.writeFileSync(DIR + CALC_FILE, JSON.stringify(out, null, 1));
fs.writeFileSync(DIR + RAW_FILE, JSON.stringify(R));

// ---------- 9. 人读摘要（报告可直接引用；时间预算超标自动告警）----------
const L = [];
L.push(`[引擎] ${out.clock.start} 启动 → ${out.clock.landed} 落盘，取数 ${out.clock.fetchSec}s（${keys.length} 项并行）｜数据源 行情=${src.quote} 日K=${src.kline} 板块f62=${boardOK ? '东财OK' : '未获取到（仅展示，不入判据）'}｜净值 ${navOK ? `${holdings.length}/${holdings.length} 当日真实净值（FSRQ=${ASOF}）` : `**含推算**（真实 ${navRealCodes.length}/${holdings.length}：${navRealCodes.join('、') || '无'}；推算 ${navEstCodes.length} 只：${navEstCodes.join('、')}）`}`);
if (src.quote.indexOf('腾讯') > -1) L.push('  ⚠️ 行情走腾讯备用源：量比已由腾讯日K自算（近似口径、标注来源）；两市成交额口径需标注「腾讯备用源，实时性未与东财交叉验证」');
// v7.14（2026-12-21）：缺数不再是一句「未获取到」了事——给出最后成功日、连续缺失交易日数与升级告警，
// 报告照抄；`_检查报告.mjs` 另做机器断言（缺失未声明 / 达阈值未升级 → FAIL）。旧版弱提示「写未获取到即可」已删：
// 那句话正是第 4 章长期空着的许可。
if (f62.pause) {
  const md = f62.missingDates.length
    ? `${f62.missingDates[0]}${f62.missingDates.length > 1 ? '～' + f62.missingDates[f62.missingDates.length - 1] : ''}`
    : '—';
  L.push(`  ⚠️ [f62缺数] 最后成功收盘 **${f62.lastClose ?? '无记录'}**，连续缺失 **${f62.missingTradingDays} 个交易日**（${md}）→ **第 4 章必须原句写「板块资金流数据未获取，本章暂停」并照抄本行的最后成功日与天数**；禁止留空、禁止用其他口径替代（替代源口径不可比）`);
  if (f62.alert) L.push(`  🚨 [f62告警] 板块 f62 连续缺失 ${f62.missingTradingDays} 个交易日 ≥ 阈值 ${f62.alertThreshold} → **摘要与降级表必须升级为显式告警**（降级表该行加「🚨 告警」），并把「核查东财 push2 板块接口可达性」列为数据补取第一动作`);
}
// v7.16：把「紧堆就中了／跨窗口才拿到／两段都没中」写进摘要（报告降级表照抄一行，勿自行判断）
if (f62Fetch.stage2.length) {
  const rounds = f62Fetch.stage2.map(x => `第 ${x.round} 轮 ${x.attempts} 次${x.ok ? '成功' : '未中'}`).join('、');
  L.push(`  ⓘ [f62取数] 紧堆 ${f62Fetch.stage1.attempts} 次未中（${f62Fetch.stage1.ms ?? '—'}ms）→ 跨窗口补 ${f62Fetch.stage2.length} 轮：${rounds}｜共 ${f62Fetch.attempts} 次、额外 ${(f62Fetch.elapsedMs / 1000).toFixed(1)}s｜${f62Fetch.result === 'stage2' ? '**本日 f62 由跨窗口段取到**（口径不变，仍为东财板块 f62）' : '两段均未取到 → 按缺数声明处理，不替代'}`);
}
// v7.12（P0-1）：净值含推算 → 显式写明「推算」，且本轮强制不动作；标题行不得再写「5/5 全部取到」
if (!navOK) L.push(`  ⚠️ 净值含推算（推算 ${navEstCodes.length}/${holdings.length} 只：${navEstCodes.join('、')}；基准为上一交易日真实净值＋β 推算）→ **本日强制不动作、不出金额**，报告降级表必须写「净值含推算」并注明各只 FSRQ，把「补取 ${ASOF} 真实净值并重算」列第一动作`);
if (!INTRADAY_MODE() && !isCloseSnapshot) L.push('  ⚠️ 本次不是收盘快照（快照 <14:57 或日期≠today）→ 两市成交额与 f62 收盘档**未落库**（防半日数据污染）；要补收盘数据请在 15:00 后重跑');
L.push(`[仓位] E ${out.E}｜Tech ${out.Tech}（${out.techPct}%）｜TOT ${out.TOT}｜权益占比 ${out.eqPct}%｜科技上限＝权益 ${(out.techCap * 100).toFixed(0)}%、余量 ${out.techRoom} 元｜两市成交额 ${out.twoVolYi === null ? '未取到' : (out.twoVolYi / 1e4).toFixed(2) + ' 万亿＝' + out.twoVolYi + ' 亿'}（口径＝上证综指+深证综指、不含北交所；仅披露）｜⚠️ E 口径＝档案第一节份额；若第一节尚未扣减已提交赎回，E/Tech/占比/40%上限全部偏高 → 见下方「近 3 日待确认」告警`);
if (evaOut.ok) {
  const st0 = out.strategyTarget || {};
  L.push(`[估值] 沪深300 PB 分位：**决策口径 ${st0.pbPct}%**（本地文件序列·与回测同源${IS_BACKFILL ? '·按复盘日截断' : ''}）｜校验列 蛋卷厂商 ${st0.pbApi}%／并入 API 当日点 ${st0.pbWithApi ?? '—'}%（drift ${st0.pbDriftPp ?? '—'}pp，阈值 ${st0.pbDriftThreshold}pp，**不参与决策**）｜本地序列至 ${st0.pbLocalDate ?? '—'}（${st0.pbLocalStale ? '⚠️ 已过期' : '在期'}）｜${IS_BACKFILL ? '跨源差不适用（API 为 T-1、本地截断到复盘日）' : `跨源差 ${st0.pbSpreadPp ?? '—'}pp`}｜PB ${IS_BACKFILL ? `${evaOut.pbValAsOf ?? '—'}（复盘日序列末点）` : evaOut.pbVal}、PE ${IS_BACKFILL ? '—' : evaOut.peVal}`);
  if (st0.valuationDriftWarn) L.push(`  ⚠️ 分位口径敏感：把蛋卷 API 当日点并入序列会把分位从 ${st0.pbPct}% 变成 ${st0.pbWithApi}%（drift ${st0.pbDriftPp}pp）→ 档位按**文件序列**判定；报告须写明「API 当日点仅作校验」`);
  if (st0.pbLocalStale) L.push(`  ⚠️ 本地估值文件末点 ${st0.pbLocalDate} 已超 21 日 → 分位可能冻结，须立即 \`node _更新估值.mjs\`（不得退回厂商口径：否则实盘与回测不同源）`);
  if (st0.pePct !== null && st0.pePct !== undefined) L.push(`[背离] PE(TTM) 分位 ${st0.pePct}%（本地序列同口径）｜**背离度＝PE 分位−PB 分位＝${st0.pbPeDivergence > 0 ? '+' : ''}${st0.pbPeDivergence}pp**${st0.pbPeDivergence >= 30 ? ' ⚠️ 极端（PB 相对 PE 显著偏「便宜」）' : ''}｜隐含 ROE ${st0.roeNow}%（历史分位 ${st0.roePct}%）${st0.roePct !== null && st0.roePct <= 5 ? ' ⚠️ ROE 处历史底部 → PB 便宜可能来自盈利下滑，非资产打折' : ''}｜**仅提示，不改判据**`);
  if (st0.valuationConflict) L.push(`  ⚠️ 估值跨源差 ${st0.pbSpreadPp}pp > ${CFG.strategy?.valuationMaxSpreadPp ?? 8}pp → 已取**较低档**；报告必须并列两值并写明「跨源分歧」`);
} else L.push(`[估值] 未获取到（${evaOut.err}）→ 本日不产生动作，报告须写明「估值缺失」并把补取列第一动作`);
L.push(`[策略目标] ${out.strategyTarget.note}`);
if (out.strategyTarget.eqTargetPct !== null) {
  const st = out.strategyTarget;
  L.push(`[盘中门] E 区间 ${st.eqLowPct}%~${st.eqHighPct}%（±1σ 逐只相加，偏保守）｜保守差 ${st.robustGapPp}pp vs 门槛 max(${st.deadbandPp}+${st.intradayBufferPp}, ${CFG.intraday?.minGapPp ?? 10})pp｜${st.ciPass ? '**通过**' : '**未通过 → 等 20:45**'}${st.extremeRefs.length ? `｜⚠️ 极端波动（|涨跌|>${CFG.intraday?.extremePct ?? 7}%）：${st.extremeRefs.join('、')} → 不买入` : ''}${st.intradayAct ? ` → **可提前${st.gapPp > 0 ? '买入' : '卖出'} ≤${st.intradaySingle} 元（全额）**` : ''}｜结构：${st.intradayStructureAct ? `盘中可换仓（偏离≥${st.intradayStructureBandPp}pp，照抄 [结构]）` : '盘中不换仓（等 20:45）'}`);
  L.push(`[结构] 目标 宽基 ${(st.wideTargetYuan / 1e4).toFixed(1)} 万／科技 ${(st.techTargetYuan / 1e4).toFixed(1)} 万／低波 ${(st.lowVolTargetYuan / 1e4).toFixed(1)} 万；现 宽基 ${(st.wideCurYuan / 1e4).toFixed(1)} 万／科技 ${(st.techCurYuan / 1e4).toFixed(1)} 万／低波 ${(st.lowVolCurYuan / 1e4).toFixed(1)} 万｜宽基 ${(50 + st.wideDevPp).toFixed(1)}% vs 目标 50%＝偏离 ${st.wideDevPp > 0 ? '+' : ''}${st.wideDevPp}pp｜科技 ${(35 + st.techDevPp).toFixed(1)}% vs 目标 35%＝偏离 ${st.techDevPp > 0 ? '+' : ''}${st.techDevPp}pp｜低波 ${(15 + st.lowVolDevPp).toFixed(1)}% vs 目标 15%＝偏离 ${st.lowVolDevPp > 0 ? '+' : ''}${st.lowVolDevPp}pp｜${st.structureAct ? `**换仓：卖 ${st.structureSellName}（${st.structureSellCode}）→ 买 ${st.structureBuyName}（${st.structureBuyCode}）${st.structureAmt} 元（等额、总仓不变、F=0、不占缺口动作）**` : `不动作（${st.structureReason}）`}`);
  // v7.15：低波分批建仓与黄金触发的独立摘要行
  if (out.lowVolPlan) {
    const lp = out.lowVolPlan;
    L.push(`[低波建仓] 目标 ${(lp.targetYuan / 1e4).toFixed(1)} 万（15%E）｜现 ${(lp.curYuan / 1e4).toFixed(1)} 万｜缺口 ${(lp.gapYuan / 1e4).toFixed(1)} 万｜${lp.act ? `**本日建仓第 ${lp.trancheIdx} 批 ${lp.trancheYuan} 元（≈${lp.shares} 份）**` : `不建仓（${lp.reason}）`}｜分批规则：每批 5%E、间隔 5 个交易日`);
  }
  if (out.goldTrigger) {
    const gt = out.goldTrigger;
    L.push(`[黄金触发] 权益回撤 ${gt.dd ?? '—'}%（高点 ${gt.hi}）｜触发线 -${(gt.triggerPct * 100).toFixed(0)}%／退出线 -${(gt.exitPct * 100).toFixed(0)}%｜${gt.enabled ? (st.navGate ? `启用黄金对冲位（净值含推算 → 本日不建仓）` : `**启用黄金对冲位，本日建仓 ${gt.trancheYuan} 元（上限 10%E＝${(gt.goldCapYuan / 1e4).toFixed(1)} 万）**`) : (gt.exit ? `**退出黄金对冲位，本日卖出 ${gt.goldVal} 元**` : `不启用（${gt.reason}）`)}`);
  }
  if (st.buyPlan) {
    const bp = st.buyPlan;
    L.push(`[买入腿] ${st.actNow ? '**本日需执行**' : '本日不动作（差额未越死区，仅备查）'}｜缺口在**${bp.legName}**腿｜首选 ${bp.firstCode}（${bp.firstOk ? '开放申购' : '非开放申购'}${bp.firstBlocked ? '、**5 日申购间隔未满**' : ''}）→ **照此下单：${bp.pickName}（${bp.pickCode}）**${bp.pickOk ? '' : ' ⚠️ 首选与次选均不可申购 → 本日不买'}｜${bp.note}｜金额取 [策略目标] singleTrade，且 ≤ 该基金 cap40、≤ 可用现金`);
  }
  if (st.sellPlan) {
    const sp = st.sellPlan;
    L.push(`[卖出腿] ${st.actNow ? '**本日需执行**' : '本日不动作（差额未越死区，仅备查）'}｜超出在**${sp.legName}**腿｜${(sp.sellCode && sp.amt > 0) ? `**照此赎回：${sp.sellName}（${sp.sellCode}）${sp.amt} 元 ≈ ${sp.shares} 份 ≤ 可卖 ${sp.matureShares} 份、≤ 现值 40%（${sp.cap40} 元）**（份额按估算净值，下单日以真实净值确认）` : (sp.sellCode ? `${sp.sellName}（${sp.sellCode}）**本日不出金额**` : '无可卖标的')}｜${sp.note}`);
  }
  // v7.12（P0-4）：两腿卖出合计 ≤ 10% E（同日发生时）
  if (st.sellTotalAmt > 0 || st.sellCapTrimmed > 0) L.push(`[卖出合计] 缺口卖出 ${st.gapSellAmt} 元＋结构卖出 ${st.structureSellAmt} 元＝**${st.sellTotalAmt} 元 ≤ 10% E（${st.sellCapYuan} 元）**${st.sellCapTrimmed > 0 ? `｜⚠️ 结构腿已按上限截去 ${st.sellCapTrimmed} 元` : ''}`);
  // v7.17：买入合计 ≤ 10% E（与卖出对称；低波建仓若已被结构并入则不重复计）
  if (st.buyTotalAmt > 0 || st.buyCapTrimmed > 0) L.push(`[买入合计] 缺口买入 ${st.gapBuyAmt} 元＋结构买入 ${st.structureBuyAmt} 元＋低波建仓 ${st.lowVolBuyAmt} 元＋黄金建仓 ${st.goldBuyAmt} 元＝**${st.buyTotalAmt} 元 ≤ 10% E（${st.buyCapYuan} 元）**${st.buyCapTrimmed > 0 ? `｜⚠️ 已按上限截去 ${st.buyCapTrimmed} 元` : ''}${st.lowFromStructure > 0 ? `｜低波建仓 ${st.lowFromStructure} 元由结构腿等额换仓承担（同日不重复出单）` : ''}`);
  // v7.18：银行敞口披露（宽基腿×15% + 低波腿×54.5%）占 E 的比例
  if (out.bankExposure) L.push(`[银行敞口] 宽基腿银行权重 15%×宽基 ${out.strategyTarget.wideCurYuan} 元＋低波腿银行权重 ${(out.bankExposure.lowVolBankWeight*100).toFixed(1)}%×低波 ${out.strategyTarget.lowVolCurYuan} 元＝${out.bankExposure.bankYuan.toFixed(0)} 元，占 E **${out.bankExposure.bankPp.toFixed(1)}%**${out.bankExposure.snapStale ? `｜⚠️ 银行估值快照已陈旧 ${out.bankExposure.snapAgeDays} 天（>30 天），批次分档可能失真` : ''}`);
}
L.push(`[复核] 锚 ${out.strategyTarget.recheckAnchor || '未设'}｜已过 ${out.strategyTarget.tradingDaysSinceCheck === null ? '—' : out.strategyTarget.tradingDaysSinceCheck + ' 个交易日'}｜${(out.strategyTarget.recheckEvery ?? 20) <= 1 ? '**复核日闸门已取消（v6.3，每交易日按差额判定）**' : (out.strategyTarget.isRecheckDay === null ? '无法判断（日K不足）' : (out.strategyTarget.isRecheckDay ? '**今天是复核日**' : '非复核日，还需 ' + out.strategyTarget.nextCheckInDays + ' 个交易日'))}`);
if (out.corr.portVol !== null) L.push(`[相关] 基金间近 ${out.corr.win} 日共同样本 ${out.corr.nUsed} 个交易日（净值点 ${out.corr.navPts}${out.corr.nUsed < 60 ? '；⚠️ 共同样本不足 60 日 → 只作方向参考，以 --navfull 为准' : ''}）｜组合日波动 ${out.corr.portVol}% vs 完全无关假设 ${out.corr.indepVol}%＝放大 ${(out.corr.portVol / out.corr.indepVol).toFixed(2)} 倍｜**等价独立标的数 ≈ ${out.corr.nEq}**｜corr≥0.80 归并＝${out.corr.corrGroups.length} 个敞口`);
if (NAV_FULL) L.push(`  [--navfull] 净值补翻 ${navFullPages} 页（目标 ${NAV_PAGES} 页＝280 点）`);
if (blocked.length) L.push(`[台账屏蔽（仅申购侧）] 申购间隔未满，本次不得再申购：${blocked.join('、')}`);
// v7.13（2026-12-18）：兜底 β 的陈旧度改为「每次使用就地标注 ＋ 超阈显式告警」。
// 旧版只在 fallbackBetaAsOf >60 天时打一行全局提示，且 usedNow 只认 usedFb（漂移改兜底那只被漏计），
// 60 天阈值也远宽于估值序列的 21 天——等它触发时，兜底值已经在最需要估算的场景里用了两个月。
{
  const mdOf = d => { const p = String(d || '').split('-'); return p.length === 3 ? `${+p[1]} 月 ${+p[2]} 日` : '（无 asOf）'; };
  const fbUsed = Object.entries(V).filter(([, v]) => v.betaSrc && v.betaSrc !== 'reg');
  const storeAsOf = fbStore?.asOf ?? CFG.fallbackBetaAsOf ?? null;
  const storeAge = storeAsOf ? Math.max(0, Math.round((new Date(ASOF) - new Date(storeAsOf)) / 864e5)) : null;
  const refr = fbRefresh.updated.length
    ? `本次已自动校正 ${fbRefresh.updated.length}/${holdings.length} 只（asOf ${ASOF}）`
    : `本次未校正（${fbRefresh.reason || '—'}）`;
  if (!fbUsed.length) {
    L.push(`[兜底β] 本日未使用（${holdings.length} 只均由本次回归给出）｜存量取自 ${mdOf(storeAsOf)}（${storeAge === null ? '未知' : storeAge + ' 天前'}，阈值 ${FB_MAX_AGE} 天）｜${refr}`);
  } else {
    const items = fbUsed.map(([c, v]) => `${c} 取自 ${mdOf(v.betaAsOf)}（${v.betaAgeDays === null ? '陈旧度未知' : '已陈旧 ' + v.betaAgeDays + ' 天'}，${v.betaSrc === 'fb-drift' ? 'β 漂移>0.15 改用兜底' : '回归样本不足'}${v.fbApplied ? '' : '，本次未参与推算'}）`);
    L.push(`[兜底β] ⚠️ 本日 ${fbUsed.length} 只使用兜底系数：${items.join('；')}｜阈值 ${FB_MAX_AGE} 天｜${refr}`);
    const stale = fbUsed.filter(([, v]) => v.betaStale);
    if (stale.length) L.push(`  ⚠️ 兜底 β 陈旧超阈（${FB_MAX_AGE} 天）：${stale.map(([c, v]) => `${c} 已 ${v.betaAgeDays} 天`).join('、')} → 推定净值与区间（E／Elo／Ehi）及盘中门都建立在该系数上；报告降级表必须把「兜底 β 陈旧 N 天」列第一动作，并沿用「净值含推算 → 本日强制不动作」；若连续多日未自动校正，先查净值页是否被限流（--navfull 串行补翻失败）`);
    if (fbUsed.some(([, v]) => v.betaAsOf === null)) L.push(`  ⚠️ 兜底 β 缺 asOf（来源 ${fbUsed.map(([, v]) => v.betaSrcFile || '—').join('、')}）→ 陈旧度不可判，_自检引擎 会判 FAIL`);
  }
}
if (redeemUnblocked.length) L.push(`[赎回不受间隔限制] 以下标的的旧「下一笔最早日期」只约束申购（前置＝上一笔回报已确认＋本笔份额 ≤ 台账核对值＋单笔 ≤ 现值 40%＋S ≤ 成熟额度 M）：${redeemUnblocked.join('、')}`);
if (ndUnparsed.length) L.push(`  ⚠️ 台账**申购行**的「下一笔同标的最早日期」读不出日期（${ndUnparsed.join('、')}）→ 报告须人工核对 5 交易日间隔`);
const stalePending = [...new Set(ledger.filter(l => isRedeem(l) && /待确认|待到账/.test(l.status) && today && (new Date(today) - new Date(l.date)) / 864e5 <= 3).map(l => l.code))];
if (stalePending.length) L.push(`  ⚠️ 台账近 3 日内有「待确认／待到账」的赎回行（${stalePending.join('、')}）→ **第一节份额可能尚未下调** → 报告必须并列「赎回前／赎回后」两套口径并取较小值出数`);
if (uncertain.length) L.push(`[存疑待回报] 这些标的的在途委托状态未经用户确认：${uncertain.join('、')} → 动作前必须先问一句`);
for (const c in out.V) { const v = out.V[c]; if (v.error) { L.push(`  ${c} ${v.error}`); continue; } L.push(`  ${v.name}（${c}）基准 ${v.base}@${v.fsrq} → ${v.isReal ? '**当日真实净值定案（未推算）**' : '推算 ' + v.est + '［' + v.lo + '~' + v.hi + '］'}参照 ${v.refName} ${v.refChg}% β${v.beta} σ${v.sigma} corr${v.corr} α${v.alpha === null ? '—' : v.alpha + '%'} t${v.tAlpha === null || v.tAlpha === undefined ? '—' : v.tAlpha}${v.betaSrc === 'fb-drift' ? ' ⚠️β取兜底（漂移>0.15）' : (v.betaSrc === 'fb-nosample' ? ' ⚠️β取兜底（回归失败）' : '')}${v.betaSrc && v.betaSrc !== 'reg' ? `取自 ${v.betaAsOf ? `${+String(v.betaAsOf).slice(5, 7)} 月 ${+String(v.betaAsOf).slice(8, 10)} 日` : '无 asOf'}，${v.betaAgeDays === null ? '陈旧度未知' : '已陈旧 ' + v.betaAgeDays + ' 天'}${v.betaStale ? ` ⚠️超阈 ${FB_MAX_AGE} 天` : ''}` : ''}｜现值 ${v.val} 占权益 ${(v.val / out.E * 100).toFixed(2)}%｜40%上限 ${v.cap40}（≈${(v.cap40 / v.est).toFixed(0)}份）｜1万元≈${v.sharesFor10k}份｜SGZT:${v.sgzt}`); }
for (const cd in out.refs) { const r = out.refs[cd]; const f = v => (v === null || v === undefined) ? '—' : v; L.push(`  参照 ${r.name}（${cd}）${r.price} ${r.chg}% 量比${r.liangbi}｜vs5日均额 ${f(r.amtVs5dPct)}%｜MA20 ${f(r.vma20)}% MA120 ${f(r.vma120)}% MA200 ${f(r.vma200)}%｜今日创250日新低=${f(r.newLow)}｜距250日高 ${f(r.vhigh250)}%${r.truncatedAt ? `｜⚠️ 日K 新浪兜底（不复权）已于 ${r.truncatedAt} 剪断` : (r.klineSrc === '新浪' ? '｜⚠️ 日K 新浪兜底（不复权）' : '')}`); }
L.push(`[板块f62] ${Object.values(out.sect).map(v => `${v.f14}:${(v.f62 / 1e8).toFixed(2)}亿(f184 ${v.f184}%｜板块${v.f3}%)`).join(' ') || '未获取到'}`);

{
  const etfF62 = ['510300', '512480', '588080', '588170'].map(c => { const s = snap[c]; return s && s.f62 !== undefined && s.f62 !== null ? `${c}:${(s.f62 / 1e8).toFixed(2)}亿(f184 ${s.f184 === undefined ? '—' : s.f184}%)` : null; }).filter(Boolean);
  if (etfF62.length) L.push(`[ETF资金] ${etfF62.join(' ')}（东财 f62，ETF 口径；与板块 f62 不可混用）`);
}
L.push(`[趋势] 512480 分时 ${out.trend.n || 0} 根 ${out.trend.from || ''}→${out.trend.to || ''} 尾值 ${out.trend.tail || ''} ${out.trend.error || ''}`);
if (out.board !== 'skipped' && !out.board.indIn.length) L.push('  ⚠️ 全市场行业/概念榜未取到（东财 clist 对本机全链路失效：带 ut 参数／82.push2／push2delay 均返回空，而同一时刻 ulist 正常 → 接口级失效、非解析 bug，2026-11-02 复现）→ 第 4 章写「全市场榜＝未获取到」');
console.log(L.join('\n'));
if (out.board && out.board !== 'skipped') console.log('[榜单] 行业流入 ' + out.board.indIn.slice(0, 5).join(' ') + ' ｜ 行业流出 ' + out.board.indOut.slice(0, 5).join(' ') + '\n[榜单] 概念流入 ' + out.board.cptIn.slice(0, 5).join(' ') + ' ｜ 概念流出 ' + out.board.cptOut.slice(0, 5).join(' '));
console.log(`写入 ${CALC_FILE} / ${RAW_FILE}（交付后需删除）`);
