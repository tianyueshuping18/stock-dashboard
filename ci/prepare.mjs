// ci/prepare.mjs —— GitHub Actions 专用：把 Secrets 还原成脚本需要的那几个文件
//
// 为什么要有它：本机上的脚本是靠 .gh_token / password.txt / .ntfy_topic / .push_key
// 这些小文件工作的。云端没有这些文件，只有 Secrets，所以在这里写出来。
//
// 持仓和复盘在仓库里是加密的（portfolio.enc / note.enc），这里用 PAGE_PASSWORD 解开，
// 只留在 runner 的临时磁盘上，跑完随 runner 一起销毁，不会进 git。
import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pbkdf2Sync, createDecipheriv } from 'node:crypto';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const LIVE = join(ROOT, 'tools', 'live');

const pw = process.env.PAGE_PASSWORD;
if (!pw) {
  console.error('缺少 PAGE_PASSWORD secret');
  process.exit(1);
}

function writeIf(name, value) {
  if (!value) return;
  writeFileSync(join(LIVE, name), value, 'utf8');
  console.log(`  ✓ ${name}`);
}

// 1) 明文密码：publish.mjs 用它加密 data.enc
writeFileSync(join(LIVE, 'password.txt'), pw, 'utf8');
console.log('  ✓ password.txt');

// 2) 推送凭据
writeIf('.ntfy_topic', process.env.NTFY_TOPIC);
writeIf('.push_key', process.env.PUSH_KEY);
writeIf('.ntfy_ip', process.env.NTFY_IP);

// 3) 解加密的持仓与复盘
function decryptEnvelope(file) {
  const p = join(LIVE, file);
  if (!existsSync(p)) return null;
  const box = JSON.parse(readFileSync(p, 'utf8'));
  const salt = Buffer.from(box.salt, 'base64');
  const iv = Buffer.from(box.iv, 'base64');
  const ct = Buffer.from(box.ct, 'base64');
  const key = pbkdf2Sync(pw, salt, 310000, 32, 'sha256');
  const d = createDecipheriv('aes-256-gcm', key, iv);
  d.setAuthTag(ct.subarray(ct.length - 16));
  const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  return plain.toString('utf8');
}

for (const [enc, out] of [['portfolio.enc', 'portfolio.json'], ['note.enc', 'note.md']]) {
  const text = decryptEnvelope(enc);
  if (text == null) {
    console.log(`  · ${enc} 不存在，跳过`);
    continue;
  }
  writeFileSync(join(LIVE, out), text, 'utf8');
  console.log(`  ✓ ${out}（由 ${enc} 解开，${text.length} 字符）`);
}

console.log('准备完成');
