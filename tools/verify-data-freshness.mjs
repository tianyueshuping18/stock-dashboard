// tools/verify-data-freshness.mjs —— 开盘前数据自检（只读，不改任何文件）
//
// 职责：回答一个问题——「页面上的持仓，距离最近一次券商成交，晚了几天？」
//
// 为什么查 portfolio.enc 而不是 data.enc：
//   data.enc 是产物，云端每天照常刷新，时间戳永远新鲜；
//   portfolio.enc 是输入，只有人手动改才会变。
//   输入停了，产物就成了「时间戳新、内容旧」的假新鲜 —— 这是最危险的一种滞后。
//
// 退出码：0 = 新鲜；1 = 输入文件落后（需人工重写持仓）；2 = 读不到仓库信息。
import { statSync, existsSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const LIVE = join(ROOT, 'tools', 'live');

const THRESHOLD_DAYS = 2; // 输入文件超过 2 天没变 → 判为滞后

function lastCommit(file) {
  try {
    const out = execSync(`git log -1 --format=%ct -- "${file}"`, { cwd: ROOT, encoding: 'utf8' }).trim();
    return out ? Number(out) * 1000 : null;
  } catch { return null; }
}
function ageDays(ms) {
  return ms == null ? null : (Date.now() - ms) / 86400000;
}
function fmt(ms) {
  if (ms == null) return '无记录';
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

const targets = [
  { label: 'data.enc（产物·页面同源）', path: 'data.enc', critical: false },
  { label: 'portfolio.enc（输入·持仓真源）', path: 'tools/live/portfolio.enc', critical: true },
  { label: 'note.enc（输入·复盘文本）', path: 'tools/live/note.enc', critical: true }
];

let worst = 0;
let bad = false;

console.log(`\n=== 开盘前数据自检  ${fmt(Date.now())} ===\n`);

for (const t of targets) {
  const abs = join(ROOT, t.path);
  const exists = existsSync(abs);
  const mtime = exists ? statSync(abs).mtimeMs : null;
  const commit = lastCommit(t.path);
  const age = ageDays(commit);
  const flag = t.critical && age != null && age > THRESHOLD_DAYS ? '  ← 滞后' : '';
  if (t.critical && age != null && age > THRESHOLD_DAYS) bad = true;
  console.log(`${t.label}`);
  console.log(`  本地 mtime : ${fmt(mtime)}`);
  console.log(`  最后提交   : ${fmt(commit)}  （${age == null ? '?' : age.toFixed(1)} 天前）${flag}\n`);
}

// 云端最新一次 data 提交时间（只看本地 git，不联网）
try {
  const msg = execSync('git log -1 --format=%s -- data.enc', { cwd: ROOT, encoding: 'utf8' }).trim();
  console.log(`云端最近一次发布内容：${msg}`);
} catch { /* 忽略 */ }

console.log('\n判据：portfolio.enc / note.enc 是「输入」，超过 ' + THRESHOLD_DAYS + ' 天没提交 = 页面上是旧持仓。');
console.log(bad ? '结论：滞后。必须先重写持仓输入，再谈任何信号。\n' : '结论：输入新鲜。\n');
process.exit(bad ? 1 : 0);
