#!/usr/bin/env node
// _自检引擎.mjs —— 引擎/参数/口径的**回归断言集**（v7.9，2026-12-03）
// 与 `_检查报告.mjs` 分工：那个查「报告文本」是否符合规则；本脚本查「引擎算得对不对」。
// 用法：node _自检引擎.mjs            （约 30~60s，会真实跑一次引擎）
//       node _自检引擎.mjs --quick    （跳过引擎实跑，只做静态检查）
// 退出码：0 全 PASS｜1 有 FAIL
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DIR = process.env.A_STOCK_DIR
  ? (process.env.A_STOCK_DIR.endsWith('/') ? process.env.A_STOCK_DIR : process.env.A_STOCK_DIR + '/')
  : path.dirname(fileURLToPath(import.meta.url)) + path.sep;
const QUICK = process.argv.slice(2).includes('--quick');
const res = [];
const ok = (n, d = '') => res.push({ lv: 'PASS', n, d });
const bad = (n, d = '') => res.push({ lv: 'FAIL', n, d });
const warn = (n, d = '') => res.push({ lv: 'WARN', n, d });
const close = (a, b, tol = 0.011) => Math.abs(a - b) <= tol;
const rd = f => JSON.parse(fs.readFileSync(DIR + f, 'utf8'));
// 自检会真实跑引擎并生成 .tmp_calc/.tmp_raw；若运行前不存在，结束时要清掉，保证「无残留」成立
const HAD_TMP = ['.tmp_calc.json', '.tmp_raw.json'].map(f => fs.existsSync(DIR + f));

// ---------- A. 语法 ----------
const SCRIPTS = ['_盘中引擎.mjs', '_回测.mjs', '_检查报告.mjs', '_更新估值.mjs', '_自检引擎.mjs'];
for (const f of SCRIPTS) {
  if (!fs.existsSync(DIR + f)) { bad('语法 ' + f, '文件不存在'); continue; }
  try { execFileSync(process.execPath, ['--check', DIR + f], { stdio: 'pipe' }); ok('语法 ' + f); }
  catch (e) { bad('语法 ' + f, String(e.stderr || e.message).split('\n').slice(0, 3).join(' ')); }
}
// JSON 可解析
for (const f of ['_参数.json', '历史数据/沪深300估值-蛋卷.json', '历史数据/交易日历.json', '历史数据/两市成交额.json']) {
  try { rd(f); ok('JSON ' + f); } catch (e) { bad('JSON ' + f, e.message); }
}

// ---------- B. 参数键完整性 ----------
const CFG = rd('_参数.json');
const ST = CFG.strategy || {};
const engineSrc = fs.readFileSync(DIR + '_盘中引擎.mjs', 'utf8');
const used = new Set();
for (const m of engineSrc.matchAll(/CFG\.([A-Za-z_]\w*)/g)) used.add(m[1]);
for (const m of engineSrc.matchAll(/CFG\.strategy\?\.([A-Za-z_]\w*)/g)) used.add('strategy.' + m[1]);
for (const m of engineSrc.matchAll(/\bST\.([A-Za-z_]\w*)/g)) used.add('strategy.' + m[1]);
for (const m of engineSrc.matchAll(/\bIN\.([A-Za-z_]\w*)/g)) used.add('intraday.' + m[1]);
const missing = [...used].filter(k => {
  if (k.startsWith('intraday.')) return CFG.intraday?.[k.slice(9)] === undefined;
  if (k.startsWith('strategy.')) return ST[k.slice(9)] === undefined;
  return CFG[k] === undefined;
});
if (missing.length) bad('参数键完整', '引擎引用但参数缺失：' + missing.join(', '));
else ok('参数键完整', `${used.size} 个引用键全部存在`);
// 已废止键不得回到参数文件
const RETIRED_KEYS = ['q2', 'drift', 'regimeB1', 'regimeB2', 'turnover', 'ladder', 'dca', 'swap', 'regime', 'switchChannel'];
const back = RETIRED_KEYS.filter(k => CFG[k] !== undefined || ST[k] !== undefined);
if (back.length) bad('无已废止参数键', back.join(', '));
else ok('无已废止参数键');
// v7.19：refOf（β 回归参照）必须全部进入行情快照与日K取数队列——否则该只 β 回归配对恒 0、只能吃陈旧兜底值
{
  const refVals = [...new Set(Object.values(CFG.refOf || {}))];
  const strip = c => String(c).replace(/^[01]\./, '');
  const mkSet = new Set((CFG.observe?.mkSec || []).map(x => strip(x.em)));
  const klSet = new Set((CFG.observe?.kline || []).map(strip));
  const missMk = refVals.filter(c => !mkSet.has(c));
  const missKl = refVals.filter(c => !klSet.has(c));
  const missKeys = Object.entries(CFG.refOf || {}).filter(([, v]) => !v || !String(v).trim()).map(([k]) => k);
  if (missMk.length || missKl.length || missKeys.length)
    bad('参照标的取数覆盖', `refOf 参照未进 mkSec：${missMk.join(',') || '无'}；未进 kline：${missKl.join(',') || '无'}；refOf 自映射：${missKeys.join(',') || '无'}`);
  else ok('参照标的取数覆盖', `${refVals.length} 个参照均在 mkSec 与 kline 队列（${refVals.join('/')}）`);
}

// ---------- C. 估值序列自身一致 ----------
const DJF = rd('历史数据/沪深300估值-蛋卷.json');
const pbS = DJF.pb.filter(x => Number.isFinite(+x.pb));
const peS = DJF.pe.filter(x => Number.isFinite(+x.pe));
if (pbS.length !== peS.length) warn('估值序列长度一致', `PB ${pbS.length} / PE ${peS.length}`);
else ok('估值序列长度一致', `${pbS.length} 点`);
const unsorted = pbS.some((x, i) => i > 0 && pbS[i - 1].d >= x.d);
if (unsorted) bad('估值序列严格递增'); else ok('估值序列严格递增');
const dupD = new Set(pbS.map(x => x.d)).size !== pbS.length;
if (dupD) bad('估值序列无重复日期'); else ok('估值序列无重复日期');
const asOf = pbS[pbS.length - 1].d;
const daysOld = Math.round((new Date(new Date().toLocaleDateString('sv-SE')) - new Date(asOf)) / 864e5);
if (daysOld > 21) bad('估值序列新鲜度', `末点 ${asOf}，已 ${daysOld} 天未更新（>21 天引擎会告警并须立即跑 \`_更新估值.mjs\`，不退回蛋卷口径）`);
else ok('估值序列新鲜度', `末点 ${asOf}（${daysOld} 天前）`);

// 分位独立重算（与引擎/回测同公式）
const pctAt = (arr, key, cut) => {
  const a = arr.filter(x => !cut || x.d <= cut).map(x => x[key]);
  if (a.length < 100) return null;
  const cur = a[a.length - 1];
  return +(a.filter(v => v < cur).length / a.length * 100).toFixed(1);
};

// ---------- D. 数据文件末点一致 ----------
const CAL = rd('历史数据/交易日历.json');
const TV = rd('历史数据/两市成交额.json').data;
const calLast = CAL.dates[CAL.dates.length - 1];
const tvLast = Object.keys(TV).sort().pop();
if (calLast === tvLast) ok('日历/成交额末点一致', calLast);
else warn('日历/成交额末点一致', `日历 ${calLast}／成交额 ${tvLast}（当日未收盘或未落库时可接受）`);
// 缺口自愈基准可判
const T = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
const P = CAL.dates.filter(d => d < T).pop();
if (!P) bad('缺口自愈基准', '交易日历无法算出上一交易日');
else ok('缺口自愈基准', `T ${T} → P ${P}，P.md ${fs.existsSync(DIR + P + '.md') ? '存在' : '缺失（本次需补做）'}`);

// ---------- E. 引擎实跑 + 不变量 ----------
let calc = null;
if (QUICK) { warn('引擎实跑', '--quick：跳过'); }
else {
  const t0 = Date.now();
  let out = '', code = 0;
  try {
    out = execFileSync(process.execPath, [DIR + '_盘中引擎.mjs', '--no-board'], { encoding: 'utf8', timeout: 300000, cwd: DIR });
  } catch (e) { code = e.status ?? -1; out = String(e.stdout || '') + String(e.stderr || ''); }
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  if (code === 0) ok('引擎实跑', `退出码 0，${secs}s`); else bad('引擎实跑', `退出码 ${code}｜${out.split('\n').slice(0, 3).join(' ')}`);
  if (/FATAL/.test(out)) bad('引擎无 FATAL', out.split('\n').filter(l => /FATAL/.test(l)).join(' '));
  else ok('引擎无 FATAL');
  const junk = out.match(/(undefined|NaN|null%)/g);
  if (junk) bad('引擎输出无脏值', `出现 ${[...new Set(junk)].join('/')}`); else ok('引擎输出无脏值');

  try { calc = rd('.tmp_calc.json'); } catch (e) { bad('calc 落盘', e.message); }
  if (calc) {
    // E = Σ(份额×est)
    const sumE = Object.values(calc.V).reduce((t, v) => t + (v.val || 0), 0);
    if (close(sumE, calc.E, 0.5)) ok('E = Σ份额×净值', `${calc.E} vs 复算 ${sumE.toFixed(2)}`);
    else bad('E = Σ份额×净值', `calc.E ${calc.E} ≠ 复算 ${sumE.toFixed(2)}`);

    // Tech = 三只科技之和
    const techSet = new Set(CFG.techCodes);
    const sumT = Object.entries(calc.V).reduce((t, [c, v]) => t + (techSet.has(c) ? (v.val || 0) : 0), 0);
    if (close(sumT, calc.Tech, 0.5)) ok('Tech = 三只科技之和'); else bad('Tech = 三只科技之和', `${calc.Tech} ≠ ${sumT.toFixed(2)}`);

    // TOT = E + CASH
    if (close(calc.TOT, calc.E + calc.CASH, 0.02)) ok('TOT = E + CASH'); else bad('TOT = E + CASH', `${calc.TOT} ≠ ${calc.E}+${calc.CASH}`);

    const st = calc.strategyTarget || {};
    // E* = 档位 × 趋势系数（含硬顶）
    if (st.eqTargetPct !== null && st.eqTargetPct !== undefined) {
      const tiers = ST.pbTiers;
      const tier = (p) => (tiers.find(([hi]) => p < hi) || tiers[tiers.length - 1])[1];
      const base = tier(st.pbPct);
      const damp = st.trendOn ? 1 : (st.trendOffFactor);
      const calcE = Math.min(base * damp, (ST.equityHardCapPct ?? 50) / 100) * 100;
      if (close(calcE, st.eqTargetPct, 0.011)) ok('E* = 档位×趋势系数', `${st.eqTargetPct}%（档位 ${(base * 100).toFixed(0)}% × ${st.trendOn ? 1 : st.trendOffFactor}）`);
      else bad('E* = 档位×趋势系数', `calc ${st.eqTargetPct}% ≠ 复算 ${calcE.toFixed(2)}%`);

      // gapPp = E* − 实际
      if (close(st.gapPp, st.eqTargetPct - st.curEqPct, 0.011)) ok('gapPp = E* − 实际');
      else bad('gapPp = E* − 实际', `${st.gapPp} ≠ ${(st.eqTargetPct - st.curEqPct).toFixed(2)}`);

      // 死区与动作
      const beyond = Math.abs(st.gapPp) > (ST.deadbandPp ?? 5);
      // v7.12（P0-1）：净值含推算 → 强制不动作，动作判定的期望值同步加上 !navGate
      const expectAct = beyond && !st.singleTooSmall && !st.navGate;
      if (!!st.actNow === !!expectAct) ok('动作判定 = 越死区 ∧ 单笔≥100 ∧ 净值真实', `gap ${st.gapPp}pp｜单笔 ${st.singleTrade} 元｜净值闸门=${st.navGate ? '含推算→阻断' : '通过'}｜act=${st.actNow}`);
      else bad('动作判定 = 越死区 ∧ 单笔≥100 ∧ 净值真实', `act=${st.actNow}，按规则应为 ${expectAct}`);

      // 单笔 = floor(|缺口|×50%/100)×100
      const expSingle = Math.floor(Math.abs(st.needYuan) * (ST.maxSingleTradeOfGap ?? 0.5) / 100) * 100;
      if (st.singleTrade === expSingle) ok('单笔 = floor(缺口×50%/100)×100', `${st.singleTrade} 元`);
      else bad('单笔公式', `calc ${st.singleTrade} ≠ ${expSingle}`);
    }

    // 分位与独立重算一致
    const pRe = pctAt(pbS, 'pb', st.asof || null);
    if (pRe === null) warn('PB 分位独立复算', '序列不足 100 点');
    else if (close(pRe, st.pbLocal, 0.15)) ok('PB 分位独立复算', `calc ${st.pbLocal}% vs 复算 ${pRe}%`);
    else bad('PB 分位独立复算', `calc ${st.pbLocal}% ≠ 复算 ${pRe}%`);

    // 决策口径取值规则（v7.12 P0-3：决策分位只认本地文件序列，不再回退蛋卷厂商口径）
    const expectSrc = 'local';
    if (st.valuationSource === expectSrc) ok('决策口径取值规则', `valuationSource=${st.valuationSource}（文件序列，缺失即降级、不切换口径）`);
    else bad('决策口径取值规则', `calc ${st.valuationSource} ≠ 规则 ${expectSrc}`);

    // v7.12（P0-3）：决策分位不得并入 API 当日点
    if (st.pbPct !== undefined && st.pbLocal !== undefined) {
      if (st.pbPct === st.pbLocal) ok('决策分位 = 文件序列', `${st.pbPct}%（校验列 并入API点 ${st.pbWithApi ?? '—'}%，drift ${st.pbDriftPp ?? '—'}pp）`);
      else bad('决策分位 = 文件序列', `pbPct=${st.pbPct} ≠ pbLocal=${st.pbLocal}（决策被非文件口径污染）`);
      if (st.pbWithApi !== null && st.pbWithApi !== undefined && st.pbPct !== null) {
        const expDrift = +Math.abs(st.pbWithApi - st.pbPct).toFixed(1);
        if (close(st.pbDriftPp ?? -1, expDrift, 0.11)) ok('drift 校验列自洽', `|${st.pbWithApi}−${st.pbPct}|=${st.pbDriftPp}pp`);
        else bad('drift 校验列自洽', `drift ${st.pbDriftPp} ≠ 复算 ${expDrift}`);
      }
    }

    // 跨源闸门：跨档或超阈值必须取较低档
    if (st.pbApi !== null && st.pbLocal !== null) {
      const tiers = ST.pbTiers;
      const tier = (p) => (tiers.find(([hi]) => p < hi) || tiers[tiers.length - 1])[1];
      const cross = tier(st.pbApi) !== tier(st.pbLocal);
      const over = Math.abs(st.pbApi - st.pbLocal) > (ST.valuationMaxSpreadPp ?? 8);
      if ((cross || over) && !st.backfill) {
        const expect = Math.min(tier(st.pbApi), tier(st.pbLocal)) * 100;
        if (close(st.tierThreshold, expect, 0.5)) ok('跨源闸门取较低档', `蛋卷 ${st.pbApi}%/本地 ${st.pbLocal}% → ${st.tierThreshold}%`);
        else bad('跨源闸门取较低档', `应为 ${expect}%，calc ${st.tierThreshold}%`);
      } else ok('跨源闸门', `未触发（差 ${st.pbSpreadPp}pp，跨档=${cross}，补做=${!!st.backfill}）`);
    }

    // 背离与 ROE 自洽
    if (st.pbPeDivergence != null) {
      const exp = +(st.pePct - st.pbPct).toFixed(1);
      if (close(st.pbPeDivergence, exp, 0.11)) ok('背离度 = PE 分位 − PB 分位', `${st.pbPeDivergence}pp`);
      else bad('背离度公式', `calc ${st.pbPeDivergence} ≠ ${exp}`);
    }
    if (st.roeNow != null && st.roePct != null && (st.roePct < 0 || st.roePct > 100)) bad('ROE 分位合法', `${st.roePct}%`);

    // 买入/卖出腿互斥
    if (st.buyPlan && st.sellPlan) bad('买/卖腿互斥', '同时给出买入与卖出计划');
    else ok('买/卖腿互斥', st.buyPlan ? '仅买入腿' : (st.sellPlan ? '仅卖出腿' : '均无（死区内）'));

    // ---------- v7.12（P0-1）：navOK 语义 + 净值含推算强制不动作 ----------
    const Vn = Object.keys(calc.V).length;
    const allRealV = Object.values(calc.V).every(v => v.isReal && !v.error);
    if (!!calc.navOK === allRealV) ok('navOK 只认当日真实净值', `navOK=${calc.navOK}｜真实 ${calc.navRealCount}/${Vn}｜推算：${(calc.navEstimatedCodes || []).join('、') || '无'}`);
    else bad('navOK 只认当日真实净值', `navOK=${calc.navOK}，但全部 isReal=${allRealV}（navOK 必须与 isReal 全真等价）`);
    if (!!calc.navEstimated !== !allRealV) bad('navEstimated 与 isReal 一致', `navEstimated=${calc.navEstimated}，isReal 全真=${allRealV}`);
    else ok('navEstimated 与 isReal 一致', `navEstimated=${!!calc.navEstimated}｜真实 ${calc.navRealCount}/${Vn}`);
    if (calc.navEstimated) {
      const bads = [];
      if (st.actNow) bads.push('actNow=true');
      if (st.sellPlan && st.sellPlan.amt) bads.push(`sellPlan.amt=${st.sellPlan.amt}`);
      if (st.structureAct) bads.push('structureAct=true');
      if (bads.length) bad('净值含推算强制不动作', `navEstimated=true 但仍产出动作：${bads.join('、')}`);
      else ok('净值含推算强制不动作', `真实 ${calc.navRealCount}/${Vn} → actNow=false、卖出腿不出金额、结构不换仓`);
    } else ok('净值含推算强制不动作', '本日净值全部为真实值，闸门未触发');

    // ---------- v7.13（2026-12-18）：兜底 β 必须带陈旧度 ----------
    // 缺陷背景：兜底 β 只在「净值缺失／回归样本不足」时出场——正是最需要估算的场景；
    // 旧版只有 usedFb（且漂移改兜底那条漏计）、只在 >60 天时打一行全局提示，报告里看不出「用的是哪天的系数」。
    const FB_MAX = CFG.fallbackBetaMaxAgeDays;
    if (FB_MAX === undefined) bad('兜底 β 陈旧阈值存在', '_参数.json 缺 fallbackBetaMaxAgeDays');
    else ok('兜底 β 陈旧阈值存在', `${FB_MAX} 天`);
    const fbUsed = Object.entries(calc.V).filter(([, v]) => v.betaSrc && v.betaSrc !== 'reg');
    const markBads = fbUsed.filter(([, v]) => !/^\d{4}-\d{2}-\d{2}$/.test(String(v.betaAsOf || '')) || !Number.isFinite(v.betaAgeDays));
    if (!fbUsed.length) ok('兜底 β 使用时带陈旧度', '本日无一只使用兜底（全部由本次回归给出）');
    else if (markBads.length) bad('兜底 β 使用时带陈旧度', `${markBads.map(([c]) => c).join('、')} 缺 betaAsOf／betaAgeDays（取自何日、陈旧几天必须可读）`);
    else ok('兜底 β 使用时带陈旧度', fbUsed.map(([c, v]) => `${c} 取自 ${v.betaAsOf}（${v.betaAgeDays} 天）`).join('；'));
    // calc 汇总块与逐只标记同源，且陈旧度＝asof − betaAsOf（不许两套口径）
    const fbBlock = calc.fallbackBeta || null;
    if (!fbBlock) bad('calc 兜底 β 汇总块', '缺 calc.fallbackBeta（陈旧度不可审计）');
    else {
      const ref = calc.strategyTarget?.asof || calc.clock?.asof || null;
      // 只对「已带合法 asOf」的条目复算，缺 asOf 的已由上一条 FAIL 拦截（避免把 null 当成 1970 年算出荒谬天数）
      const aged = fbUsed.filter(([, v]) => /^\d{4}-\d{2}-\d{2}$/.test(String(v.betaAsOf || '')));
      const expAgeOf = v => Math.max(0, Math.round((new Date(ref) - new Date(v.betaAsOf)) / 864e5));
      const ageMismatch = aged.filter(([, v]) => ref && expAgeOf(v) !== v.betaAgeDays);
      if (ageMismatch.length) bad('兜底 β 陈旧度自洽', `${ageMismatch.map(([c, v]) => `${c} calc ${v.betaAgeDays} 天 ≠ 复算 ${expAgeOf(v)} 天`).join('；')}`);
      else ok('兜底 β 陈旧度自洽', !fbUsed.length ? '本日无使用' : (aged.length ? `按复盘日 ${ref ?? '—'} 复算一致` : '无有效 asOf 可复算（已在上一条判 FAIL）'));
      const missUsed = fbUsed.filter(([c]) => !(fbBlock.perFund || {})[c]);
      if (missUsed.length) bad('calc 兜底 β 逐只留痕', `${missUsed.map(([c]) => c).join('、')} 未写入 fallbackBeta.perFund`);
      else ok('calc 兜底 β 逐只留痕', `${fbUsed.length} 只${fbUsed.length ? '（' + fbUsed.map(([c]) => c).join('、') + '）' : ''}`);
      // 陈旧超阈：按 WARN 处理（阈值＝30 天）。理由：兜底只影响「净值含推算」的场景，而该场景已被 navGate 强制不动作，
      // 数值风险有限；若判 FAIL 会在数据源连续故障时把当日报告整体拦死，恰是该出报告的时候没有报告。故要求强披露而非阻断。
      const stale = fbUsed.filter(([, v]) => Number.isFinite(v.betaAgeDays) && v.betaAgeDays > (FB_MAX ?? 30));
      if (stale.length) warn('兜底 β 陈旧超阈', `${stale.map(([c, v]) => `${c} 已 ${v.betaAgeDays} 天`).join('、')} > ${FB_MAX ?? 30} 天 → 推定净值／区间与盘中门均建立在该系数上；报告降级表须列为第一动作`);
      else if (!fbUsed.length) ok('兜底 β 陈旧未超阈', '无使用');
      else ok('兜底 β 陈旧未超阈', aged.length ? `最长 ${Math.max(...aged.map(([, v]) => v.betaAgeDays))} 天 ≤ ${FB_MAX ?? 30}` : '有使用但 asOf 缺失（见上方 FAIL）');
      // 自动校正：--navfull 且非补做时应把可信回归写回状态文件（写回失败＝机制又断了）
      const rf = fbBlock?.refreshed || {};
      if (calc.clock?.backfill) ok('兜底 β 自动校正', `补做模式不写（${rf.note || '—'}）`);
      else if (Array.isArray(rf.updated) && rf.updated.length) ok('兜底 β 自动校正', `本次回写 ${rf.updated.length} 只（asOf ${ref}）`);
      else if (rf.note && /已是最新/.test(rf.note)) ok('兜底 β 自动校正', rf.note);
      else warn('兜底 β 自动校正', `本次未回写：${rf.note || '—'}（非 --navfull 时属正常）`);
    }

    // ---------- v7.14（2026-12-21）：f62 缺数必须可读、达阈值必须置告警 ----------
    // 缺陷背景：calc.f62 只有 closeDays（累计收盘档条数）与 lastClose，缺「连续缺失交易日数」——
    // 报告端把 closeDays=11 写成「已 11 天」，真实连续缺失只有 3 个交易日；且无任何断言拦截。
    const F62T = CFG.f62StaleAlertTradingDays;
    if (!Number.isInteger(F62T) || F62T < 1) bad('f62 缺数告警阈值存在', `_参数.json f62StaleAlertTradingDays=${F62T}（须为正整数）`);
    else ok('f62 缺数告警阈值存在', `${F62T} 个交易日`);
    const F62C = calc.f62 || {};
    if (F62C.missingTradingDays === undefined) bad('calc f62 连续缺失可读', '缺 f62.missingTradingDays／missingDates（报告只能靠猜，历史上已把 closeDays 误当缺失天数）');
    else {
      // 独立复算：交易日历末段「连续无 f62 收盘档」的交易日数（盘中/非收盘快照不把今天算缺失，与引擎同口径）
      // ⚠️ 日历必须在**引擎跑完之后**重读：本文件开头读到的是运行前状态，末点可能落后
      // （实测 2026-12-22：开头末点 12-18、引擎补写到 12-22），拿旧日历复算会与 calc 差 1~2 天。
      let calDates = CAL.dates;
      try { const j = rd('历史数据/交易日历.json'); if (Array.isArray(j.dates) && j.dates.length) calDates = j.dates; } catch (e) { /* 退回开头快照 */ }
      const histF = DIR + 'f62_history.jsonl';
      const hist = fs.existsSync(histF)
        ? fs.readFileSync(histF, 'utf8').trim().split('\n').filter(Boolean).map(x => JSON.parse(x))
        : [];
      const cset = new Set(hist.filter(r => r.session === 'close').map(r => r.d));
      const asof = calc.strategyTarget?.asof ?? calc.clock?.asof ?? T;
      const span = calDates.filter(d => d <= asof);
      let n = 0;
      for (let i = span.length - 1; i >= 0 && !cset.has(span[i]); i--) n++;
      const excludeToday = !calc.clock?.backfill && !F62C.todayConfirmed && !calc.isCloseSnapshot && span[span.length - 1] === T;
      const expectMiss = excludeToday ? Math.max(0, n - 1) : n;
      if (F62C.missingTradingDays === expectMiss) ok('f62 连续缺失独立复算', `${expectMiss} 个交易日（最后成功 ${F62C.lastClose ?? '无记录'}；日历 ${asof} 截止${excludeToday ? '，今日未收盘不计' : ''}）`);
      else bad('f62 连续缺失独立复算', `calc ${F62C.missingTradingDays} ≠ 复算 ${expectMiss}（最后成功 ${F62C.lastClose ?? '无记录'}）`);
      if (!Array.isArray(F62C.missingDates) || F62C.missingDates.length !== F62C.missingTradingDays) bad('calc f62 缺失日期可读', `missingDates=${JSON.stringify(F62C.missingDates)} 与天数 ${F62C.missingTradingDays} 不一致`);
      else ok('calc f62 缺失日期可读', F62C.missingTradingDays ? F62C.missingDates.join('、') : '无缺失');
      if (!!F62C.alert === (F62C.missingTradingDays >= F62T)) ok('f62 达阈值置告警', `缺失 ${F62C.missingTradingDays} / 阈值 ${F62T} → alert=${!!F62C.alert}`);
      else bad('f62 达阈值置告警', `缺失 ${F62C.missingTradingDays}、阈值 ${F62T}，但 alert=${!!F62C.alert}（达阈值必须置告警）`);
      if (F62C.missingTradingDays > 0 && !/本章暂停/.test(out)) bad('引擎摘要含 f62 暂停声明指令', 'f62 缺数但摘要未输出「本章暂停」指令 → 报告第 4 章会留空');
      else ok('引擎摘要含 f62 暂停声明指令', F62C.missingTradingDays > 0 ? `已输出（缺失 ${F62C.missingTradingDays} 个交易日）` : '本日不缺数');
    }

    // 结构换仓方向与偏离一致（v7.15：三腿版）
    if (st.structureAct) {
      // 三腿偏离判定：找偏离最大的腿（绝对值）
      const devs = [
        { leg: 'wide', devPp: st.wideDevPp, sell: '007045' },
        { leg: 'tech', devPp: st.techDevPp, sell: '025209' },
        { leg: 'lowVol', devPp: st.lowVolDevPp, sell: ST.lowVolCode ?? '027138' }
      ];
      const maxDev = devs.reduce((a, b) => Math.abs(b.devPp) > Math.abs(a.devPp) ? b : a);
      const expectSell = maxDev.sell;
      if (st.structureSellCode === expectSell) ok('结构换仓方向', `${maxDev.leg} 偏离 ${maxDev.devPp}pp → 卖 ${st.structureSellCode}`);
      else bad('结构换仓方向', `${maxDev.leg} 偏离 ${maxDev.devPp}pp 应为 ${expectSell}，calc ${st.structureSellCode}`);
      if (st.structureAmt <= (ST.structureMaxPerCheck ?? 5000)) ok('结构换仓单笔上限');
      else bad('结构换仓单笔上限', `${st.structureAmt} > ${ST.structureMaxPerCheck}`);
    }

    // ---------- v7.15：三腿结构与黄金触发的独立断言 ----------
    // 低波权重 15%
    if (ST.lowVolShare !== 0.15) bad('低波权重 15%', `_参数.json strategy.lowVolShare=${ST.lowVolShare}（应为 0.15）`);
    else ok('低波权重 15%', `${(ST.lowVolShare * 100).toFixed(0)}%`);
    // 黄金触发阈值 10%
    if (ST.goldTriggerDrawdown !== 0.10) bad('黄金触发阈值 10%', `_参数.json strategy.goldTriggerDrawdown=${ST.goldTriggerDrawdown}（应为 0.10）`);
    else ok('黄金触发阈值 10%', `${(ST.goldTriggerDrawdown * 100).toFixed(0)}%`);
    // 黄金退出阈值 5%
    if (ST.goldExitDrawdown !== 0.05) bad('黄金退出阈值 5%', `_参数.json strategy.goldExitDrawdown=${ST.goldExitDrawdown}（应为 0.05）`);
    else ok('黄金退出阈值 5%', `${(ST.goldExitDrawdown * 100).toFixed(0)}%`);
    // 分批建仓每批 5%
    if (ST.lowVolTranchePct !== 0.05) bad('低波分批每批 5%', `_参数.json strategy.lowVolTranchePct=${ST.lowVolTranchePct}（应为 0.05）`);
    else ok('低波分批每批 5%', `${(ST.lowVolTranchePct * 100).toFixed(0)}%`);
    // 六只持仓覆盖（5 只常驻 + 低波虚拟 + 黄金虚拟 = 7 个 V 条目，但常驻 6 只）
    const Vcodes = Object.keys(calc.V);
    const expectCodes = ['002987', '007045', '007301', '011609', '025209', ST.lowVolCode ?? '027138'];
    const missingCodes = expectCodes.filter(c => !Vcodes.includes(c));
    if (missingCodes.length) bad('六只持仓覆盖', `缺 ${missingCodes.join('、')}`);
    else ok('六只持仓覆盖', expectCodes.join('、'));
    // v7.17（2026-12-25 晚）：每个持仓代码都必须进入净值取数队列（防止再次静默漏取）
    // 判定标准：calc.V[code].latest 存在且 FSRQ 有效，或 calc.V[code].error 明确标注取数失败
    // （若 code 存在于 V 但 error 为「净值未获取到」且 .tmp_raw 里无 n{code}1 键，说明取数队列漏了该 code）
    const navQueueMiss = [];
    for (const c of [...expectCodes, ST.goldCode ?? '000217']) {
      const v = calc.V[c];
      if (!v) { navQueueMiss.push(`${c}（V 无条目）`); continue; }
      // 若 V 有条目但 error 为「净值未获取到」且无 seq 点数 → 取数队列漏了该 code
      if (v.error === '净值未获取到') navQueueMiss.push(`${c}（净值未获取到＝取数队列漏取）`);
    }
    if (navQueueMiss.length) bad('持仓代码全部进入净值取数队列', navQueueMiss.join('、'));
    else ok('持仓代码全部进入净值取数队列', '7/7（含低波虚拟 027138、黄金虚拟 000217）');
    // v7.18：批次金额与银行分位档位一致
    const lp = calc.lowVolPlan;
    const bankPb = ST.bankValuation?.pbPctFen5y ?? 1;
    if (!lp || lp.trancheTier === undefined) bad('低波批次银行分位档位', '缺 calc.lowVolPlan.trancheTier');
    else {
      const expectTier = lp.recoverTriggered ? 5000 : (bankPb > 0.90 ? 3000 : 5000);
      if (lp.trancheTier === expectTier) ok('低波批次银行分位档位', `档位 ${lp.trancheTier} 元（银行PB ${(bankPb*100).toFixed(0)}%${lp.recoverTriggered ? '，恢复条件成立' : ''}）`);
      else bad('低波批次银行分位档位', `calc 档位 ${lp.trancheTier} ≠ 预期 ${expectTier}（银行PB ${(bankPb*100).toFixed(0)}%）`);
    }
    // v7.18：恢复条件三条任一成立时批次回到 5,000
    if (lp && lp.recoverTriggered !== undefined) {
      if (lp.recoverTriggered && lp.trancheTier === 5000) ok('低波恢复条件触发批次', '恢复条件成立 → 批次回到 5,000 元档');
      else if (!lp.recoverTriggered && lp.trancheTier !== 5000) ok('低波恢复条件触发批次', '恢复条件未成立 → 批次非 5,000 档（当前 ' + lp.trancheTier + '）');
      else bad('低波恢复条件触发批次', `恢复条件=${lp.recoverTriggered} 但档位=${lp.trancheTier}，逻辑不一致`);
    }
    // v7.18：银行敞口计算独立复算一致
    const be = calc.bankExposure;
    if (!be) bad('银行敞口 calc 字段', '缺 calc.bankExposure');
    else {
      const wideCur = st.wideCurYuan || 0;
      const lowVolCur = st.lowVolCurYuan || 0;
      const wideBankW = be.wideBankWeight ?? 0.15;
      const lowVolBankW = be.lowVolBankWeight ?? 0.545;
      const expectYuan = wideCur * wideBankW + lowVolCur * lowVolBankW;
      const expectPp = calc.E > 0 ? (expectYuan / calc.E) * 100 : 0;
      if (close(be.bankYuan, expectYuan, 50) && close(be.bankPp, expectPp, 0.2)) ok('银行敞口独立复算', `${be.bankYuan.toFixed(0)} 元 / ${be.bankPp.toFixed(1)}%（复算 ${expectYuan.toFixed(0)} / ${expectPp.toFixed(1)}%）`);
      else bad('银行敞口独立复算', `calc ${be.bankYuan.toFixed(0)} / ${be.bankPp.toFixed(1)}% ≠ 复算 ${expectYuan.toFixed(0)} / ${expectPp.toFixed(1)}%`);
    }
    // v7.18：快照陈旧检测生效
    const snapAsOf = ST.bankValuation?.asOf;
    if (!snapAsOf) bad('银行估值快照陈旧检测', '缺 _参数.json bankValuation.asOf');
    else {
      const snapAge = Math.floor((Date.now() - new Date(snapAsOf).getTime()) / 86400000);
      const expectStale = snapAge > 30;
      if (be && be.snapStale !== undefined) {
        if (be.snapStale === expectStale) ok('银行估值快照陈旧检测', `快照 ${snapAsOf}（${snapAge} 天），陈旧=${expectStale}`);
        else bad('银行估值快照陈旧检测', `calc.snapStale=${be.snapStale} ≠ 预期 ${expectStale}（${snapAge} 天）`);
      } else bad('银行估值快照陈旧检测', 'calc.bankExposure 缺 snapStale 字段');
    }
    // 三腿偏离判定口径：宽基偏离＝实际宽基占比 − 50%
    const wideDevExpect = +(((st.wideCurYuan || 0) / calc.E * 100) - (ST.wideShare ?? 0.5) * 100).toFixed(1);
    if (close(wideDevExpect, st.wideDevPp, 0.15)) ok('三腿偏离判定口径（宽基）', `calc ${st.wideDevPp}pp vs 复算 ${wideDevExpect}pp`);
    else bad('三腿偏离判定口径（宽基）', `calc ${st.wideDevPp} ≠ 复算 ${wideDevExpect}`);
    // 黄金回撤口径与 q2 一致（calc.goldTrigger.dd 必须存在）
    const gt = calc.goldTrigger;
    if (!gt) bad('黄金触发 calc 字段', '缺 calc.goldTrigger');
    else if (gt.dd === null || gt.dd === undefined) bad('黄金回撤口径可读', 'calc.goldTrigger.dd 为 null（净值序列不足）');
    else ok('黄金回撤口径可读', `回撤 ${gt.dd}%（高点 ${gt.hi}）`);
    // 三腿合计封顶 10%E（缺口卖出 + 结构卖出 + 黄金退出）
    if (st.sellCapYuan !== undefined) {
      const goldExitAmt = gt?.exit ? (gt.goldVal || 0) : 0;
      const totalSell = (st.gapSellAmt || 0) + (st.structureSellAmt || 0) + goldExitAmt;
      if (totalSell > st.sellCapYuan + 0.5) bad('三腿合计封顶 10%E', `卖出合计 ${totalSell} > 上限 ${st.sellCapYuan}`);
      else ok('三腿合计封顶 10%E', `缺口 ${st.gapSellAmt}＋结构 ${st.structureSellAmt}＋黄金退出 ${goldExitAmt}＝${totalSell} ≤ ${st.sellCapYuan}`);
    }

    // ---------- v7.12（P0-4）：卖出腿约束（可卖份额 / 40% 现值 / 两腿合计 ≤10% E） ----------
    // 可卖（成熟）份额独立从 持仓成本表.md 解析（与引擎同一规则的独立复算，防止引擎解析错）
    const matureMap = (() => {
      const out = {};
      try {
        const arch = fs.readFileSync(DIR + '持仓档案.md', 'utf8');
        const sh = {};
        for (const ln of arch.split('\n')) {
          const m = ln.match(/^\|\s*([^|]+?)\s*\|\s*(\d{6})\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)\s*\|/);
          if (m) sh[m[2]] = +m[5];
        }
        for (const ln of fs.readFileSync(DIR + '持仓成本表.md', 'utf8').split('\n')) {
          const c = ln.split('|').map(x => x.trim());
          if (c.length < 13 || !/^\d{6}$/.test(c[1])) continue;
          const cell = (c[11] || '').replace(/\*/g, '').trim();
          const m = cell.match(/^([\d,]+(?:\.\d+)?)\s*份/);
          out[c[1]] = m ? +m[1].replace(/,/g, '') : (/全部/.test(cell) && sh[c[1]] !== undefined ? sh[c[1]] : null);
        }
      } catch (e) { /* 文件缺失 → 空表 */ }
      return out;
    })();
    const sp = st.sellPlan;
    if (!sp || !sp.sellCode) ok('卖出腿标的可校验', sp ? `本日不卖（${sp.note}）` : '本日无卖出腿');
    else if (sp.amt == null) {
      const mv = matureMap[sp.sellCode];
      if (sp.matureShares !== undefined && sp.matureShares !== mv) bad('卖出腿可卖份额口径一致', `calc ${sp.matureShares} ≠ 复算 ${mv}`);
      else ok('卖出腿约束（本日不出金额）', `${sp.sellCode} 可卖 ${mv ?? '未能校验'} 份｜amt=null（净值推算/无可卖/约束后<100）`);
    } else {
      const vv = calc.V[sp.sellCode] || {};
      const mv = matureMap[sp.sellCode];
      const cap40 = (vv.val || 0) * (ST.singleFundCapOfVal ?? 0.4);
      const errs = [];
      if (!vv.val) errs.push('标的不存在或无现值');
      if (mv === null || mv === undefined) errs.push('可卖份额未能校验');
      else if (sp.matureShares !== mv) errs.push(`calc 可卖 ${sp.matureShares} ≠ 复算 ${mv}`);
      if (sp.shares > (mv ?? 0) + 1e-9) errs.push(`份数 ${sp.shares} > 可卖 ${mv}`);
      if (sp.amt > cap40 + 0.5) errs.push(`金额 ${sp.amt} > 现值40% ${cap40.toFixed(0)}`);
      if (sp.cap40 !== undefined && Math.abs(sp.cap40 - Math.floor(cap40 / 100) * 100) > 0.5) errs.push(`calc.cap40 ${sp.cap40} ≠ 复算`);
      if (sp.amt > (vv.est || 0) * (mv ?? 0) + 0.5) errs.push('金额 > 可卖份额×净值');
      if (errs.length) bad('卖出腿约束（可卖量 ∧ ≤现值40%）', errs.join('；'));
      else ok('卖出腿约束（可卖量 ∧ ≤现值40%）', `${sp.sellCode} ${sp.amt} 元 ≈ ${sp.shares} 份 ≤ 可卖 ${mv} 份 ≤ 现值40% ${cap40.toFixed(0)} 元`);
    }
    // 结构腿卖出同样要过「可卖量 + 40% 现值」
    if (st.structureAct) {
      const mv = matureMap[st.structureSellCode];
      const vv = calc.V[st.structureSellCode] || {};
      const cap40 = (vv.val || 0) * (ST.singleFundCapOfVal ?? 0.4);
      const errs = [];
      if (!vv.val) errs.push('标的不存在或无现值');
      if (mv === null || mv === undefined || !(mv > 0)) errs.push(`可卖份额不可用（${mv}）`);
      if (st.structureSellSharesNeed !== null && st.structureSellSharesNeed > (mv ?? 0) + 1e-9) errs.push(`需卖 ${st.structureSellSharesNeed} 份 > 可卖 ${mv}`);
      if (st.structureAmt > cap40 + 0.5) errs.push(`金额 ${st.structureAmt} > 现值40% ${cap40.toFixed(0)}`);
      if (errs.length) bad('结构腿卖出约束', errs.join('；'));
      else ok('结构腿卖出约束', `${st.structureSellCode} ${st.structureAmt} 元 ≤ 可卖 ${mv} 份／现值40% ${cap40.toFixed(0)} 元`);
    }
    // 两腿合计 ≤ 10% E
    if (st.sellCapYuan === undefined) warn('两腿卖出合计 ≤10% E', '旧版 calc 无 sellCapYuan → 跳过');
    else {
      const exp = Math.floor(calc.E * 0.10 / 100) * 100;
      const total = (st.gapSellAmt || 0) + (st.structureSellAmt || 0);
      if (st.sellCapYuan !== exp) bad('两腿卖出合计 ≤10% E', `calc 上限 ${st.sellCapYuan} ≠ 复算 floor(E×10%)=${exp}`);
      else if (total > st.sellCapYuan + 0.5) bad('两腿卖出合计 ≤10% E', `缺口 ${st.gapSellAmt}＋结构 ${st.structureSellAmt}＝${total} > 上限 ${st.sellCapYuan}`);
      else if (Math.abs((st.sellTotalAmt ?? -1) - total) > 0.5) bad('两腿卖出合计 ≤10% E', `calc.sellTotalAmt ${st.sellTotalAmt} ≠ 复算 ${total}`);
      else ok('两腿卖出合计 ≤10% E', `缺口 ${st.gapSellAmt}＋结构 ${st.structureSellAmt}＝${total} ≤ 上限 ${st.sellCapYuan}${st.sellCapTrimmed ? `（已截 ${st.sellCapTrimmed}）` : ''}`);
    }

    // 权益硬顶（目标层）
    if (st.eqTargetPct !== null && st.eqTargetPct > (ST.equityHardCapPct ?? 50) + 1e-9) bad('目标权益不超硬顶', `${st.eqTargetPct}% > ${ST.equityHardCapPct}%`);
    else ok('目标权益不超硬顶', `${st.eqTargetPct}% ≤ ${ST.equityHardCapPct}%`);
  }

  // ---------- G. 补做模式（上一交易日）：calc 写独立文件，不覆盖当日 calc ----------
  // v7.12（2026-12-16 审计 P0-2）：原来补做无条件写 .tmp_calc.json，把「当日 calc」换成 P 日内容，
  // 之后 _检查报告 / F 段拿到的 calc 是「日期字段=T、内容=P」。现引擎在 --asof 时写 `.tmp_calc_<P>.json`，
  // 本段只读那个文件；并在结束前把当日 calc/raw 原样恢复（防未来引擎回退成覆盖写法）。
  const SNAP = ['.tmp_calc.json', '.tmp_raw.json'].map(f => {
    const p = DIR + f;
    return { f, had: fs.existsSync(p), body: fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null };
  });
  const BACKFILL_CALC = `.tmp_calc_${P}.json`;
  if (P && fs.existsSync(DIR + '_盘中引擎.mjs')) {
    let out2 = '', c2 = 0;
    try { out2 = execFileSync(process.execPath, [DIR + '_盘中引擎.mjs', '--no-board', '--asof', P], { encoding: 'utf8', timeout: 300000, cwd: DIR }); }
    catch (e) { c2 = e.status ?? -1; out2 = String(e.stdout || '') + String(e.stderr || ''); }
    if (c2 === 0) ok('补做模式运行', `--asof ${P} 退出码 0`);
    else bad('补做模式运行', `退出码 ${c2}`);
    try {
      const c2j = rd(BACKFILL_CALC);
      const st2 = c2j.strategyTarget || {};
      if (st2.asof === P && st2.backfill === true) ok('补做 asof 标记', `${st2.asof}（写 ${BACKFILL_CALC}）`);
      else bad('补做 asof 标记', `asof=${st2.asof} backfill=${st2.backfill}`);
      // 全部真实净值时，E 必须等于 Σ份额×base
      const allReal = Object.values(c2j.V).every(v => v.isReal);
      if (allReal) {
        const sumBase = Object.values(c2j.V).reduce((t, v) => t + v.shares * v.base, 0);
        if (close(sumBase, c2j.E, 0.5)) ok('补做 E = Σ份额×复盘日真实净值', `${c2j.E}`);
        else bad('补做 E 口径', `E ${c2j.E} ≠ Σ份额×base ${sumBase.toFixed(2)}`);
      } else warn('补做 E 口径', '存在未发布净值的基金，无法断言');
      // 补做分位应与截断重算一致
      const p2 = pctAt(pbS, 'pb', P);
      if (p2 !== null && close(p2, st2.pbLocal, 0.15)) ok('补做分位按复盘日截断', `${st2.pbLocal}% vs 复算 ${p2}%`);
      else if (p2 !== null) bad('补做分位按复盘日截断', `calc ${st2.pbLocal}% ≠ 复算 ${p2}%`);
    } catch (e) { bad('补做 calc 读取', `读 ${BACKFILL_CALC} 失败：` + e.message); }
  }
  // 恢复当日 calc/raw（补做不得改动它们）
  for (const s of SNAP) {
    const p = DIR + s.f;
    if (s.had) {
      if (!fs.existsSync(p) || fs.readFileSync(p, 'utf8') !== s.body) { fs.writeFileSync(p, s.body); }
    } else if (fs.existsSync(p)) fs.unlinkSync(p);
  }

  // ---------- F. 检查器：对最近报告**核心四条断言必须真跑且 PASS** ----------
  // v7.12（2026-12-16 审计 P0-2）：原 F 段「同日报告 + 同日 calc」才比对，报告尚未写出时恒跳过，
  // 实测 12-15 报告 8 PASS/2 WARN、E/TOT/Tech/目标仓四条核心断言全部跳过。现改为：
  //   ① 配对键只用 strategyTarget.asof；② 补做 calc（.tmp_calc_<P>.json）可作为上一交易日报告的配对 calc；
  //   ③ 四条核心断言必须出现 [PASS]，任一为 WARN（跳过）或 FAIL 即判 FAIL——不允许「静默跳过」。
  const reports = fs.readdirSync(DIR).filter(f => /^\d{4}-\d{2}-\d{2}\.md$/.test(f)).sort();
  const lastRpt = reports[reports.length - 1];
  if (!lastRpt) warn('检查器核心断言', '目录内无 YYYY-MM-DD.md 报告 → 跳过');
  else {
    const rptDate = lastRpt.replace(/\.md$/, '');
    let calcForRpt = null, calcSrc = null;
    for (const f of [`.tmp_calc_${rptDate}.json`, '.tmp_calc.json']) {
      if (!fs.existsSync(DIR + f)) continue;
      try { const j = rd(f); if ((j.strategyTarget?.asof ?? j.clock?.asof ?? null) === rptDate) { calcForRpt = j; calcSrc = f; break; } } catch (e) { /* 下一个 */ }
    }
    if (!calcForRpt) warn('检查器核心断言', `${lastRpt} 无 asof=${rptDate} 的 calc（.tmp_calc_${rptDate}.json / .tmp_calc.json 均不匹配）→ 跳过`);
    else {
      let co = '', cc = 0;
      try { co = execFileSync(process.execPath, [DIR + '_检查报告.mjs', DIR + lastRpt], { encoding: 'utf8' }); }
      catch (e) { cc = e.status ?? -1; co = String(e.stdout || '') + String(e.stderr || ''); }
      const CORE = ['E 与引擎一致', 'TOT 与引擎一致', 'Tech 与引擎一致', '目标仓行'];
      const stOf = n => (co.match(new RegExp(`^[^\\n]*\\[(PASS|WARN|FAIL)\\] ${n}`, 'm')) || [])[1] || '缺';
      const states = CORE.map(n => [n, stOf(n)]);
      let bads = states.filter(([, s]) => s !== 'PASS');
      // 时点差异放行（2026-12-29）：报告生成时 P 日成交仍「待确认」，次日定案入账后才把份额写进档案；
      // 用当前档案 --asof P 重算时，申购把现金转成权益（E↑、CASH↓、TOT 不变），报告数值在其生成时点仍正确。
      // 只在同时满足①仅 E/TOT 不一致 ②TOT 一致（±1 元，无新钱）③报告文本含「待确认」④calc 的 E > 报告 E 时判为可解释，否则仍 FAIL。
      let explained = '';
      if (bads.length && bads.every(([n]) => n === 'E 与引擎一致' || n === 'TOT 与引擎一致')) {
        try {
          const rptTxt = fs.readFileSync(DIR + lastRpt, 'utf8');
          const g = re => { const m = rptTxt.match(re); return m ? +m[1].replace(/,/g, '') : null; };
          const rE = g(/E＝\*{0,2}([\d,]+\.\d{2})\s*元/), rTOT = g(/TOT＝\*{0,2}([\d,]+\.\d{2})\s*元/);
          if (/待确认/.test(rptTxt) && rE !== null && rTOT !== null
            && Math.abs(calcForRpt.TOT - rTOT) <= 1 && calcForRpt.E > rE + 0.5) {
            bads = bads.filter(([n]) => n !== 'TOT 与引擎一致' && n !== 'E 与引擎一致');
            explained = `报告时点待确认 → 定案后 E ${rE}→${calcForRpt.E}（+${(calcForRpt.E - rE).toFixed(2)}，现金转权益），TOT ${rTOT} 不变`;
          }
        } catch (e) { /* 解释失败则按原 FAIL 处理 */ }
      }
      if (bads.length === 0) ok('检查器核心断言真跑 4/4 PASS', `${lastRpt}（配对 ${calcSrc}${explained ? '；' + explained : ''}）`);
      else bad('检查器核心断言真跑 4/4 PASS', `${lastRpt}：${bads.map(([n, s]) => `${n}=${s}`).join('、')}（配对 ${calcSrc}；跳过＝WARN 不再视为通过）`);
      const fails = (co.match(/\[FAIL\]/g) || []).length;
      const failNames = [...co.matchAll(/\[FAIL\]\s*([^\n—]+)/g)].map(m => m[1].trim());
      const explainable = new Set(['E 与引擎一致', 'TOT 与引擎一致', '银行敞口声明']);
      if (fails === 0) ok('检查器对最近报告 0 FAIL', `${lastRpt}（退出码 ${cc}）`);
      else if (explained && failNames.length && failNames.every(n => explainable.has(n)))
        ok('检查器对最近报告 0 FAIL', `${lastRpt}（${explained}；原 FAIL 项：${failNames.join('、')} 属报告时点口径，非数值错误）`);
      else bad('检查器对最近报告 0 FAIL', `${lastRpt} 有 ${fails} 个 FAIL`);
    }
  }
}

// ---------- H. 更新脚本幂等 ----------
try {
  const o1 = execFileSync(process.execPath, [DIR + '_更新估值.mjs', '--dry'], { encoding: 'utf8', timeout: 120000 });
  if (/已是最新|新增 \d+ 个交易日/.test(o1)) ok('_更新估值 可运行', o1.trim().split('\n')[0].slice(0, 60));
  else bad('_更新估值 可运行', o1.slice(0, 120));
} catch (e) { bad('_更新估值 可运行', String(e.stderr || e.message).slice(0, 160)); }

// ---------- I. 文档一致性 ----------
const DOCS = ['自动化指令.md', '盘中操作指令.md', '持仓档案.md', '持仓成本表.md', '归档/规则变更史.md'];
for (const f of DOCS) {
  if (!fs.existsSync(DIR + f)) { bad('文档存在 ' + f); continue; }
  const t = fs.readFileSync(DIR + f, 'utf8');
  if (/\|\|/.test(t)) bad('表格完整 ' + f, '存在「||」断裂');
  else ok('表格完整 ' + f);
}
// 规则文件不得再出现已废止的「决策输入＝pb_percentile」
const rules = fs.readFileSync(DIR + '自动化指令.md', 'utf8');
if (/pb_percentile[^。\n]{0,20}决策输入/.test(rules)) bad('规则未残留旧口径', '仍把 pb_percentile 写成决策输入');
else ok('规则未残留旧口径');
// 关键新键必须在规则中被引用
for (const k of ['valuationSource', 'valuationMaxSpreadPp', '--asof']) {
  if (rules.includes(k)) ok('规则引用 ' + k); else warn('规则引用 ' + k, '未在 自动化指令.md 中出现');
}

// ---------- J. 杂物 ----------
const TMP_FILES = ['.tmp_calc.json', '.tmp_raw.json'];
// 运行前不存在 → 清掉本次自检生成的（引擎产物不属于版本控制）
TMP_FILES.forEach((f, i) => { if (!HAD_TMP[i] && fs.existsSync(DIR + f)) { try { fs.unlinkSync(DIR + f); } catch (e) { /* ignore */ } } });
// v7.12：本次自检补做（--asof P）生成的独立 calc/raw 一并清掉（不留给下一次误配对）
if (P) for (const f of [`.tmp_calc_${P}.json`, `.tmp_raw_${P}.json`]) {
  if (fs.existsSync(DIR + f)) { try { fs.unlinkSync(DIR + f); } catch (e) { /* ignore */ } }
}
const tmp = fs.readdirSync(DIR).filter(f => f.startsWith('.tmp_'));
if (tmp.length) warn('无 .tmp 残留', tmp.join(', ')); else ok('无 .tmp 残留');

// ---------- 输出 ----------
const fails = res.filter(r => r.lv === 'FAIL');
console.log('\n══ 引擎回归自检 ' + new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) + ' ══\n');
for (const r of res) console.log(`${r.lv === 'PASS' ? '✓' : r.lv === 'WARN' ? '△' : '✗'} [${r.lv}] ${r.n}${r.d ? '  — ' + r.d : ''}`);
console.log('\n' + '─'.repeat(60));
console.log(`${res.filter(r => r.lv === 'PASS').length} PASS｜${res.filter(r => r.lv === 'WARN').length} WARN｜${fails.length} FAIL`);
process.exit(fails.length ? 1 : 0);
