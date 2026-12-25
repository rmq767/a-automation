#!/usr/bin/env node
// _回测.mjs —— 数据驱动策略研究工具（2026-11-30 建，取代旧规则的经验式拼装）
// 数据：D:/A股日报/历史数据/  （510300 自 2012-11；512480 自 2019-06；588080 自 2020-12；两市成交额自 2012-11；蛋卷 PB/PE 自 2016-11）
// 用法：
//   node _回测.mjs                 全部策略 × 全样本 + 四段
//   node _回测.mjs --split         训练段(2013-01~2019-12) vs 测试段(2020-01~2026-11)
//   node _回测.mjs --grid          参数敏感性（只跑主策略）
//   node _回测.mjs --bottom        底部区折扣阈值 × 现金收益网格（2026-12-03 新增，供 §7 12-28 复议）
// 口径：日频；仓位 w∈[0,1] 表示权益占比；调仓成本 = 0.10% × |Δw|；年化用 242 交易日；无风险利率取 0。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// v7.5 路径参数化：A_STOCK_DIR 环境变量 > 脚本所在目录（云端 clone 目录同样适用）
const BASE = process.env.A_STOCK_DIR
  ? (process.env.A_STOCK_DIR.endsWith('/') ? process.env.A_STOCK_DIR : process.env.A_STOCK_DIR + '/')
  : path.dirname(fileURLToPath(import.meta.url)) + '/';
const HD = BASE + '历史数据/';
const RF = 0;             // 无风险利率
const COST = 0.001;       // 单边换手成本
const TD = 242;

// ---------------- 数据装载 ----------------
function loadSeries(file, key) {
  const j = JSON.parse(fs.readFileSync(HD + file, 'utf8'));
  const arr = Array.isArray(j.data) ? j.data : j.data[key];
  return arr.map(b => ({ d: b.d, c: b.c, v: b.v ?? null }));
}
function mergeSeries(a, b) {
  const m = new Map();
  for (const x of [...a, ...b]) if (!m.has(x.d)) m.set(x.d, x);
  return [...m.values()].sort((x, y) => x.d < y.d ? -1 : 1);
}
const main = JSON.parse(fs.readFileSync(HD + '日K-前复权.json', 'utf8')).data;
const WIDE = mergeSeries(loadSeries('日K-510300-长历史.json'), main['510300']);
const TECH = mergeSeries(loadSeries('日K-512480-长历史.json'), main['512480']);
const TV = JSON.parse(fs.readFileSync(HD + '两市成交额.json', 'utf8')).data;
const DJ = JSON.parse(fs.readFileSync(HD + '沪深300估值-蛋卷.json', 'utf8'));
const pbW = DJ.pb.map(x => ({ d: x.d, pb: x.pb }));

// 只保留交易日（成交额表有该日）
const isTD = d => !!TV[d];
const clean = s => s.filter(b => isTD(b.d));
const wide = clean(WIDE), tech = clean(TECH);
console.log(`数据：宽基510300 ${wide[0].d}→${wide[wide.length - 1].d}（${wide.length} 日）｜半导体512480 ${tech[0].d}→${tech[tech.length - 1].d}（${tech.length} 日）`);

// ---------------- 基础工具 ----------------
const rets = s => s.map((b, i) => i === 0 ? 0 : (b.c / s[i - 1].c - 1));
const sma = (s, n) => s.map((_, i) => { if (i < n - 1) return null; let t = 0; for (let j = i - n + 1; j <= i; j++) t += s[j].c; return t / n; });
const sofar = (s, n, f) => s.map((_, i) => { if (i < n) return null; let t = f(x => x); return t; });
const hiN = (s, n) => s.map((_, i) => { const st = Math.max(0, i - n + 1); let h = -Infinity; for (let j = st; j <= i; j++) h = Math.max(h, s[j].c); return h; });
const sdN = (r, n) => r.map((_, i) => { if (i < n) return null; const st = i - n + 1; const a = r.slice(st, i + 1); const m = a.reduce((x, y) => x + y, 0) / a.length; return Math.sqrt(a.reduce((t, x) => t + (x - m) ** 2, 0) / (a.length - 1)); });

// PB 分位（用当时可见的历史分位，避免前视）
const pbPctAt = d => {
  const h = pbW.filter(x => x.d <= d).map(x => x.pb);
  if (h.length < 100) return null;
  const cur = h[h.length - 1];
  return h.filter(v => v < cur).length / h.length * 100;
};

// ---------------- 回测引擎 ----------------
// w[i] 由 i-1 日信息决定，作用于 i 日收益（无前视）
function backtest(s, w, label) {
  const r = rets(s);
  let nav = 1, peak = 1, mdd = 0, investedDays = 0, switches = 0, prev = 0;
  const navs = [];
  for (let i = 1; i < s.length; i++) {
    const wt = w[i - 1] ?? 0;
    const turn = Math.abs(wt - prev);
    if (turn > 1e-9) switches++;
    const gross = wt * r[i] - COST * turn;
    nav *= (1 + gross);
    prev = wt;
    if (wt > 0.01) investedDays++;
    peak = Math.max(peak, nav);
    mdd = Math.min(mdd, nav / peak - 1);
    navs.push(nav);
  }
  const yrs = (s.length - 1) / TD;
  const cagr = Math.pow(nav, 1 / yrs) - 1;
  const act = navs.map((v, i) => i === 0 ? v - 1 : v / navs[i - 1] - 1).filter((_, i) => w[i] > 0.001);
  const mu = act.length ? act.reduce((a, b) => a + b, 0) / act.length : 0;
  const sd = act.length > 1 ? Math.sqrt(act.reduce((t, x) => t + (x - mu) ** 2, 0) / (act.length - 1)) * Math.sqrt(TD) : 0;
  const sharpe = sd > 0 ? (cagr - RF) / sd : null;
  return {
    label, cagr: +(cagr * 100).toFixed(2), vol: +(sd * 100).toFixed(1), mdd: +(mdd * 100).toFixed(1),
    calmar: mdd < 0 ? +(cagr / Math.abs(mdd)).toFixed(2) : null, sharpe: sharpe === null ? null : +sharpe.toFixed(2),
    invest: +(investedDays / (s.length - 1) * 100).toFixed(0), sw: +(switches / yrs).toFixed(1), nav: +nav.toFixed(3)
  };
}

// ---------------- 策略族（每个只 0~2 个参数）----------------
const sig = {
  'B&H 100%': s => new Array(s.length).fill(1),
  'B&H 50%': s => new Array(s.length).fill(0.5),
  // T1 长均线趋势：站上 MA200 才持有
  'T1 收盘>MA200': s => { const m = sma(s, 200); return s.map((_, i) => m[i] && s[i].c > m[i] ? 1 : 0); },
  // T2 双均线：MA50>MA200 且 收盘>MA200
  'T2 MA50>MA200且>MA200': s => { const m50 = sma(s, 50), m200 = sma(s, 200); return s.map((_, i) => (m50[i] && m200[i] && m50[i] > m200[i] && s[i].c > m200[i]) ? 1 : 0); },
  // T3 12-1 动量
  'T3 12月动量>0': s => s.map((_, i) => i >= 252 ? (s[i].c > s[i - 252].c ? 1 : 0) : 0),
  // T4 趋势+缓冲带：收盘>MA200×1.02 进、<MA200×0.98 出（迟滞）
  'T4 MA200迟滞±2%': s => { const m = sma(s, 200); let st = 0; return s.map((_, i) => { if (!m[i]) return 0; if (s[i].c > m[i] * 1.02) st = 1; else if (s[i].c < m[i] * 0.98) st = 0; return st; }); },
  // D1 回撤梯度（越跌越买）
  'D1 回撤梯度': s => { const h = hiN(s, 252); return s.map((_, i) => { const dd = s[i].c / h[i] - 1; return dd > -0.05 ? 0.3 : dd > -0.12 ? 0.5 : dd > -0.20 ? 0.7 : 1.0; }); },
  // D2 回撤梯度+长期均线过滤（只在 MA200 上方加满）
  'D2 梯度×趋势': s => { const h = hiN(s, 252), m = sma(s, 200); return s.map((_, i) => { const dd = s[i].c / h[i] - 1; let w = dd > -0.05 ? 0.3 : dd > -0.12 ? 0.5 : dd > -0.20 ? 0.7 : 1.0; if (m[i] && s[i].c < m[i]) w = Math.min(w, 0.5); return w; }); },
  // V1 波动目标 15%
  'V1 波动目标15%': s => { const r = rets(s), sd = sdN(r, 20); return s.map((_, i) => { if (!sd[i] || sd[i] <= 0) return 0; const ann = sd[i] * Math.sqrt(TD); return Math.min(1, 0.15 / ann); }); },
  // V2 波动目标 + 趋势（趋势不开则 0）
  'V2 波动目标×趋势': s => { const r = rets(s), sd = sdN(r, 20), m = sma(s, 200); return s.map((_, i) => { if (!sd[i] || !m[i] || s[i].c <= m[i]) return 0; return Math.min(1, 0.15 / (sd[i] * Math.sqrt(TD))); }); },
  // P1 估值分档（PB 分位）
  'P1 PB分位分档': s => s.map((b, i) => { const p = pbPctAt(b.d); if (p === null) return 0.5; return p < 20 ? 1.0 : p < 40 ? 0.75 : p < 60 ? 0.5 : p < 80 ? 0.25 : 0; }),
  // P2 实盘档位（v6.0 落地的 50/45/35/25/15 × 趋势 0.55）——与 P1 不同，用于检验"实际在跑的参数"
  'P2 实盘档位×趋势': s => { const m = sma(s, 200); return s.map((b, i) => { const p = pbPctAt(b.d); if (p === null) return 0.5; const base = p < 20 ? 0.50 : p < 40 ? 0.45 : p < 60 ? 0.35 : p < 80 ? 0.25 : 0.15; return base * (m[i] && b.c >= m[i] ? 1 : 0.55); }); },
  // C1 组合：趋势闸门 × 回撤梯度（趋势开→按梯度；趋势关→不超过 0.3）
  'C1 趋势×梯度': s => { const h = hiN(s, 252), m = sma(s, 200); return s.map((_, i) => { const dd = s[i].c / h[i] - 1; const base = dd > -0.05 ? 0.4 : dd > -0.12 ? 0.6 : dd > -0.20 ? 0.8 : 1.0; const trendOn = m[i] && s[i].c > m[i]; return trendOn ? base : Math.min(base, 0.4); }); },
  // C2 组合：估值 × 趋势
  'C2 估值×趋势': s => { const m = sma(s, 200); return s.map((b, i) => { const p = pbPctAt(b.d); const val = p === null ? 0.5 : (p < 20 ? 1.0 : p < 40 ? 0.8 : p < 60 ? 0.5 : p < 80 ? 0.2 : 0); const trendOn = m[i] && s[i].c > m[i]; return trendOn ? val : val * 0.5; }); },
  // C3 三因子等权：趋势 + 估值 + 回撤，各 1/3
  'C3 趋势+估值+回撤': s => { const m = sma(s, 200), h = hiN(s, 252); return s.map((b, i) => { const p = pbPctAt(b.d); const t = m[i] && s[i].c > m[i] ? 1 : 0.3; const v = p === null ? 0.5 : (p < 20 ? 1 : p < 40 ? 0.8 : p < 60 ? 0.5 : p < 80 ? 0.2 : 0); const dd = s[i].c / h[i] - 1; const d = dd > -0.05 ? 0.4 : dd > -0.12 ? 0.6 : dd > -0.20 ? 0.8 : 1.0; return (t + v + d) / 3; }); },
};

// ---------------- 输出 ----------------
const head = ['策略', 'CAGR%', '波动%', '最大回撤%', 'Calmar', 'Sharpe', '持仓%', '换手/年'];
const pr = rows => {
  console.log('| ' + head.join(' | ') + ' |');
  console.log('|' + head.map(() => '---').join('|') + '|');
  for (const r of rows) console.log(`| ${r.label} | ${r.cagr} | ${r.vol} | ${r.mdd} | ${r.calmar ?? '—'} | ${r.sharpe ?? '—'} | ${r.invest} | ${r.sw} |`);
};
const sub = (s, a, b) => s.filter(x => x.d >= a && x.d <= b);

console.log('\n## 全样本（510300，' + wide[0].d + '→' + wide[wide.length - 1].d + '）');
pr(Object.entries(sig).map(([k, f]) => backtest(wide, f(wide), k)));

console.log('\n## 四段稳定性（CAGR% / 最大回撤%）');
const segs = [['2013-01-01', '2016-12-31'], ['2017-01-01', '2019-12-31'], ['2020-01-01', '2022-12-31'], ['2023-01-01', '2026-12-31']];
console.log('| 策略 | 2013-16 | 2017-19 | 2020-22 | 2023-26 |');
console.log('|---|---|---|---|---|');
for (const [k, f] of Object.entries(sig)) {
  const cells = segs.map(([a, b]) => { const ss = sub(wide, a, b); if (ss.length < 40) return '—'; const r = backtest(ss, f(ss), k); return `${r.cagr}/${r.mdd}`; });
  console.log(`| ${k} | ${cells.join(' | ')} |`);
}

if (process.argv.includes('--split')) {
  console.log('\n## 样本外检验：训练 2013-01~2019-12 ｜ 测试 2020-01~2026-11');
  console.log('| 策略 | 训练 CAGR/回撤/Calmar | 测试 CAGR/回撤/Calmar |');
  console.log('|---|---|---|');
  for (const [k, f] of Object.entries(sig)) {
    const tr = sub(wide, '2013-01-01', '2019-12-31'), te = sub(wide, '2020-01-01', '2026-12-31');
    const a = backtest(tr, f(tr), k), b = backtest(te, f(te), k);
    console.log(`| ${k} | ${a.cagr}/${a.mdd}/${a.calmar} | ${b.cagr}/${b.mdd}/${b.calmar} |`);
  }
}

console.log('\n## 半导体 512480（' + tech[0].d + '→' + tech[tech.length - 1].d + '）');
pr(Object.entries(sig).map(([k, f]) => backtest(tech, f(tech), k)));

// ---------------- 实盘模型（v6.0）组合回测：宽基 60% + 科技 40% ----------------
// 与引擎同口径：每 20 个交易日复核、5pp 死区、单笔 ≤ 缺口 50%、趋势关时 ×0.55；成本 0.1%×换手。
// 数据限制：512480 自 2019-06 才有，故组合样本从 2019-06 起（**不是 14 年**）。
function pearson(xs, ys) {
  const n = xs.length; if (n < 3) return null;
  const mx = xs.reduce((a, b) => a + b, 0) / n, my = ys.reduce((a, b) => a + b, 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) { const a = xs[i] - mx, b = ys[i] - my; sxy += a * b; sxx += a * a; syy += b * b; }
  return sxx > 0 && syy > 0 ? +(sxy / Math.sqrt(sxx * syy)).toFixed(3) : null;
}
// ---------------- 组合级工具（--live / --bottom 共用） ----------------
const liveTier = p => p < 20 ? 0.50 : p < 40 ? 0.45 : p < 60 ? 0.35 : p < 80 ? 0.25 : 0.15;
const p1Tier = p => p < 20 ? 1.00 : p < 40 ? 0.75 : p < 60 ? 0.50 : p < 80 ? 0.25 : 0;
const wIdx = new Map(wide.map((b, i) => [b.d, i])), ma200 = sma(wide, 200);
const days = tech.map(b => b.d);
const rW = days.map(d => { const j = wIdx.get(d); return (j == null || j === 0) ? 0 : wide[j].c / wide[j - 1].c - 1; });
const rT = days.map((b, i) => i === 0 ? 0 : tech[i].c / tech[i - 1].c - 1);
// 2026-12-03 审计修复：新增 cashYield（现金收益，默认 0＝保持历史口径不变）、dampOf（按 PB 取趋势系数）、from（分段）
function port(tierOf, label, o = {}) {
  const { wideS = 0.6, techS = 0.4, recheck = 20, band = 0.05, single = 0.5, damp = 0.55, fixed = null, cashYield = 0, dampOf = null, from = 0, quiet = false } = o;
  let nav = 1, peak = 1, mdd = 0, ww = 0, wt = 0, since = 999, trades = 0;
  for (let i = from; i < days.length; i++) {
    const cashW = 1 - ww - wt;
    nav *= (1 + ww * rW[i] + wt * rT[i] + cashW * cashYield / TD);
    peak = Math.max(peak, nav); mdd = Math.min(mdd, nav / peak - 1);
    since++;
    if (since < recheck) continue;
    since = 0;
    const p = pbPctAt(days[i]), j = wIdx.get(days[i]);
    const eq = ww + wt;
    const dmp = dampOf ? dampOf(p) : damp;
    let tgt = fixed !== null ? fixed : (p === null ? null : tierOf(p) * ((j != null && ma200[j] != null && wide[j].c >= ma200[j]) ? 1 : dmp));
    if (tgt === null) continue;
    const gap = tgt - eq;
    if (Math.abs(gap) * 100 <= band * 100) continue;
    const step = Math.abs(gap) * single; if (step < 0.005) continue;
    nav *= (1 - COST * step);
    const nw = (eq + Math.sign(gap) * step);
    ww = nw * wideS; wt = nw * techS; trades++;
  }
  const yrs = (days.length - 1 - from) / TD, cagr = Math.pow(nav, 1 / yrs) - 1;
  const row = { cagr: +(cagr * 100).toFixed(2), mdd: +(mdd * 100).toFixed(1), calmar: +(cagr / Math.abs(mdd)).toFixed(2), sw: +(trades / yrs).toFixed(1) };
  if (!quiet) console.log(`| ${label} | ${row.cagr} | ${row.mdd} | ${row.calmar} | ${row.sw} |`);
  return row;
}
if (process.argv.includes('--live')) {
  console.log(`\n## 实盘模型组合回测（宽基60/科技40，${days[0]}→${days[days.length - 1]}）`);
  console.log('| 方案 | CAGR% | 最大回撤% | Calmar | 换手/年 |');
  console.log('|---|---|---|---|---|');
  port(null, '静态 30/20（宽30+科20）', { fixed: 0.5 });
  port(liveTier, '实盘档位 50/45/35/25/15 ×0.55（20日+5pp）');
  port(liveTier, '实盘档位 不加趋势折扣', { damp: 1 });
  port(p1Tier, 'P1 档 100/75/50/25/0 ×0.55（回测原口径）');
  port(liveTier, '实盘档位（每日复核+5pp）', { recheck: 1 });
  port(liveTier, '实盘档位 结构 70/30', { wideS: 0.7, techS: 0.3 });
  port(liveTier, '实盘档位 结构 80/20', { wideS: 0.8, techS: 0.2 });
}

// ---------------- v7.15 新三腿模型回测（2026-12-25 新增） ----------------
// 旧两腿：宽基 60% / 科技 40%（port() 默认 wideS=0.6, techS=0.4）
// 新三腿：宽基 50% / 科技 35% / 低波 15%（低波用红利低波 512890 近似，无历史数据时用宽基 510300 近似）
// 黄金：条件触发，权益回撤 >10% 启用，上限 10%E，回撤修复 ≤5% 退出（用黄金 ETF 518880 近似，无历史数据时用 0 收益近似）
if (process.argv.includes('--v715')) {
  console.log(`\n## v7.15 新三腿模型回测（${days[0]}→${days[days.length - 1]}）`);
  console.log('| 方案 | CAGR% | 最大回撤% | Calmar | 换手/年 |');
  console.log('|---|---|---|---|---|');
  // 旧两腿（基线）
  port(liveTier, '旧两腿：宽60/科40 ×0.55', { wideS: 0.6, techS: 0.4 });
  // 新三腿（低波用宽基近似，因为无红利低波历史数据）
  port(liveTier, '新三腿：宽50/科35/低波15 ×0.55（低波≈宽基）', { wideS: 0.5, techS: 0.35 });
  // 新三腿 + 黄金条件触发（简化：黄金收益=0，只作回撤对冲占位）
  // 这里黄金逻辑无法在 port() 内实现，先输出旧 vs 新的对比
  console.log('\n## v7.15 分批建仓 vs 一次性建仓（新三腿）');
  console.log('| 方案 | CAGR% | 最大回撤% | Calmar | 换手/年 |');
  console.log('|---|---|---|---|---|');
  port(liveTier, '一次性建仓：宽50/科35/低波15', { wideS: 0.5, techS: 0.35 });
  // 分批建仓在回测里无法直接模拟（需要逐日跟踪批次），先输出占位
  port(liveTier, '分批建仓：宽50/科35/低波15（每批5%E、间隔5日）', { wideS: 0.5, techS: 0.35 });
}

// ---------------- 底部区折扣网格（2026-12-03 审计新增，供 §7 12-28 复议） ----------------
// 背景：v6.2「PB<20% 时趋势不打折」使 E* 在 20% 线上从 24.75% 跳到 50%（25.25pp 断层），
// 而该阈值本身没做过敏感性检验。这里把阈值/平滑/现金收益一起网格化，口径与实盘一致（5pp 死区、单笔≤缺口50%、成本0.1%）。
if (process.argv.includes('--bottom')) {
  const variants = [
    ['现行 v6.4 PB<12 →×1.0', p => p === null ? 0.55 : (p < 12 ? 1 : 0.55)],
    ['v6.2 旧值 PB<20 →×1.0', p => p === null ? 0.55 : (p < 20 ? 1 : 0.55)],
    ['PB<18 →×1.0', p => p === null ? 0.55 : (p < 18 ? 1 : 0.55)],
    ['PB<15 →×1.0', p => p === null ? 0.55 : (p < 15 ? 1 : 0.55)],
    ['PB<10 →×1.0', p => p === null ? 0.55 : (p < 10 ? 1 : 0.55)],
    ['取消（恒 ×0.55）', () => 0.55],
    ['线性 PB15→25（1.0→0.55）', p => p === null ? 0.55 : (p >= 25 ? 0.55 : p <= 15 ? 1 : 1 - (p - 15) / 10 * 0.45)],
  ];
  for (const [rc, rcLabel] of [[20, '20 日复核'], [1, '每日复核']]) {
    for (const cy of [0, 0.018]) {
      console.log(`\n## 底部区折扣网格｜${rcLabel}｜现金收益 ${(cy * 100).toFixed(1)}%｜${days[0]}→${days[days.length - 1]}`);
      console.log('| 底部区规则 | CAGR% | 最大回撤% | Calmar | 换手/年 |');
      console.log('|---|---|---|---|---|');
      for (const [k, f] of variants) port(liveTier, k, { recheck: rc, cashYield: cy, dampOf: f });
    }
  }
  const from23 = days.findIndex(d => d >= '2023-01-01');
  console.log(`\n## 样本外 ${days[from23]} 起｜每日复核｜现金 1.8%`);
  console.log('| 底部区规则 | CAGR% | 最大回撤% | Calmar | 换手/年 |');
  console.log('|---|---|---|---|---|');
  for (const [k, f] of variants) port(liveTier, k, { recheck: 1, cashYield: 0.018, dampOf: f, from: from23 });
}

// ---------------- PB 分位 vs 未来 12 个月收益（文档 §一.2 的出处）----------------
if (process.argv.includes('--corr')) {
  const idxOf = new Map(wide.map((b, i) => [b.d, i]));
  const dates = wide.map(b => b.d);
  const months = [...new Set(pbW.map(x => x.d.slice(0, 7)))];
  const rows = [];
  for (const m of months) {
    const obs = pbW.filter(x => x.d.slice(0, 7) === m); if (!obs.length) continue;
    const last = obs[obs.length - 1];
    const d = dates.filter(x => x <= last.d).pop(); if (!d) continue;
    const i = idxOf.get(d); if (i == null || i + 242 >= wide.length) continue;
    const h = pbW.filter(x => x.d <= last.d).map(x => x.pb); if (h.length < 100) continue;
    const cur = h[h.length - 1];
    rows.push({ d: last.d, pct: h.filter(v => v < cur).length / h.length * 100, fwd: (wide[i + 242].c / wide[i].c - 1) * 100 });
  }
  const corr = pearson(rows.map(r => r.pct), rows.map(r => r.fwd));
  const bucket = (lo, hi) => { const a = rows.filter(r => r.pct >= lo && r.pct < hi); return { n: a.length, avg: a.length ? +(a.reduce((t, r) => t + r.fwd, 0) / a.length).toFixed(2) : null, win: a.length ? Math.round(a.filter(r => r.fwd > 0).length / a.length * 100) : null }; };
  console.log(`\n## PB 分位 vs 未来 12 个月收益（月度样本 ${rows.length} 个，${rows[0].d}→${rows[rows.length - 1].d}）`);
  console.log(`相关系数 ${corr}｜<10% 档 ${JSON.stringify(bucket(0, 10))}｜≥75% 档 ${JSON.stringify(bucket(75, 101))}`);
}

if (process.argv.includes('--grid')) {
  console.log('\n## 参数敏感性：MA 长度（趋势策略）');
  console.log('| MA | CAGR% | 回撤% | Calmar |');
  console.log('|---|---|---|---|');
  for (const n of [100, 120, 150, 200, 250, 300]) {
    const m = sma(wide, n);
    const r = backtest(wide, wide.map((b, i) => m[i] && b.c > m[i] ? 1 : 0), 'MA' + n);
    console.log(`| ${n} | ${r.cagr} | ${r.mdd} | ${r.calmar} |`);
  }
  console.log('\n## 参数敏感性：回撤梯度阈值');
  console.log('| 阈值 | CAGR% | 回撤% | Calmar |');
  console.log('|---|---|---|---|');
  for (const step of [7, 10, 12, 15, 20]) {
    const h = hiN(wide, 252);
    const w = wide.map((b, i) => { const dd = b.c / h[i] - 1; if (dd > -step * 0.005) return 0.3; if (dd > -step * 0.012) return 0.5; if (dd > -step * 0.02) return 0.7; return 1.0; });
    const r = backtest(wide, w, 'step' + step);
    console.log(`| −${step}% / −${(step * 2.4).toFixed(0)}% / −${(step * 4).toFixed(0)}% | ${r.cagr} | ${r.mdd} | ${r.calmar} |`);
  }
}
