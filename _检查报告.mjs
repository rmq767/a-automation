#!/usr/bin/env node
// _检查报告.mjs —— 交付前机器自检（v5.5，2026-11-30 新增）
// 背景：`自动化指令.md` §3 的 26 条自检长期是「声明式」的（11-26 报告列了 11 个裸代码却勾选“无裸代码”），
// 审计要求把它变成「检查式」。本脚本只做可机械判定的事，不替代人工判断。
// 用法：node _检查报告.mjs <报告路径>          （缺省＝根目录下当天 YYYY-MM-DD.md）
// 退出码：0 无 FAIL｜1 有 FAIL｜2 参数/文件错误
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// v7.8：与引擎/回测/更新脚本统一支持 A_STOCK_DIR（云端 clone 目录），否则四者路径口径不一致
const DIR = process.env.A_STOCK_DIR
  ? (process.env.A_STOCK_DIR.endsWith('/') ? process.env.A_STOCK_DIR : process.env.A_STOCK_DIR + '/')
  : path.dirname(fileURLToPath(import.meta.url)) + path.sep;
const arg = process.argv[2];
const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
const file = arg ? path.resolve(arg) : DIR + today + '.md';

if (!fs.existsSync(file)) {
  console.error(`FATAL 找不到报告文件：${file}`);
  process.exit(2);
}
const raw = fs.readFileSync(file, 'utf8');
const lines = raw.split(/\r?\n/);
const flat = raw.replace(/,/g, '');          // 去千分位，便于数字比对

const res = [];
const ok = (name, detail = '') => res.push({ lv: 'PASS', name, detail });
const bad = (name, detail = '') => res.push({ lv: 'FAIL', name, detail });
const warn = (name, detail = '') => res.push({ lv: 'WARN', name, detail });

// ---------- 1. 首尾免责声明 ----------
const DISCLAIMER = '※ 本文为个人持仓复盘与逻辑梳理，不构成投资建议；基金/股票有风险，决策自行判断。';
const head = lines.slice(0, 6).join('\n');
const tail = lines.slice(-6).join('\n');
if (head.includes(DISCLAIMER) && tail.includes(DISCLAIMER)) ok('免责声明（首行＋末行）');
else bad('免责声明（首行＋末行）', `首行${head.includes(DISCLAIMER) ? '有' : '缺'}、末行${tail.includes(DISCLAIMER) ? '有' : '缺'}`);

// ---------- 2. 降级表必须含「当日净值到齐时刻」（20:45 复盘版为硬要求；盘中版只警告） ----------
const isIntraday = path.basename(file).startsWith('盘中-');
if (/净值[^\n]{0,8}到齐|到齐时刻/.test(raw)) ok('降级表「当日净值到齐时刻」');
else if (isIntraday) warn('降级表「当日净值到齐时刻」', '盘中卡不作硬要求（净值多为推算）');
else bad('降级表「当日净值到齐时刻」', '未找到该行——这是排期评估的唯一数据来源');

// ---------- 3. 裸 6 位代码（表格「代码」单列 与 名称（代码） 两种合法写法除外） ----------
// 2026-11-30 修洞：ETF/指数参照码（510300/512480/…）允许裸写——规则 §0.5 只要求「基金」写 名称（代码）。
// 白名单来源＝_参数.json observe.mkSec + 报告常用的 ETF/指数代码，避免把参照物误判为基金裸代码。
const REF_CODES = new Set();
try {
  const cfg = JSON.parse(fs.readFileSync(DIR + '_参数.json', 'utf8'));
  for (const x of cfg.observe?.mkSec || []) REF_CODES.add(String(x.em).split('.')[1]);
} catch (e) { /* 参数缺失时退回静态清单 */ }
for (const c of ['159516', '561980', '588750', '588200', '515880', '588380', '159995', '512000', '510500', '159919',
  '588000', '159915', '512710', '000016', '000905', '000852', '399001', '399005', '399006', '899050']) REF_CODES.add(c);
const bare = [];
lines.forEach((ln, i) => {
  let s = ln.replace(/https?:\/\/\S+/g, 'URL');            // 链接里可能含 6 位片段（如 202611），不算裸代码
  s = s.replace(/[（(]\s*\d{6}\s*[）)]/g, '（CODE）');   // 名称（代码）
  s = s.replace(/\|\s*\d{6}\s*(?=\|)/g, '|CODE|');      // 表格单列代码
  s = s.replace(/`\d{6}`/g, '`CODE`');                  // 反引号包裹（仅规则文件允许，报告仍会被下列正则捕获）
  const m = (s.match(/(?<![\d.])\d{6}(?![\d.])/g) || []).filter(c => !REF_CODES.has(c));
  if (m.length) bare.push(`L${i + 1}: ${m.join(',')}`);
});
if (bare.length === 0) ok('无裸 6 位代码');
else bad('无裸 6 位代码', `${bare.length} 处｜${bare.slice(0, 8).join('；')}`);

// ---------- 4. 旧数字黑名单（任一出现即说明复述滞后） ----------
const STALE = ['83,395.46', '170,000', '11,972.64', '15,962.97', '137,322.34', '26.03%'];
const hitStale = STALE.filter(x => raw.includes(x) || flat.includes(x.replace(/,/g, '')));
if (hitStale.length === 0) ok('无旧数字黑名单');
else bad('无旧数字黑名单', `命中：${hitStale.join('、')}（这些是历史快照值，出现即复述滞后）`);

// ---------- 5. 模糊措辞 ----------
// 2026-11-30 修洞：自检清单（- [x] 行）会引用禁用词本身（如「无『待定/适当/逢高』」）→ 扫正文时排除清单行与引用行。
const VAGUE = ['适当减仓', '逢高减', '逢高加', '待定', '酌情', '看情况', '适量'];
const scanLines = lines.filter(l => !/^\s*-\s*\[[ xX]\]/.test(l) && !/无[「『]/.test(l));
const hitVague = VAGUE.filter(x => scanLines.some(l => l.includes(x)));
if (hitVague.length === 0) ok('无模糊措辞');
else bad('无模糊措辞', `命中：${hitVague.join('、')}`);

// ---------- 6. 操作面板 6 行（v6.0 新标签优先，兼容旧标签） ----------
const PANEL_NEW = ['【目标仓】', '【今日动作】', '【买什么】', '【卖什么】', '【成交方式】', '【下次复核】'];
const PANEL_OLD = ['【级别】', '【今日动作】', '【买什么】', '【卖什么】', '【成交方式】', '【明日核对】'];
const missNew = PANEL_NEW.filter(x => !raw.includes(x));
const missOld = PANEL_OLD.filter(x => !raw.includes(x));
if (missNew.length === 0) ok('操作面板 6 行齐全（v6.0 标签）');
else if (missOld.length === 0) ok('操作面板 6 行齐全（v5 旧标签）');
else warn('操作面板 6 行齐全', `v6 缺：${missNew.join('')}｜v5 缺：${missOld.join('')}`);

// ---------- 6b. 已废止判据不得出现（v6.0 数据重构；只警告不阻断） ----------
// 2026-11-30 审核补全：Q1~Q5／B1／B2／S1／S2／量能门 全部废止，报告里只允许出现在「历史对照」并注明
const RETIRED = ['只减不加', 'S1±', 'S1（', 'S2（', 'Q1（', 'Q2（', 'Q3（', 'Q4 成立', 'Q5（', 'B1', 'B2', '成交额门', '量能门', '左侧阶梯', '定投档', '再平衡卖'];
const hitRetired = RETIRED.filter(x => raw.includes(x));
if (hitRetired.length === 0) ok('未出现已废止判据');
else warn('未出现已废止判据', `命中：${hitRetired.join('、')}（v6.0 已废止，若为「历史对照」请注明）`);

// ---------- 7. 与引擎 calc 的 E/TOT/Tech 一致性 ----------
// v7.12（2026-12-16 审计 P0-2）：配对键**只用 strategyTarget.asof**（复盘日），不再用 clock.todayKlineDate。
// 原因：clock.todayKlineDate 是「运行日 T 的日K末根」，补做 P 日时它仍等于 T，拿它配对会把 P 日内容当成 T 日；
// asof 才是这条 calc 描述的交易日。补做 calc 现在写独立文件 `.tmp_calc_<P>.json`，本检查优先读它。
const calcPath = DIR + '.tmp_calc.json';
const rptDate = (path.basename(file).match(/\d{4}-\d{2}-\d{2}/) || [])[0] || null;
const calcAsOfOf = c => c?.strategyTarget?.asof ?? c?.clock?.asof ?? null;
let calc = null, calcDate = null, calcFile = null;
{
  const cands = [rptDate ? DIR + `.tmp_calc_${rptDate}.json` : null, calcPath].filter(Boolean);
  for (const p of cands) {
    if (!fs.existsSync(p)) continue;
    try {
      const j = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (calcAsOfOf(j) === rptDate) { calc = j; calcDate = rptDate; calcFile = path.basename(p); break; }
      if (!calc) { calc = j; calcDate = calcAsOfOf(j); calcFile = path.basename(p); }
    } catch (e) { /* 解析失败 → 试下一个候选 */ }
  }
}
const sameDayCalc = !!(calc && rptDate && calcDate === rptDate);
if (!calc) warn('calc 配对', '无 .tmp_calc*.json（已删除或未跑引擎）→ 数值断言跳过');
else if (!sameDayCalc) warn('calc 配对', `calc 的 asof=${calcDate ?? '未知'}、报告属 ${rptDate ?? '未知'} 日 → 不同日不比对（${calcFile}）`);
if (calc && sameDayCalc) {
  // 2026-11-30 修洞：原比对 Math.round(v)（80474.58→80475）而报告写的是带两位小数的 80,474.58 → 恒误报；
  // 现同时接受「整数四舍五入值」与「两位小数值」两种写法（去千分位后比对）。
  const has = v => v != null && (flat.includes(String(Math.round(v))) || flat.includes(Number(v).toFixed(2)) || raw.includes(String(v)));
  // v7.12：E／TOT／Tech 拆成三条独立断言，便于自检逐个确认「真正执行」而不是整块跳过
  for (const [k, v] of [['E', calc.E], ['TOT', calc.TOT], ['Tech', calc.Tech], ['LowVol', calc.LowVol]]) {
    if (has(v)) ok(`${k} 与引擎一致`, `${k} ${v}（${calcFile}，asof ${calcDate}）`);
    else bad(`${k} 与引擎一致`, `报告未出现 ${k}=${v}（引擎 ${calcFile}，可能用了旧数或手算）`);
  }
  // v7.12（P0-1）：引擎判「净值含推算」时，报告不得把「5/5 取到」当结论，必须明写「净值含推算」
  if (calc.navEstimated) {
    if (/净值含推算|含推算/.test(raw)) ok('净值推算已披露', `真实 ${calc.navRealCount}/${Object.keys(calc.V).length}，推算：${(calc.navEstimatedCodes || []).join('、')}`);
    else bad('净值推算已披露', `calc.navEstimated=true（真实 ${calc.navRealCount}/${Object.keys(calc.V).length}），报告未写「净值含推算」`);
  }
}

// ---------- 8. 操作卡赎回行的金额单元格不得为负 ----------
const negRows = lines.filter(l => /^\s*\|/.test(l) && /赎回|卖出/.test(l) && /\|\s*[−—-]\s*[\d,]{3,}\s*\|/.test(l));
if (negRows.length) bad('减仓金额非负', `操作卡赎回行的金额单元格为负：${negRows[0].slice(0, 70)}…（负数不得作为动作，应写「占比已达标、无须减仓」）`);
else ok('减仓金额非负');

// ---------- 9. 目标仓与引擎一致（v6.0 唯一决策段） ----------
if (!calc) warn('目标仓行', '无 .tmp_calc*.json → 跳过');
else if (!sameDayCalc) warn('目标仓行', `calc 的 asof=${calcDate ?? '未知'}、报告属 ${rptDate ?? '未知'} 日 → 不同日不比对`);
else {
  try {
    const st = calc.strategyTarget;
    if (!st) warn('目标仓行', '引擎未输出 strategyTarget（旧版引擎）');
    else if (st.eqTargetPct === null) ok('目标仓行', '估值缺失，引擎已降级（报告须写「本日不产生动作」）');
    else {
      const need = [String(st.eqTargetPct), Number(st.eqTargetPct).toFixed(1)];
      if (need.some(v => flat.includes(v))) ok('目标仓行', `E* ${st.eqTargetPct}%｜实际 ${st.curEqPct}%｜差 ${st.gapPp}pp`);
      else bad('目标仓行', `报告未出现目标权益 ${st.eqTargetPct}%（引擎 strategyTarget）`);
    }
    if (st && st.pbApi != null && st.pbLocal != null) {
      // v7.7：估值必须并列两口径（决策口径＋蛋卷 API），跨源差超阈值须写「跨源分歧」
      const both = flat.includes(String(st.pbApi)) && flat.includes(String(st.pbLocal));
      if (!both) bad('估值两口径并列', `报告须同时出现 蛋卷 ${st.pbApi}% 与 本地 ${st.pbLocal}%（v7.7，不得只写一个）`);
      else if (st.valuationConflict && !/跨源|分歧/.test(raw)) bad('估值跨源分歧披露', `跨源差 ${st.pbSpreadPp}pp 超阈值，报告未写「跨源分歧」`);
      else ok('估值两口径并列', `决策 ${st.pbPct}%（${st.valuationSource}）｜蛋卷 ${st.pbApi}%／本地 ${st.pbLocal}%｜差 ${st.pbSpreadPp}pp${st.valuationConflict ? '｜⚠️跨源分歧' : ''}`);
    }
    if (st && st.pbPeDivergence != null) {
      // §4 第 2 章要求写「PB 分位＋PE 分位＋背离」；引擎已给同口径数值 → 报告须引用，否则手算易错
      const dg = String(Math.abs(st.pbPeDivergence));
      if (!flat.includes(dg)) warn('PB-PE 背离披露', `引擎背离度 ${st.pbPeDivergence}pp（PE ${st.pePct}%／PB ${st.pbPct}%），报告未出现该数值`);
      else ok('PB-PE 背离披露', `背离 ${st.pbPeDivergence}pp｜隐含 ROE ${st.roeNow}%（分位 ${st.roePct}%）`);
    }
    if (st && st.isRecheckDay === false) {
      const panel = lines.find(l => l.includes('【今日动作】')) || '';
      const saysNoAct = /无动作|不动作/.test(panel);
      const hasAction = !saysNoAct && /买入|卖出|申购|赎回|换仓/.test(panel);
      if (hasAction) bad('非复核日不得给动作', `引擎 isRecheckDay=false（第 ${st.tradingDaysSinceCheck} 个交易日，还需 ${st.nextCheckInDays} 日到复核日），但面板写了动作：${panel.slice(0, 60)}…`);
      else ok('非复核日只记录', `第 ${st.tradingDaysSinceCheck} 个交易日，还需 ${st.nextCheckInDays} 个交易日到复核日`);
    } else if (st && st.isRecheckDay === true) ok('复核日', `锚 ${st.recheckAnchor}，已过 ${st.tradingDaysSinceCheck} 个交易日`);
    else warn('复核日门', '引擎未输出 isRecheckDay（旧引擎或日K不足）');
  } catch (e) { warn('目标仓行', '.tmp_calc.json 解析失败：' + e.message); }
}

// ---------- 10. 板块 f62 缺数必须显式声明（v7.14，2026-12-21） ----------
// 缺陷背景：f62 自 12-04 起长期缺数，报告第 4 章只写一句「未获取到（最近确认收盘 12-15，已 11 天）」——
// 「11」是把 calc.f62.closeDays（累计收盘档 11 条）当成了缺失天数，真实连续缺失只有 3 个交易日；
// 且没有任何机器断言兜底，模型可以写也可以不写。现按 calc.f62.missingTradingDays 判定：
//   缺数未声明（本章暂停／最后成功日／连续天数）→ FAIL；连续缺失达阈值但降级表未升级告警 → FAIL。
// 生效日期门：历史报告是当日记录（不追改），早于 v7.14 的报告只 WARN 不追溯。
const F62_ENFORCE_FROM = '2026-12-21';

// ---------- 10b. 三腿结构与黄金触发必须显式声明（v7.15，2026-12-25） ----------
// 缺陷背景：v7.15 起结构由两腿（宽基/科技）扩为三腿（宽基/科技/低波），黄金为条件触发的非权益对冲位。
// 报告若仍只写「宽基/科技」而不写低波与黄金，等于新规则未落地；且黄金触发/退出状态必须与引擎 calc 一致。
// 生效日期门：历史报告是当日记录（不追改），早于 v7.15 的报告只 WARN 不追溯。
const V715_ENFORCE_FROM = '2026-12-25';
{
  if (!calc) warn('三腿结构声明', '无 .tmp_calc*.json → 跳过');
  else if (!sameDayCalc) warn('三腿结构声明', `calc 的 asof=${calcDate ?? '未知'}、报告属 ${rptDate ?? '未知'} 日 → 不同日不比对`);
  else if (rptDate && rptDate < V715_ENFORCE_FROM) warn('三腿结构声明', `本断言自 v7.15（${V715_ENFORCE_FROM}）起生效，${rptDate} 报告不追溯（当日记录不改写）`);
  else {
    const st = calc.strategyTarget;
    // 三腿结构：报告必须出现「低波」字样（v7.15 新增腿）
    if (st && st.lowVolTargetYuan != null) {
      if (/低波|027138/.test(raw)) ok('三腿结构声明', `低波目标 ${(st.lowVolTargetYuan / 1e4).toFixed(1)} 万（15%E）｜现 ${(st.lowVolCurYuan / 1e4).toFixed(1)} 万`);
      else bad('三腿结构声明', `calc 已输出低波腿（目标 ${st.lowVolTargetYuan} 元），报告未出现「低波」或 027138 → 新规则未落地`);
    } else warn('三腿结构声明', 'calc 缺 strategyTarget.lowVolTargetYuan（引擎版本早于 v7.15）→ 跳过');
    // 黄金触发：报告必须出现「黄金」或 000217（无论启用/退出/不启用）
    const gt = calc.goldTrigger;
    if (gt) {
      if (/黄金|000217/.test(raw)) ok('黄金触发声明', `回撤 ${gt.dd ?? '—'}%｜${gt.enabled ? '启用' : (gt.exit ? '退出' : '不启用')}（${gt.reason}）`);
      else bad('黄金触发声明', `calc 已输出黄金触发状态（${gt.reason}），报告未出现「黄金」或 000217 → 新规则未落地`);
    }
    // v7.18：银行敞口——报告必须出现「银行敞口」行，且数字与 calc 一致
    const be = calc.bankExposure;
    if (be) {
      const beLine = lines.find(l => l.includes('[银行敞口]')) || '';
      if (!beLine) bad('银行敞口声明', 'calc 已输出银行敞口（' + be.bankPp + '%），报告未出现 [银行敞口] 行 → v7.18 规则未落地');
      else {
        const expectPp = be.bankPp.toFixed(1);
        if (beLine.includes(expectPp)) ok('银行敞口声明', `占 E ${expectPp}%（calc 一致）`);
        else bad('银行敞口声明', `报告数字与 calc 不一致：报告 ${beLine.match(/占 E \*\*([\d.]+)%\*\*/)?.[1] ?? '—'}% vs calc ${expectPp}%`);
      }
    } else warn('银行敞口声明', 'calc 缺 bankExposure（引擎版本早于 v7.18）→ 跳过');
  }
}
{
  const f62c = calc?.f62;
  if (!calc) warn('板块 f62 缺数声明', '无 .tmp_calc*.json → 跳过');
  else if (!f62c || f62c.missingTradingDays === undefined) warn('板块 f62 缺数声明', 'calc 缺 f62.missingTradingDays（引擎版本早于 v7.14）→ 跳过');
  else if (rptDate && rptDate < F62_ENFORCE_FROM) warn('板块 f62 缺数声明', `本断言自 v7.14（${F62_ENFORCE_FROM}）起生效，${rptDate} 报告不追溯（当日记录不改写）`);
  else {
    const miss = f62c.missingTradingDays;
    const thr = f62c.alertThreshold ?? 5;
    const pauseLine = lines.find(l => l.includes('本章暂停') && /板块|f62/.test(l)) || '';
    if (miss === 0) {
      if (pauseLine) warn('板块 f62 缺数声明', `台账显示 f62 已落库（${f62c.lastClose}），报告却写「本章暂停」→ 矛盾，请核对`);
      else ok('板块 f62 缺数声明', '本日 f62 已落库，无须声明');
    } else {
      const need = [];
      if (!pauseLine) need.push('第 4 章原句「板块资金流数据未获取，本章暂停」');
      if (f62c.lastClose ? !raw.includes(f62c.lastClose) : !/无记录|无历史收盘档/.test(raw)) need.push(`最后成功日 ${f62c.lastClose ?? '（台账无记录）'}`);
      if (!new RegExp(`(^|[^\\d])${miss}\\s*个?\\s*交易日`).test(raw)) need.push(`连续缺失 ${miss} 个交易日`);
      if (need.length) bad('板块 f62 缺数声明', `缺数 ${miss} 个交易日（最后成功 ${f62c.lastClose ?? '无记录'}），报告缺：${need.join('、')}（不得留空、不得用其他口径替代）`);
      else ok('板块 f62 缺数声明', `最后成功 ${f62c.lastClose ?? '无记录'}｜连续缺失 ${miss} 个交易日（本章已暂停声明）`);
      if (miss >= thr) {
        const escalated = lines.some(l => /板块\s*f62|板块资金流/.test(l) && /🚨|告警/.test(l));
        if (escalated) ok('板块 f62 缺数升级告警', `连续缺失 ${miss} ≥ 阈值 ${thr} 个交易日，降级表已升级为显式告警`);
        else bad('板块 f62 缺数升级告警', `连续缺失 ${miss} ≥ 阈值 ${thr} 个交易日，降级表未见「🚨／告警」→ 须升级为显式告警并把核查 push2 可达性列为数据补取第一动作`);
      } else ok('板块 f62 缺数升级告警', `连续缺失 ${miss} < 阈值 ${thr}，未到升级线`);
    }
  }
}

// ---------- 输出 ----------
const fails = res.filter(r => r.lv === 'FAIL');
console.log(`\n检查对象：${file}\n` + '─'.repeat(64));
for (const r of res) console.log(`${r.lv === 'PASS' ? '✓' : r.lv === 'WARN' ? '△' : '✗'} [${r.lv}] ${r.name}${r.detail ? '  — ' + r.detail : ''}`);
console.log('─'.repeat(64));
console.log(`${res.filter(r => r.lv === 'PASS').length} PASS｜${res.filter(r => r.lv === 'WARN').length} WARN｜${fails.length} FAIL`);
process.exit(fails.length ? 1 : 0);
