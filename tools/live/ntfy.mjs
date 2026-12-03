// ntfy.mjs — 统一的 ntfy 推送出口
//
// 为什么单独抽出来：ntfy.sh 有多条 A 记录，本机到 159.203.148.75 是超时、
// 129.212.146.227 才通。Node 的 DNS 可能挑到坏的那个，导致 fetch 直接 ETIMEDOUT。
// 所以：先试 fetch（走 DNS），失败就逐个固定 IP + SNI 重发。
//
// 可用 tools/live/.ntfy_ip 覆盖 IP 列表（一行一个或逗号分隔），不用改代码。
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import https from 'node:https';
import { allow, noteSent, makeFp, dupBlocked, markFp, checkOutbound } from './push-gate.mjs';

const DIR = dirname(fileURLToPath(import.meta.url));

export const NTFY_IPS = existsSync(join(DIR, '.ntfy_ip'))
  ? readFileSync(join(DIR, '.ntfy_ip'), 'utf8').split(/[\s,]+/).filter(Boolean)
  : ['129.212.146.227', '144.126.249.138', '159.203.148.75'];

function postPinned(payload) {
  const data = Buffer.from(JSON.stringify(payload), 'utf8');
  const errors = [];
  return NTFY_IPS.reduce(
    (chain, ip) =>
      chain.catch(() =>
        new Promise((resolve, reject) => {
          const req = https.request(
            {
              host: ip,
              servername: 'ntfy.sh', // SNI 用域名，否则证书校验不过
              port: 443,
              path: '/',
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
              res.on('end', () => {
                if (res.statusCode >= 200 && res.statusCode < 300) resolve(true);
                else reject(new Error(`ntfy(${ip}) ${res.statusCode}: ${body.slice(0, 120)}`));
              });
            }
          );
          req.on('timeout', () => req.destroy(new Error(`ntfy(${ip}) timeout`)));
          req.on('error', (e) => {
            errors.push(e.message);
            reject(e);
          });
          req.write(data);
          req.end();
        })
      ),
    Promise.reject(new Error('pinned not tried'))
  ).catch(() => {
    throw new Error('所有 ntfy IP 都不通: ' + errors.join(' | '));
  });
}

/** 发一条推送。返回 true 表示成功；'skipped' / 'skipped-dup' / 'blocked' / 'dry-run' 表示没发；失败会抛错。 */
export async function ntfyPost({ topic, title, message, priority = 3, tags = [], click = '', level = 'important', force = false, codes = [], purpose = 'signal' }) {
  // 2026-12-03 持仓白名单（YG）：realized（已清仓）里的标的任何链路都不得推送。
  // 放在额度闸门之前 —— 发错内容比发太多更严重。
  const gate = checkOutbound({ title, message, codes, purpose });
  if (!gate.ok) {
    console.log(`[push-gate] 拦截 (${gate.reason}) ${gate.detail || ''} ${title}`);
    return 'blocked';
  }
  // 2026-12-03 额度闸门（YG）：这是老的共用出口，phone.mjs（网站留言回执）等调用方会走它。
  // 不在这里拦，闸门就等于被绕过了 —— ntfy 免费版一天只有 250 条。
  if (!allow(level, { force })) {
    console.log(`[push-gate] 跳过 (${level}) ${title}`);
    return 'skipped';
  }
  const fp = makeFp(title, message);
  if (!force && dupBlocked(fp, level)) {
    console.log(`[push-gate] 3 小时内同内容，跳过 ${title}`);
    return 'skipped-dup';
  }
  // 自检/演练：只走到闸门为止，绝不真发到手机（DSH_PUSH_DRY_RUN=1）。
  if (process.env.DSH_PUSH_DRY_RUN === '1') {
    console.log(`[push-gate] dry-run 放行 ${title}`);
    return 'dry-run';
  }
  const payload = { topic, title, message, priority, tags };
  if (click) payload.click = click;
  try {
    const r = await fetch('https://ntfy.sh', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(12000)
    });
    if (r.ok) {
      noteSent(level);
      markFp(fp);
      return true;
    }
    throw new Error(`ntfy ${r.status}: ${(await r.text()).slice(0, 120)}`);
  } catch (e) {
    // 只有网络层失败才走钉 IP 重发；429 是额度问题，重发没有意义
    if (/ntfy 4\d\d/.test(e.message)) throw e;
    const ok = await postPinned(payload);
    if (ok) {
      noteSent(level);
      markFp(fp);
    }
    return ok;
  }
}
