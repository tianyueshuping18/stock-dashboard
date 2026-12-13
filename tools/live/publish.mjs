// publish.mjs — 把本地 live.json 加密后发布到 GitHub Pages
// 用法:
//   node publish.mjs --init       首次：建仓库 + 传页面 + 开 Pages + 传数据
//   node publish.mjs              日常：只更新加密数据
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, pbkdf2Sync, createCipheriv, createDecipheriv, createHash } from 'node:crypto';

const DIR = dirname(fileURLToPath(import.meta.url));
const SITE = join(DIR, 'site');
const API = 'https://api.github.com';

const tokenFile = join(DIR, '.gh_token');
const TOKEN = process.env.GH_TOKEN || (existsSync(tokenFile) ? readFileSync(tokenFile, 'utf8').trim() : '');
const OWNER = process.env.GH_OWNER || 'tianyueshuping18';
const REPO = process.env.GH_REPO || 'stock-dashboard';
const INIT = process.argv.includes('--init');
const FORCE = process.argv.includes('--force');

if (!TOKEN) { console.error('缺少 token：请确认 tools/live/.gh_token 存在'); process.exit(1); }

const H = {
  authorization: `Bearer ${TOKEN}`,
  accept: 'application/vnd.github+json',
  'user-agent': 'dsh-dashboard',
  'content-type': 'application/json'
};

async function api(path, opts = {}) {
  const r = await fetch(`${API}${path}`, { ...opts, headers: { ...H, ...(opts.headers || {}) } });
  const txt = await r.text();
  let j = null;
  try { j = txt ? JSON.parse(txt) : null; } catch { j = { raw: txt }; }
  if (!r.ok) {
    const err = new Error(`${r.status} ${path} -> ${j?.message || txt.slice(0, 200)}`);
    err.status = r.status;
    throw err;
  }
  return j;
}

// ---------- 加密 ----------
function encrypt(plaintext, password) {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = pbkdf2Sync(password, salt, 310000, 32, 'sha256');
  const c = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(plaintext, 'utf8'), c.final()]);
  const tag = c.getAuthTag();
  return JSON.stringify({
    v: 1,
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    ct: Buffer.concat([ct, tag]).toString('base64')
  }, null, 1);
}

// ---------- 上传（存在则更新）----------
async function putFile(path, contentBuffer, message) {
  const b64 = contentBuffer.toString('base64');
  let sha;
  try {
    const cur = await api(`/repos/${OWNER}/${REPO}/contents/${path}?ref=main`);
    sha = cur.sha;
  } catch (e) { if (e.status !== 404) throw e; }

  const body = { message, content: b64, branch: 'main' };
  if (sha) body.sha = sha;
  await api(`/repos/${OWNER}/${REPO}/contents/${path}`, { method: 'PUT', body: JSON.stringify(body) });
  return path;
}


// ---------- 预测打分（v1）----------
// 目的：让「预测」可被证伪。每轮拿上一版 data.enc 里的预测，对比当前真实价，
// 命中 = 真实价落在 p10–p90 区间内。命中率与平均误差写进 payload.pred，页面直接显示。
// 任何异常都不许影响发布：整段包在 try 里，失败就当作没有历史。
function decryptEnvelope(text, password) {
  const env = JSON.parse(text);
  const all = Buffer.from(env.ct, 'base64');
  const key = pbkdf2Sync(password, Buffer.from(env.salt, 'base64'), 310000, 32, 'sha256');
  const d = createDecipheriv('aes-256-gcm', key, Buffer.from(env.iv, 'base64'));
  d.setAuthTag(all.subarray(all.length - 16));
  return Buffer.concat([d.update(all.subarray(0, all.length - 16)), d.final()]).toString('utf8');
}

async function loadPrevPayload(password) {
  try {
    const j = await api(`/repos/${OWNER}/${REPO}/contents/data.enc?ref=main`);
    if (!j?.content) return null;
    return JSON.parse(decryptEnvelope(Buffer.from(j.content, 'base64').toString('utf8'), password));
  } catch { return null; }
}

function scorePrev(prev, liveRows) {
  if (!prev || !Array.isArray(prev.rows)) return { scored: [], summary: null };
  const prevRows = [...(prev.rows.a || []), ...(prev.rows.sg || [])];
  const byCode = new Map(prevRows.filter((r) => r && r.fc).map((r) => [r.code, r]));
  const now = Date.now();
  const out = [];
  for (const r of liveRows) {
    const p = byCode.get(r.code);
    if (!p || !p.fc || !p.fc.horizons) continue;
    const mins = (now - new Date(p.fc.ts).getTime()) / 60000;
    if (!(mins > 0) || r.price == null) continue;
    const pick = (h, need) => {
      const x = p.fc.horizons[h];
      if (!x || mins < need) return null;
      const hit = r.price >= x.p10 && r.price <= x.p90;
      return { hit: hit ? 1 : 0, errPct: ((r.price - x.p50) / x.p50) * 100 };
    };
    const h5 = pick('h5m', 5);
    const h1 = pick('h1h', 60);
    if (!h5 && !h1) continue;
    out.push({ code: r.code, at: new Date().toISOString(), mins: Math.round(mins), h5m: h5, h1h: h1 });
  }
  return { scored: out, summary: null };
}

function summarize(hist) {
  const flat = (k) => hist.map((x) => x[k]).filter(Boolean);
  const st = (arr, key) => {
    if (!arr.length) return null;
    const hit = arr.reduce((a, b) => a + b.hit, 0) / arr.length;
    const mae = arr.reduce((a, b) => a + Math.abs(b.errPct), 0) / arr.length;
    return { n: arr.length, hitRate: Math.round(hit * 1000) / 10, mae: Math.round(mae * 100) / 100 };
  };
  return { h5m: st(flat('h5m')), h1h: st(flat('h1h')) };
}

// ---------- 主流程 ----------
async function main() {
  const pwdFile = join(DIR, 'password.txt');
  if (!existsSync(pwdFile)) { console.error('缺少 password.txt'); process.exit(1); }
  const password = readFileSync(pwdFile, 'utf8').trim();

  if (INIT) {
    // 1) 建仓库（已存在则忽略）
    try {
      await api('/user/repos', {
        method: 'POST',
        body: JSON.stringify({
          name: REPO,
          private: false,
          description: '加密盯盘台 · 仅本人可解密',
          has_issues: false, has_wiki: false, has_projects: false,
          auto_init: false
        })
      });
      console.log(`✓ 仓库已创建: ${OWNER}/${REPO}`);
    } catch (e) {
      if (e.status === 422) console.log(`· 仓库已存在: ${OWNER}/${REPO}`);
      else throw e;
    }
    // 2) 传页面
    await putFile('index.html', readFileSync(join(SITE, 'index.html')), 'add dashboard page');
    console.log('✓ index.html 已上传');
  }

  // 3) 组织数据并加密
  const live = JSON.parse(readFileSync(join(DIR, 'live.json'), 'utf8'));
  const noteRaw = existsSync(join(DIR, 'note.md')) ? readFileSync(join(DIR, 'note.md'), 'utf8') : '';
  const review = existsSync(join(DIR, 'review.md')) ? readFileSync(join(DIR, 'review.md'), 'utf8') : '';
  // note.md 是 prepare.mjs 从 note.enc 解出来的（含策略本体），review.md 是当日自动复盘。
  // 两者合并：复盘在前、策略在后，页面按 '【我们的炒股逻辑' 切开分两页显示。
  const logicCut = noteRaw.indexOf('【我们的炒股逻辑');
  const note = [review.trim(), (logicCut >= 0 ? noteRaw.slice(logicCut) : noteRaw).trim()]
    .filter(Boolean).join('\n\n');
  const beat = new Date().toISOString();
  // 预测打分（best-effort，失败不影响发布）
  let predHistory = [];
  let prevPayload = null;
  try {
    prevPayload = await loadPrevPayload(password);
    const prevHist = Array.isArray(prevPayload?.pred?.history) ? prevPayload.pred.history : [];
    const liveRows = [...(live.a || []), ...(live.sg || [])];
    const { scored } = scorePrev(prevPayload, liveRows);
    predHistory = [...prevHist, ...scored].slice(-240);
  } catch (e) { console.log('· 预测打分跳过: ' + (e?.message || e)); }

  // 保留《我们的炒股逻辑》那一段：daily-review 只写"今日复盘"前半段，
  // 后半段（策略本体）从上一版 data.enc 里继承，否则每次收盘都会把它冲掉。
  let noteOut = note;
  try {
    const prevNote = prevPayload?.note || '';
    const cut = prevNote.indexOf('【我们的炒股逻辑');
    if (cut >= 0 && !String(noteOut).includes('【我们的炒股逻辑')) {
      noteOut = String(noteOut).trimEnd() + '\n\n' + prevNote.slice(cut);
    }
  } catch { /* 继承失败就只发当日复盘 */ }

  const payload = {
    pred: { history: predHistory, summary: summarize(predHistory) },
    clock: live.clock,
    ts: live.ts,
    beat,
    market: live.market,
    rows: { a: live.a, sg: live.sg },
    totals: live.totals,
    signals: live.signals,
    indexes: live.indexes || [],
    note: noteOut,
    ntfy: (existsSync(join(DIR, '.ntfy_topic')) ? readFileSync(join(DIR, '.ntfy_topic'), 'utf8').trim() : null)
  };

  // 隧道地址（仅工作日 9-18 有效），过期就不发
  const tf = join(DIR, 'tunnel.json');
  if (existsSync(tf)) {
    try {
      const t = JSON.parse(readFileSync(tf, 'utf8').replace(/^\uFEFF/, ''));
      if (t.url) {
        let alive = (Date.now() - new Date(t.ts).getTime()) < 15 * 60 * 1000;
        if (!alive) {
          // 时间戳旧了不代表死了：直接探活
          try {
            const c = await fetch(t.url + '/phone', { method: 'GET', signal: AbortSignal.timeout(4000) });
            alive = c.ok;
            if (alive) {
              // 顺手续命，别再每个周期都探一次
              writeFileSync(tf, JSON.stringify({ url: t.url, ts: new Date().toISOString() }), 'utf8');
            }
          } catch { alive = false; }
        }
        if (alive) payload.tunnel = { url: t.url, ts: t.ts };
      }
    } catch {}
  }

  // 只有"实质内容"变化才提交（价格/信号/备注/开闭市/隧道），避免 commit 刷屏
  const core = JSON.stringify({
    market: payload.market, rows: payload.rows,
    totals: payload.totals, signals: payload.signals, note, indexes: payload.indexes,
    tunnel: payload.tunnel || null
  });
  const hash = createHash('sha256').update(core).digest('hex');
  const lastFile = join(DIR, '.last_hash');
  const pubFile = join(DIR, '.last_pub');
  const prev = existsSync(lastFile) ? readFileSync(lastFile, 'utf8').trim() : '';
  const lastPub = existsSync(pubFile) ? new Date(readFileSync(pubFile, 'utf8').trim()).getTime() : 0;
  const stale = (Date.now() - lastPub) > 20 * 60 * 1000;

  if (!INIT && !FORCE && prev === hash && !stale) { console.log('· 数据无变化，跳过'); return; }

  const enc = encrypt(JSON.stringify(payload), password);
  await putFile('data.enc', Buffer.from(enc, 'utf8'), `data ${live.clock}`);
  writeFileSync(lastFile, hash);
  writeFileSync(pubFile, beat);
  console.log(`✓ data.enc 已更新 (${(enc.length / 1024).toFixed(1)} KB) ${live.clock}`);

  if (INIT) {
    // 4) 开启 Pages
    try {
      await api(`/repos/${OWNER}/${REPO}/pages`, {
        method: 'POST',
        body: JSON.stringify({ source: { branch: 'main', path: '/' } })
      });
      console.log('✓ GitHub Pages 已开启');
    } catch (e) {
      if (e.status === 409) console.log('· Pages 已经开过');
      else console.log(`! Pages 开启失败: ${e.message}`);
    }
    const p = await api(`/repos/${OWNER}/${REPO}/pages`);
    console.log(`\n公网地址: ${p.html_url}`);
  }
}

main().catch((e) => { console.error('失败:', e.message); process.exit(1); });
