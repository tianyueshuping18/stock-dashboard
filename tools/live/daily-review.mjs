// daily-review.mjs —— 收盘后自动生成当日复盘（纯数据，不含主观判断）
//
// 谁写：CI 在收盘后跑，读 live.json → 写 tools/live/note.md
// 去哪：publish.mjs 把 note.md 塞进加密 payload 的 note 字段 → 页面「今日复盘」直接显示
// 隐私：note.md 只存在于 runner 临时盘，进 git 的只有加密后的 data.enc
// 定位：给的是"账户今天怎么了"的事实骨架；深度分析（为什么、该不该动）由投资会话补。
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = dirname(fileURLToPath(import.meta.url));
const LIVE = join(DIR, 'live.json');
const OUT = join(DIR, 'review.md');

if (!existsSync(LIVE)) { console.error('缺少 live.json，跳过复盘'); process.exit(0); }

const d = JSON.parse(readFileSync(LIVE, 'utf8'));
const money = (n, dg = 0) => (n == null || !isFinite(n)) ? '—' : Number(n).toLocaleString('en-US', { minimumFractionDigits: dg, maximumFractionDigits: dg });
const pct = (n) => n == null ? '—' : (n > 0 ? '+' : '') + n.toFixed(2) + '%';

const now = new Date();
const pad = (n) => String(n).padStart(2, '0');
const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;

const rowsOf = (arr) => (arr || []).filter((r) => Number(r.shares) > 0);
const aRows = rowsOf(d.a), sgRows = rowsOf(d.sg);
const line = (r) => `· ${r.name} ${r.shares}股  现价 ${money(r.price, 3)}  当日 ${pct(r.chgPct)}  浮盈亏 ${(r.pnl > 0 ? '+' : '') + money(r.pnl)}`;
const sig = (d.signals || []);
const trig = sig.filter((s) => s.level === 'trigger');
const near = sig.filter((s) => s.level === 'near');

const pred = d.a?.find?.((r) => r.fc) || d.sg?.find?.((r) => r.fc) || null;

const out = [];
out.push(`【${day} 收盘复盘 · 自动生成】`);
out.push(`数据时间 ${d.clock || '—'}　市场 ${d.market?.a ? 'A股开' : 'A股休'} / ${d.market?.sg ? '新开' : '新休'}`);
out.push('');
out.push(`A股　市值 ${money(d.totals?.a?.value)}　浮动 ${(d.totals?.a?.pnl > 0 ? '+' : '') + money(d.totals?.a?.pnl)}`);
aRows.forEach((r) => out.push(line(r)));
out.push('');
out.push(`新加坡　市值 ${money(d.totals?.sg?.value)} SGD　浮动 ${(d.totals?.sg?.pnl > 0 ? '+' : '') + money(d.totals?.sg?.pnl)}`);
sgRows.forEach((r) => out.push(line(r)));
out.push('');
out.push(`纪律线：共 ${sig.length} 条，已触发 ${trig.length} 条，接近 ${near.length} 条`);
trig.forEach((s) => out.push(`· 触发 ${s.name}：${s.text}`));
near.forEach((s) => out.push(`· 接近 ${s.name}：${s.text}`));
if (!trig.length && !near.length) out.push('· 今日无触发、无接近');
out.push('');
if (pred?.fc?.horizons?.hClose) {
  out.push(`昨日给的收盘前预测（示例：${pred.name}）中位 ${money(pred.fc.horizons.hClose.p50, 3)}，带 ${money(pred.fc.horizons.hClose.p10, 2)}–${money(pred.fc.horizons.hClose.p90, 2)}——预测质量看「预测」页的命中率，不看这一条。`);
  out.push('');
}
out.push('（此段由数据自动生成；判断与操作结论在投资会话里给，不写进页面。）');

writeFileSync(OUT, out.join('\n'), 'utf8');
console.log(`✓ review.md 已生成（${out.length} 行）`);
