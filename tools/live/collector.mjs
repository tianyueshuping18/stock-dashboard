// 常驻采集进程：每 15 秒抓行情，算纪律线，写 live.json（原子替换）
import { readFileSync, writeFileSync, renameSync, appendFileSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
// 2026-12-03 全链路审计：字段解析统一收到 quote-fields.mjs（生产与 verify-quotes.mjs 共用），
// 这里只负责抓网络 + 组装。字段位说明见该文件的注释。
import { TENCENT_QUOTE_URL, parseTencentQuotes, yahooChartUrl, yahooFields, amplitudeOf } from './quote-fields.mjs';
import { attachForecast } from './forecast.mjs';

const DIR = dirname(fileURLToPath(import.meta.url));
// 2026-12-03 修「隐藏启动的 collector 一写 stdout 就 EPIPE 退出」：
// start-all.ps1 用 wscript+WMI 无窗口拉起，stdout 没有读端，console.log 一写就崩，
// 于是 watchdog 每隔两分钟重拉一次、又立刻死 —— live.json 就停在那里不动。
// 和 notify-loop.ps1 一样，日志一律写文件，绝不碰 stdout。
const LOG = join(DIR, 'logs', 'collector.log');
function logLine(line) {
  try {
    if (statSync(LOG).size > 500000) writeFileSync(LOG, '');
  } catch { /* 文件不存在就算了 */ }
  try { appendFileSync(LOG, `[${new Date().toISOString()}] ${line}\n`); } catch { }
}
const PF_PATH = join(DIR, 'portfolio.json');
// 持仓热更新：文件一改就重读，不用重启（moomoo 同步 / imports 导入后自动生效）
let PF = JSON.parse(readFileSync(PF_PATH, 'utf8'));
let pfMtime = statSync(PF_PATH).mtimeMs;
function reloadPF() {
  try {
    const m = statSync(PF_PATH).mtimeMs;
    if (m !== pfMtime) {
      PF = JSON.parse(readFileSync(PF_PATH, 'utf8'));
      pfMtime = m;
      appendFileSync(join(DIR, 'events.log'), `${new Date().toISOString()} portfolio.json 已重新加载\n`);
      return true;
    }
  } catch (e) { /* 读到半截 JSON 就等下一轮 */ }
  return false;
}
const INTERVAL = 15000;
const FETCH_MS = 12000;       // 单次行情请求上限
const TICK_MAX_MS = 60000;   // 一轮采集总上限，超了就自杀让 watchdog 重起

const pad = (n) => String(n).padStart(2, '0');
function sgtNow() {
  // 进程时区即本机时区（Asia/Singapore，UTC+8）
  const d = new Date();
  return {
    iso: d.toISOString(),
    hhmm: `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`,
    dow: d.getDay(), // 0=Sun 6=Sat
    mins: d.getHours() * 60 + d.getMinutes()
  };
}

// A股 09:30-11:30 / 13:00-15:00；新加坡 09:00-12:00 / 13:00-17:00
function marketState(t) {
  const weekday = t.dow >= 1 && t.dow <= 5;
  const aOpen = weekday && ((t.mins >= 570 && t.mins < 690) || (t.mins >= 780 && t.mins < 900));
  const sgOpen = weekday && ((t.mins >= 540 && t.mins < 720) || (t.mins >= 780 && t.mins < 1020));
  return { weekday, a: aOpen, sg: sgOpen, any: aOpen || sgOpen };
}

async function fetchA(items) {
  if (!items.length) return {};
  const codes = items.map((x) => x.code).join(',');
  const url = TENCENT_QUOTE_URL + codes;
  // 必须带超时：2026-12-02 09:01 实测卡死过一次，fetch 不超时会永久挂住整个 tick，
  // live.json 就再也不更新，而进程还活着、CPU 也不动 —— 看起来"在跑"，其实死了。
  const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_MS) });
  const buf = Buffer.from(await res.arrayBuffer());
  let text;
  try { text = new TextDecoder('gbk').decode(buf); } catch { text = buf.toString('utf8'); }
  // 腾讯字段：f[3]=现价 f[4]=昨收 f[5]=今开 f[33]=最高 f[34]=最低 f[36]=量(手)
  // f[37]=额(万元) f[38]=换手率% f[43]=振幅% —— 2026-12-03 与新浪逐字段实测一致。
  return parseTencentQuotes(text);
}

async function fetchSG(items) {
  const out = {};
  await Promise.all(items.map(async (it) => {
    try {
      const u = yahooChartUrl(it.code);
      const r = await fetch(u, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(FETCH_MS) });
      const j = await r.json();
      const meta = j?.chart?.result?.[0]?.meta;
      if (!meta) return;
      // 昨收：不用 chartPreviousClose/previousClose（实测对新交所/恒指会滞后一天），
      // 改用 fulldayPrice-fulldayChange，缺失才用同一快照的涨跌幅反推；都没有就留空。
      const q = yahooFields(meta);
      out[it.code] = {
        ...q,
        chgPct: q.price != null && q.prev > 0 ? ((q.price - q.prev) / q.prev) * 100 : null
      };
    } catch (e) { /* 单只失败不影响整体 */ }
  }));
  return out;
}

// ─── 大盘指数 ───────────────────────────────────────────────
const INDEX_A = [
  { code: 'sh000001', name: '上证指数' },
  { code: 'sz399001', name: '深证成指' },
  { code: 'sz399006', name: '创业板指' }
];
const INDEX_OS = [
  { code: '^STI', name: '海峡时报' },
  { code: '^TNX', name: '美债10Y' }
];
// 2026-12-03 换源：雅虎 ^HSI 的报价时间实测比交易所旧约 15 分钟（新浪/腾讯同秒同价），
// 改用腾讯 r_hkHSI 实时源；失败时回退雅虎，保证大盘行不整块消失。
const INDEX_HK = [{ code: 'r_hkHSI', name: '恒生指数' }];

async function fetchIndexes() {
  const [qa, qo, qh] = await Promise.all([
    fetchA(INDEX_A).catch(() => ({})),
    fetchSG(INDEX_OS).catch(() => ({})),
    fetchA(INDEX_HK).catch(() => ({}))
  ]);
  let hk = qh['^HSI'];
  if (!hk) {
    try { hk = (await fetchSG([{ code: '^HSI' }]))['^HSI']; }
    catch { /* 腾讯和雅虎都失败就只能缺这一行 */ }
  }
  const rows = [
    ...INDEX_A.map((x) => ({ code: x.code, name: x.name, ...(qa[x.code] || {}) })),
    ...INDEX_OS.map((x) => ({ code: x.code, name: x.name, ...(qo[x.code] || {}) })),
    // 恒指只取价/昨收/涨跌幅/日高低/振幅：腾讯港股指数的量额字段口径与 A股不同，不往 live.json 里塞。
    { code: '^HSI', name: '恒生指数', ...(hk || {}), ...(hk ? { vol: null, amount: null, turnover: null } : {}) }
  ];
  return rows.filter((x) => isFinite(x.price));
}
function buildRows(quotes, items, cur) {
  return items.map((it) => {
    const q = quotes[it.code];
    const price = q?.price ?? null;
    const value = price != null ? price * it.shares : null;
    const pnl = price != null && it.cost != null ? (price - it.cost) * it.shares : null;
    const pnlPct = price != null && it.cost != null ? ((price - it.cost) / it.cost) * 100 : null;
    const high = q?.high ?? null;
    const low = q?.low ?? null;
    const prev = q?.prev ?? null;
    // 振幅口径统一为 (最高-最低)/昨收，见 quote-fields.mjs amplitudeOf()。
    const amplitude = amplitudeOf(high, low, prev);
    return {
      code: it.code, name: it.name, cur, shares: it.shares, cost: it.cost,
      price, chgPct: q?.chgPct ?? null, value, pnl, pnlPct,
      open: q?.open ?? null, high, low, prev,
      amplitude,
      vol: q?.vol ?? null, amount: q?.amount ?? null, turnover: q?.turnover ?? null
    };
  });
}

function evalRules(rows, t) {
  const byCode = Object.fromEntries(rows.map((r) => [r.code, r]));
  const signals = [];
  for (const rule of PF.rules) {
    const r = byCode[rule.code];
    // 2026-12-03（YG）：清仓了就不再有纪律线。股数为 0 的记录（清仓没删干净的那种）
    // 仍然会出现在 a/sg 里，但绝不能再算触发 —— 这就是中国建筑一直推的本地那半边原因。
    if (!r || r.price == null || !(Number(r.shares) > 0)) continue;
    const distPct = rule.price > 0 ? ((r.price - rule.price) / rule.price) * 100 : null;

    if (rule.dir === 'event') {
      // 事件类：距离日期 3 天内提醒
      const today = new Date();
      const d0 = new Date(`${rule.date}T00:00:00+08:00`);
      const days = Math.round((d0 - new Date(today.toDateString())) / 86400000);
      if (days <= 3 && days >= 0) {
        signals.push({ code: rule.code, name: r.name, level: 'event', price: rule.price,
          trigger: false, distPct: null, days, action: rule.action,
          text: `${days} 天后事件：${rule.action}` });
      }
      continue;
    }

    const triggered = rule.dir === 'above' ? r.price >= rule.price : r.price <= rule.price;
    const near = !triggered && distPct != null && Math.abs(distPct) <= 1.5;
    signals.push({
      code: rule.code, name: r.name, ruleDir: rule.dir, rulePrice: rule.price,
      price: r.price, distPct, trigger: triggered,
      level: triggered ? 'trigger' : (near ? 'near' : 'watch'),
      action: rule.action,
      text: triggered
        ? `已触发 ${rule.dir === 'above' ? '≥' : '≤'} ${rule.price}：${rule.action}`
        : `${rule.dir === 'above' ? '高于' : '低于'}触发价 ${rule.price} 还差 ${Math.abs(distPct).toFixed(2)}%`
    });
  }
  const order = { trigger: 0, near: 1, event: 2, watch: 3 };
  return signals.sort((a, b) => order[a.level] - order[b.level]);
}

// ─── 重新关注（watchlist）────────────────────────────────────
// 2026-12-03（YG）：「清仓的股票不该再发信息；除非我说要不再买，那就看什么时候低价」。
// 清仓股只在 watchlist 里留一条；armed:false = 只看不推；
// armed:true + buyBelow 有效 = 现价 ≤ buyBelow 时才产生一条 'buy' 信号。
function evalWatch(watchRows) {
  const out = [];
  for (const w of Array.isArray(PF.watchlist) ? PF.watchlist : []) {
    if (!w || !w.code) continue;
    const r = watchRows.find((x) => x.code === w.code);
    if (!r || r.price == null) continue;
    const buyBelow = Number(w.buyBelow);
    const armed = w.armed === true && Number.isFinite(buyBelow) && buyBelow > 0;
    if (!armed) continue;
    if (r.price <= buyBelow) {
      out.push({
        code: w.code, name: w.name || r.name, level: 'buy',
        price: r.price, rulePrice: buyBelow, buyBelow, trigger: true,
        distPct: ((r.price - buyBelow) / buyBelow) * 100,
        action: w.note || '',
        text: `到价可买：现价 ${r.price} ≤ 你设的买入价 ${buyBelow}（重新关注，不是持仓信号）`
      });
    }
  }
  return out;
}

let prevTriggered = new Set();

async function tick() {
  reloadPF();
  const t = sgtNow();
  const mk = marketState(t);
  // 2026-12-03（YG）：股数 0 = 已清仓，不是持仓。清仓后即便记录还留在 a/sg 里，
  // 也不该出现在 live.json 的持仓表、简报或任何信号里 —— 从源头上就不让它进来。
  const heldA = PF.a.filter((x) => Number(x.shares) > 0);
  const heldSg = PF.sg.filter((x) => Number(x.shares) > 0);
  // watchlist 的标的不在持仓里，行情要单独抓一份，否则永远算不出「到价」
  const watchItems = (Array.isArray(PF.watchlist) ? PF.watchlist : [])
    .filter((w) => w && w.code)
    .map((w) => ({ code: w.code, name: w.name || w.code, shares: 0, cost: null }));
  const watchA = watchItems.filter((w) => !/\.SI$/i.test(w.code));
  const watchS = watchItems.filter((w) => /\.SI$/i.test(w.code));
  let aQuotes = {}, sgQuotes = {}, waQuotes = {}, wsQuotes = {}, err = null;
  try {
    [aQuotes, sgQuotes, waQuotes, wsQuotes] = await Promise.all([
      fetchA(heldA), fetchSG(heldSg), fetchA(watchA), fetchSG(watchS)
    ]);
  } catch (e) { err = String(e?.message || e); }

  let indexes = [];
  try { indexes = await fetchIndexes(); } catch (e) { /* 大盘失败不影响个股 */ }

  let aRows = buildRows(aQuotes, heldA, 'CNY');
  let sgRows = buildRows(sgQuotes, heldSg, 'SGD');

  // 2026-12-12：盘中预测。只在对应市场开市时算，休市不出预测（避免拿静止价伪造预测）。
  try {
    const mtc = (closeHHMM) => {
      const h = Number(String(closeHHMM).slice(0, 2)), m = Number(String(closeHHMM).slice(2));
      const nowH = Number(t.hhmm.slice(0, 2)), nowM = Number(t.hhmm.slice(3, 5));
      return (h * 60 + m) - (nowH * 60 + nowM);
    };
    if (mk.a) aRows = await Promise.all(aRows.map((r) => attachForecast(r, 'CN', mtc('1500'))));
    if (mk.sg) sgRows = await Promise.all(sgRows.map((r) => attachForecast(r, 'SG', mtc('1700'))));
  } catch (e) { logLine('forecast 失败: ' + (e?.message || e)); }
  const watchRows = [
    ...buildRows(waQuotes, watchA, 'CNY'),
    ...buildRows(wsQuotes, watchS, 'SGD')
  ].map((r) => {
    const w = (PF.watchlist || []).find((x) => x && x.code === r.code) || {};
    return { ...r, name: w.name || r.name, armed: w.armed === true, buyBelow: w.buyBelow ?? null };
  });
  const signals = evalRules([...aRows, ...sgRows], t);
  const buySignals = evalWatch(watchRows);
  const allSignals = [...signals, ...buySignals];

  // 新触发的信号写事件日志
  for (const s of signals) {
    const key = `${s.code}:${s.rulePrice}`;
    if (s.level === 'trigger' && !prevTriggered.has(key)) {
      appendFileSync(join(DIR, 'events.log'),
        `${new Date().toISOString()}  TRIGGER  ${s.name}(${s.code}) ${s.price}  ${s.text}\n`);
      prevTriggered.add(key);
    }
    if (s.level !== 'trigger') prevTriggered.delete(key);
  }

  const sum = (rows, f) => rows.reduce((a, r) => a + (f(r) ?? 0), 0);
  const aValue = sum(aRows, (r) => r.value);
  const aPnl = sum(aRows, (r) => r.pnl);
  const aCost = sum(aRows, (r) => (r.cost != null ? r.cost * r.shares : null));
  const sgValue = sum(sgRows, (r) => r.value);
  const sgPnl = sum(sgRows, (r) => r.pnl);

  const payload = {
    ts: t.iso,
    clock: t.hhmm,
    market: mk,
    error: err,
    a: aRows, sg: sgRows,
    watch: watchRows,          // 重新关注（清仓股在这里只看行情，不进 a/sg）
    signals: allSignals,       // 持仓信号 + watchlist 到价可买信号
    buySignals,
    indexes,
    totals: {
      a: { value: aValue, pnl: aPnl, pnlPct: aCost > 0 ? (aPnl / aCost) * 100 : null },
      sg: { value: sgValue, pnl: sgPnl },
      cash: PF.cash
    }
  };

  const tmp = join(DIR, 'live.json.tmp');
  writeFileSync(tmp, JSON.stringify(payload, null, 1), 'utf8');
  renameSync(tmp, join(DIR, 'live.json'));

  const trig = signals.filter((s) => s.level === 'trigger').length;
  logLine(`[${t.hhmm}] A股${mk.a ? '开' : '休'} 新加坡${mk.sg ? '开' : '休'}  ` +
    `A市值 ${aValue.toFixed(0)}  信号 ${trig} 触发  关注 ${watchRows.length} 到价 ${buySignals.length}` +
    (err ? '  ERR:' + err : ''));
}

await tick();
// 单轮超时自杀：卡住的进程看起来"活着"（CPU 不动、端口还在），
// 但 live.json 再也不更新。与其挂着，不如退出让 watchdog 重拉一个。
let busy = false;
setInterval(async () => {
  if (busy) return;
  busy = true;
  const guard = setTimeout(() => {
    logLine(`tick 超过 ${TICK_MAX_MS}ms，退出让 watchdog 重起`);
    process.exit(1);
  }, TICK_MAX_MS);
  try { await tick(); } catch (e) { logLine('tick 异常: ' + (e?.message || e)); }
  clearTimeout(guard);
  busy = false;
}, INTERVAL);
