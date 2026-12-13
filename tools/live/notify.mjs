// notify.mjs — 把触发信号推到手机（ntfy.sh，免账号）
// 用法: node notify.mjs          正常检查并推送
//       node notify.mjs --test   发一条测试
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHmac } from 'node:crypto';
import { scrub } from './pushmode.mjs';
import { allow, noteSent, noteBlocked, makeFp, dupBlocked, markFp, checkOutbound, isPushable, describePolicy } from './push-gate.mjs';

const DIR = dirname(fileURLToPath(import.meta.url));
const TOPIC = readFileSync(join(DIR, '.ntfy_topic'), 'utf8').trim();
const PUSH_KEY = existsSync(join(DIR, '.push_key'))
  ? readFileSync(join(DIR, '.push_key'), 'utf8').trim() : '';
// 测试/演练时可以指向临时文件，生产就是同目录。
const LIVE_PATH = process.env.DSH_LIVE_JSON || join(DIR, 'live.json');
const STATE = process.env.DSH_NOTIFY_STATE || join(DIR, '.notified.json');
const PAGE = 'https://tianyueshuping18.github.io/stock-dashboard/';
const COOLDOWN_MS = 6 * 60 * 60 * 1000;     // 同一信号 6 小时内不重复推
const NEAR_COOLDOWN_MS = 8 * 60 * 60 * 1000; // 接近触发 8 小时

const now = () => Date.now();

// 验签：别人不知道密钥就伪造不出这 6 位，看到不带这个标记的消息就不是我发的
function sign(title, message) {
  if (!PUSH_KEY) return '';
  return createHmac('sha256', PUSH_KEY).update(title + '|' + message).digest('hex').slice(0, 6).toUpperCase();
}

// ntfy.sh 有多条 A 记录，本机到 159.203.148.75 是超时、129.212.146.227 才通。
// Node 的 DNS 轮询可能挑到坏的那个，所以 fetch 失败时用固定 IP + SNI 重发一次。
// 可用 .ntfy_ip 覆盖；改了 IP 直接写文件即可，不用动代码。
const NTFY_IPS = existsSync(join(DIR, '.ntfy_ip'))
  ? readFileSync(join(DIR, '.ntfy_ip'), 'utf8').split(/[\s,]+/).filter(Boolean)
  : ['129.212.146.227', '144.126.249.138', '159.203.148.75'];

async function postPinned(pathname, payload) {
  const https = await import('node:https');
  const data = Buffer.from(JSON.stringify(payload), 'utf8');
  let lastErr;
  for (const ip of NTFY_IPS) {
    try {
      return await new Promise((resolve, reject) => {
        const req = https.request(
          {
            host: ip,
            servername: 'ntfy.sh',       // SNI 必须是域名，否则证书校验失败
            port: 443,
            path: pathname,
            method: 'POST',
            headers: {
              host: 'ntfy.sh',
              'content-type': 'application/json',
              'content-length': data.length
            },
            timeout: 12000
          },
          (res) => {
            let body = '';
            res.on('data', (c) => (body += c));
            res.on('end', () => resolve({ status: res.statusCode, body }));
          }
        );
        req.on('timeout', () => req.destroy(new Error('pinned timeout')));
        req.on('error', reject);
        req.write(data);
        req.end();
      });
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('所有 ntfy IP 都不通');
}

async function push({ title, message, priority = 3, tags = [], click = PAGE, level = 'important', force = false, codes = [], purpose = 'signal' }) {
  // 持仓白名单（2026-12-03，YG）：realized（已清仓）里的标的任何链路都不得推送。
  // 自动信号按 codes 硬拦；--say 回复按 purpose='reply' 放行（人问人答必须答得上），
  // 但编码损坏一律拦下。闸门必须在额度闸门之前：发错内容比发太多严重。
  const gate = checkOutbound({ title, message, codes, purpose });
  if (!gate.ok) {
    console.log(`[push-gate] 拦截 (${gate.reason}) ${gate.detail || ''} ${title}`);
    return 'blocked';
  }
  // 闸门（2026-12-03，YG：ntfy 免费版一天只有 250 条，别狂轰滥炸）：
  //   noise 一律不发；progress 默认不发；important 到 200 停；critical 到 250 才停。
  //   另外同一条内容 3 小时内不重复发（force 可绕过，仅用于 YG 显式要求）。
  if (!allow(level, { force })) {
    console.log(`[push-gate] 跳过 (${level}) ${title}`);
    return 'skipped';
  }
  const safe = scrub(message);
  const fp = makeFp(title, safe);
  if (!force && dupBlocked(fp, level)) {
    console.log(`[push-gate] 3 小时内同内容，跳过 ${title}`);
    return 'skipped-dup';
  }
  // 演练：只走到闸门为止，绝不真发（测试用 DSH_PUSH_DRY_RUN=1）
  if (process.env.DSH_PUSH_DRY_RUN === '1') {
    console.log(`[push-gate] dry-run 放行 ${title}`);
    return 'dry-run';
  }
  const sig = sign(title, safe);
  const body = sig ? `${safe}\n\n— 验签 ${sig}` : safe;
  const payload = { topic: TOPIC, title, message: body, priority, tags, click };
  try {
    const r = await fetch('https://ntfy.sh', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(12000)
    });
    if (!r.ok) {
      if (r.status === 429) noteBlocked(Number(r.headers.get('retry-after') || 0));
      throw new Error(`ntfy ${r.status}: ${(await r.text()).slice(0, 120)}`);
    }
    noteSent(level);
    markFp(fp);
    return true;
  } catch (e) {
    const r2 = await postPinned('/', payload);
    if (r2.status < 200 || r2.status >= 300) {
      if (r2.status === 429) noteBlocked(0);
      throw new Error(`ntfy(pinned) ${r2.status}: ${r2.body.slice(0, 120)}`);
    }
    noteSent(level);
    markFp(fp);
    return true;
  }
}

function loadState() {
  try { return JSON.parse(readFileSync(STATE, 'utf8')); } catch { return { sig: {}, slot: {} }; }
}
function saveState(s) {
  // 清理超过 3 天的记录
  const cut = now() - 3 * 24 * 3600 * 1000;
  for (const [k, v] of Object.entries(s.sig)) if (v < cut) delete s.sig[k];
  for (const [k, v] of Object.entries(s.slot)) if (v < cut) delete s.slot[k];
  writeFileSync(STATE, JSON.stringify(s, null, 1));
}

const fmt = (n, d = 3) => (n == null ? '—' : Number(n).toFixed(d));

// 板块/属性标签：没有它，异动就只能报数字，说不出「为什么、要不要动」
const SECTOR = {
  'A17U.SI': '工业物流REIT', 'BUOU.SI': '物流REIT', 'O5RU.SI': '工业REIT',
  'S63.SI': '国防工程', 'G92.SI': '航油贸易', 'Q50.SI': '中国A50 ETF',
  'CODE_C': '铝·周期', 'sh518850': '黄金ETF', 'sh515180': '红利ETF',
  'sh601577': '城商行', 'sh601398': '大行', 'sh601658': '大行'
};

// 把「发生了什么」翻成「为什么 + 意味着什么 + 要不要动」
function explain(live) {
  const all = [...live.a, ...live.sg].filter((r) => r.price != null && r.chgPct != null);
  if (!all.length) return [];
  const worst = [...all].sort((x, y) => x.chgPct - y.chgPct)[0];
  const best = [...all].sort((x, y) => y.chgPct - x.chgPct)[0];
  const idx = (c) => (live.indexes || []).find((x) => x.code === c);
  const tnx = idx('^TNX'), sti = idx('^STI'), hsi = idx('^HSI');
  const out = [];

  if (Math.abs(worst.chgPct) >= 1.5) {
    const sec = SECTOR[worst.code] || '—';
    const isReit = /REIT/.test(sec);
    out.push(`最大跌幅：${worst.name} ${worst.chgPct.toFixed(2)}%（${sec}）`);
    if (isReit && tnx && tnx.chgPct > 0.5) {
      out.push(`  为什么：美债10Y 到 ${tnx.price.toFixed(2)}%（当日 ${tnx.chgPct >= 0 ? '+' : ''}${tnx.chgPct.toFixed(2)}%）。`);
      out.push(`  REIT 是债券替代品，长端利率一抬，贴现分母变大，估值先杀——这是分母的事，不是租金或分红出事。`);
    } else if (isReit) {
      out.push(`  为什么：REIT 板块整体走弱，先看利率，再看出租率/派息有没有变。`);
    } else {
      out.push(`  为什么：个股层面波动，没有板块级证据，不硬编理由。`);
    }
    if (sti) {
      out.push(`  对照：海峡时报 ${sti.chgPct.toFixed(2)}%，它超额跌 ${(worst.chgPct - sti.chgPct).toFixed(2)} 个点 —— 不是大盘拖的。`);
    }
    if (best && best.chgPct > 0.5) {
      out.push(`  同日最强：${best.name} +${best.chgPct.toFixed(2)}%（${SECTOR[best.code] || '—'}）→ 钱在从利率敏感挪向非敏感`);
    }
    out.push(`  意味着什么：对你的吃息逻辑，价格跌 = 股息率升，分母端反而更好；前提只有一条——分红不砍。`);
  }

  // 结论：动不动
  const trig = live.signals.filter((s) => s.level === 'trigger');
  const near = live.signals.filter((s) => s.level === 'near');
  if (trig.length) {
    out.push(`结论：已触及 ${trig.map((s) => s.name).join('、')} 的纪律线，按你的规则该动作了。`);
  } else if (near.length) {
    out.push(`结论：${near.map((s) => s.name + ' 差 ' + Math.abs(s.distPct).toFixed(2) + '%').join('、')}，只是贴近没到，不动。`);
  } else {
    out.push(`结论：没有任何一条线被触及，今天不动。价格波动本身不是操作理由。`);
  }
  return out;
}

function digest(live) {
  const a = live.totals.a, sg = live.totals.sg;
  const lines = live.a.map((r) =>
    `${r.name} ${fmt(r.price)} ${r.chgPct > 0 ? '+' : ''}${(r.chgPct || 0).toFixed(2)}%`
  );
  const sgLines = live.sg.map((r) =>
    `${r.name} ${fmt(r.price)} ${r.chgPct > 0 ? '+' : ''}${(r.chgPct || 0).toFixed(2)}%`
  );
  const tnx = (live.indexes || []).find((x) => x.code === '^TNX');
  const near = (live.signals || [])
    .filter((s) => s.distPct != null && s.rulePrice > 0)
    .sort((x, y) => Math.abs(x.distPct) - Math.abs(y.distPct))[0];
  return [
    `A股 ${a.value.toFixed(0)}（浮${a.pnl >= 0 ? '+' : ''}${a.pnl.toFixed(0)}，${a.pnlPct >= 0 ? '+' : ''}${(a.pnlPct || 0).toFixed(2)}%）`,
    `新 ${sg.value.toFixed(0)}（浮${sg.pnl >= 0 ? '+' : ''}${sg.pnl.toFixed(0)}）`,
    '',
    ...lines,
    '·',
    ...sgLines,
    '',
    tnx ? `美债10Y ${tnx.price.toFixed(2)}%（${tnx.chgPct >= 0 ? '+' : ''}${tnx.chgPct.toFixed(2)}%）` : '',
    near ? `最近一条线：${near.name} ${near.rulePrice}，差 ${Math.abs(near.distPct).toFixed(2)}%` : '',
    '————',
    ...explain(live),
    `数据 ${live.clock}`
  ].filter((x) => x !== '').join('\n');
}

async function main() {
  // 主动回话：node notify.mjs --say "文本" [--title 标题] [--prio 1-5]
  // 用途：手机通过盯盘台网站留言后，agent 用它把结论推回手机，
  // 完全不依赖远程主机通道（DSH Go / remote server）。
  //
  // 编码（2026-12-03 18:27 事故的治本写法）：中文**不要**从 PowerShell 命令行传。
  // PowerShell 5.1 会把中文按 ANSI 转成 '?'，不可逆。要么让 node 自己发
  // （push-say.mjs），要么把正文/标题先写进 UTF-8 文件再传：
  //   node notify.mjs --say --text-file C:\tmp\body.txt --title-file C:\tmp\title.txt
  const sayIdx = process.argv.indexOf('--say');
  if (sayIdx > -1) {
    const arg = (name) => {
      const i = process.argv.indexOf('--' + name);
      return i > -1 ? (process.argv[i + 1] || '') : '';
    };
    const textFile = arg('text-file');
    const titleFile = arg('title-file');
    const text = textFile
      ? readFileSync(textFile, 'utf8').replace(/^\uFEFF/, '').trim()
      : process.argv.slice(sayIdx + 1).find((a) => !a.startsWith('--'));
    if (!text) {
      console.error('用法: node notify.mjs --say "要推的文本" [--title 标题] [--prio 3]');
      console.error('      或: node notify.mjs --say --text-file <UTF-8 文件> [--title-file <UTF-8 文件>]');
      process.exit(2);
    }
    const tIdx = process.argv.indexOf('--title');
    const pIdx = process.argv.indexOf('--prio');
    const lIdx = process.argv.indexOf('--level');
    const title = titleFile
      ? readFileSync(titleFile, 'utf8').replace(/^\uFEFF/, '').trim()
      : (tIdx > -1 ? (process.argv[tIdx + 1] || '盯盘台回话') : '盯盘台回话');
    const prio = pIdx > -1 ? Number(process.argv[pIdx + 1]) || 3 : 3;
    // 级别：默认 important（走 200 软顶 + 3 小时内容去重）。
    // 出事了显式传 --level critical（只受 250 硬顶约束、不参与去重）。
    const level = lIdx > -1 ? (process.argv[lIdx + 1] || 'important') : 'important';
    const force = process.argv.includes('--force');
    const code = arg('code');
    // purpose='reply'：这是对 YG 问题的回答，允许提到清仓股（他不问就不会发）；
    // 编码检查与代码白名单仍然生效。
    const ret = await push({
      title, message: text, priority: prio, tags: ['speech_balloon'], level, force,
      codes: code ? [code] : [], purpose: 'reply'
    });
    console.log(ret === true ? '已推送: ' + title : `未发（${ret}）: ` + title);
    return;
  }

  // 排查用：当前推送白名单到底是什么（持仓 / 已清仓 / armed watchlist）
  if (process.argv.includes('--policy')) {
    console.log(JSON.stringify(describePolicy(), null, 2));
    return;
  }

  if (process.argv.includes('--test')) {
    await push({
      title: '盯盘台推送测试',
      message: '收到这条说明推送链路通了。\n以后纪律线触发会在这里响。',
      priority: 4,
      tags: ['white_check_mark'],
      level: 'critical',
      force: true
    });
    console.log('测试推送已发送');
    return;
  }

  const live = JSON.parse(readFileSync(LIVE_PATH, 'utf8'));
  const st = loadState();
  const sent = [];

  // 2026-12-03 硬防护（YG：「中国建筑早就清仓了为什么还在发它的消息」）：
  // 只推「当前真的持有」的标的。信号可能来自过期的 live.json 快照、
  // 遗留进程内存、或别处写进来的脏数据；没有持仓就没有纪律线可言。
  // 股数为 0 的记录（清仓但没删干净）也不算持仓。
  const held = new Set([...live.a, ...live.sg].filter((r) => Number(r.shares) > 0).map((r) => r.code));
  const isHeld = (s) => {
    const ok = held.has(s.code) && isPushable(s.code);
    if (!ok) console.log(`[guard] 跳过 ${s.level} 信号（不在当前持仓表）`);
    return ok;
  };

  // 1) 触发级信号 → 紧急推送
  for (const s of live.signals.filter((x) => x.level === 'trigger')) {
    if (!isHeld(s)) continue;
    // 冷却 key 必须用「规则价」而不是整段文案：文案里带实时百分比，
    // 价格一跳就变成新 key，6 小时冷却等于没有（2026-12-02 实测 near 一分钟推十几条）。
    const key = 'trig|' + s.name + '|' + (s.rulePrice ?? s.text);
    if (st.sig[key] && now() - st.sig[key] < COOLDOWN_MS) continue;
    const row = [...live.a, ...live.sg].find((r) => r.name === s.name) || {};
    const ret = await push({
      title: `⚠ ${s.name} 触发纪律线`,
      message: `${s.text}\n现价 ${fmt(row.price)}（${row.chgPct > 0 ? '+' : ''}${(row.chgPct || 0).toFixed(2)}%）\n持股 ${row.shares ?? '—'} 股 · 市值 ${row.value ? row.value.toFixed(0) : '—'}\n数据 ${live.clock}`,
      priority: 5,
      tags: ['rotating_light'],
      level: 'critical',   // 触发纪律线＝真要动手，不受 3 小时去重限制
      codes: [s.code]
    });
    if (ret === 'blocked') continue;
    st.sig[key] = now();
    sent.push(key);
  }

  // 2) 接近触发 → 按「距离档位」提醒
  // 2026-12-03 修（YG：「我都不知道他到599了，为什么没有任何的通知」）：
  // 原来 near 一档 8 小时冷却。12:09:40 距线还有约 0.9% 时推过一次，
  // 14:47 距线只剩 0.013%（7.599 vs 7.6）反而一个字不吭 —— 一刀切冷却把紧迫度抹平了。
  // 现在按距离分三档，越近越密：≤0.15% 每 10 分钟、≤0.5% 每 30 分钟、其余 8 小时。
  for (const s of live.signals.filter((x) => x.level === 'near')) {
    if (!isHeld(s)) continue;
    const d = Math.abs(s.distPct ?? 99);
    const tier = d <= 0.15 ? 'T1' : d <= 0.5 ? 'T2' : 'T3';
    const cd = tier === 'T1' ? 10 * 60 * 1000 : tier === 'T2' ? 30 * 60 * 1000 : NEAR_COOLDOWN_MS;
    const key = 'near|' + s.name + '|' + (s.rulePrice ?? s.text) + '|' + tier;
    if (st.sig[key] && now() - st.sig[key] < cd) continue;
    const row = [...live.a, ...live.sg].find((r) => r.name === s.name) || {};
    const ret = await push({
      title: `${tier === 'T1' ? '⚠ ' : ''}${s.name} 接近纪律线 ${d.toFixed(2)}%`,
      message: `${s.text}\n现价 ${fmt(row.price)}（${row.chgPct > 0 ? '+' : ''}${(row.chgPct || 0).toFixed(2)}%）\n距线只剩 ${d.toFixed(2)}%\n数据 ${live.clock}`,
      priority: tier === 'T1' ? 5 : 3,
      tags: tier === 'T1' ? ['rotating_light'] : ['warning'],
      level: tier === 'T1' ? 'critical' : 'important',
      codes: [s.code]
    });
    if (ret === 'blocked') continue;
    st.sig[key] = now();
    sent.push(key);
  }

  // 2.5) 重新关注（watchlist）→ 只在「armed 且到价可买」时推一条
  //   2026-12-03，YG：「除非我说我们要不要再买中国建筑，那就看什么时候是低价…再发信息」
  //   清仓股默认一个字都不推；只有 watchlist 里 armed:true 且设了 buyBelow 的才走到这里，
  //   而且只在现价 ≤ buyBelow 时推「可买入」这一条。同价 6 小时内不重复。
  for (const s of (live.signals || []).filter((x) => x.level === 'buy')) {
    if (!isPushable(s.code)) {
      console.log(`[guard] 跳过 buy 信号（不在 armed watchlist）`);
      continue;
    }
    const key = 'buy|' + s.code + '|' + (s.rulePrice ?? s.buyBelow ?? '');
    if (st.sig[key] && now() - st.sig[key] < COOLDOWN_MS) continue;
    const ret = await push({
      title: `💡 ${s.name} 到价可买`,
      message: `${s.text}\n现价 ${fmt(s.price)}\n数据 ${live.clock}`,
      priority: 3,
      tags: ['email'],
      level: 'important',
      codes: [s.code]
    });
    if (ret === 'blocked') continue;
    st.sig[key] = now();
    sent.push(key);
  }

  // 3) 定时简报（工作日）—— YG 的原话是「9:00 到 17:00 之外没必要发到手机上」，
  //    意思是 9:00-17:00 之内就该持续有消息。2026-12-02 我只设了四档，
  //    13:00-14:30 空了一个半小时，这是实现漏了，不是他说岔了。
  //    现在按「交易时段内每 30 分钟一档」铺满，12:00-13:00 午休跳过（两个市场都休）。
  const d = new Date();
  const wd = d.getDay() >= 1 && d.getDay() <= 5;
  const hm = d.getHours() * 60 + d.getMinutes();
  const slots = [];
  for (let m = 9 * 60; m <= 17 * 60; m += 60) {
    if (m >= 12 * 60 && m < 13 * 60) continue;   // 午休不推
    const hh = String(Math.floor(m / 60)).padStart(2, '0');
    const mm = String(m % 60).padStart(2, '0');
    const label = m === 9 * 60 ? '早盘'
      : m === 13 * 60 ? '午盘开盘'
      : m === 15 * 60 ? 'A股收盘'
      : '盘面';
    // 2026-12-13：窗口原本只有 6 分钟宽（m+6），而 GitHub cron 实测会延迟 5–20 分钟，
    // 大部分轮次直接落在窗口外 → 定时简报长期漏发。改成整段覆盖到下一档，
    // 由 st.slot[key] 保证每档每天只推一次，不会因为窗口变宽而重复。
    slots.push({ id: 't' + hh + mm, from: m, to: m + 59, title: `${hh}:${mm} ${label}` });
  }
  if (wd) {
    for (const sl of slots) {
      const key = sl.id + '|' + d.toISOString().slice(0, 10);
      if (hm >= sl.from && hm <= sl.to && !st.slot[key]) {
        await push({ title: sl.title, message: digest(live), priority: 2, tags: ['bar_chart'] });
        st.slot[key] = now();
        sent.push(key);
      }
    }
  }

  saveState(st);
  if (sent.length) console.log(`已推送 ${sent.length} 条`);
}

main().catch((e) => { console.error('推送失败:', e.message); process.exit(1); });
