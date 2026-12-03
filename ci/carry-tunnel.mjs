// ci/carry-tunnel.mjs —— 云端继承隧道地址
//
// 问题：手机「发照片到电脑」要一个公网隧道地址，那个地址只有本机知道
// （cloudflared quick tunnel，每次重启会变）。云端 runner 上没有 tunnel.json，
// 于是云端发布的那一版 payload 里 tunnel 是 null → 页面就把上传入口丢了，
// 用户在手机上点发送只看到「通道暂时不通」。
//
// 做法：云端发布前，先把仓库里上一份 data.enc 拉下来、用同一个密码解开，
// 取出里面的 tunnel，写成本地的 tunnel.json，让 publish.mjs 照常带上。
// 隧道还活着（本机在跑）就继续可用；本机没开时那个地址本来就死，
// publish.mjs 的 15 分钟新鲜度检查会自动把它丢掉，不会造成假象。
import { writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pbkdf2Sync, createDecipheriv } from 'node:crypto';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const LIVE = join(ROOT, 'tools', 'live');
const OWNER = process.env.GH_OWNER || 'tianyueshuping18';
const REPO = process.env.GH_REPO || 'stock-dashboard';
const TOKEN = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '';
const PW = process.env.PAGE_PASSWORD || '';

function log(m) { console.log('[carry-tunnel] ' + m); }

if (!TOKEN || !PW) { log('缺少 token 或密码，跳过'); process.exit(0); }

async function main() {
  const url = `https://api.github.com/repos/${OWNER}/${REPO}/contents/data.enc`;
  const r = await fetch(url, {
    headers: { authorization: 'Bearer ' + TOKEN, accept: 'application/vnd.github.raw' },
    signal: AbortSignal.timeout(20000)
  });
  if (!r.ok) { log('取 data.enc 失败 ' + r.status + '，跳过'); return; }
  const raw = await r.text();
  let box;
  try { box = JSON.parse(raw.replace(/^\uFEFF/, '')); } catch { log('data.enc 不是合法信封，跳过'); return; }

  const salt = Buffer.from(box.salt, 'base64');
  const iv = Buffer.from(box.iv, 'base64');
  const ct = Buffer.from(box.ct, 'base64');
  const key = pbkdf2Sync(PW, salt, 310000, 32, 'sha256');
  const d = createDecipheriv('aes-256-gcm', key, iv);
  d.setAuthTag(ct.subarray(ct.length - 16));
  const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]).toString('utf8');
  const payload = JSON.parse(plain);

  const t = payload.tunnel;
  if (!t || !t.url) { log('上一份里没有 tunnel，跳过'); return; }

  const ageMin = (Date.now() - new Date(t.ts).getTime()) / 60000;
  if (!(ageMin >= 0 && ageMin <= 15)) {
    log(`上一份的隧道是 ${ageMin.toFixed(1)} 分钟前的，已过期，不继承`);
    return;
  }

  writeFileSync(join(LIVE, 'tunnel.json'), JSON.stringify({ url: t.url, ts: t.ts }), 'utf8');
  log('已继承隧道 ' + t.url + '（' + ageMin.toFixed(1) + ' 分钟前）');
}

main().catch((e) => { log('异常：' + e.message + '（不影响发布）'); });
