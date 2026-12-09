// ci/verify-online.mjs —— 线上产物校验（在 CI 里用仓库 secret 解密 data.enc）
//
// 为什么放在 CI：解密需要 PAGE_PASSWORD，而本机不持有口令。CI 的 secret 是唯一
// 一处既有权限、又不需要口令离开保险箱的地方。
//
// 日志纪律：仓库是公开的，Actions 日志也是公开的。
// 因此这里**只打印 PASS/FAIL 与行数**，绝不打印持仓名称、股数、金额、总资产。
// 失败时也只说"哪个断言不成立"，不回显具体数值。
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pbkdf2Sync, createDecipheriv } from 'node:crypto';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ENC = join(ROOT, 'data.enc');

const EXPECT = {
  aRows: 6,
  sgRows: 6,
  aValue: 18227.50,   // 2026-12-09 收盘口径：市值 = 18227.50
  tol: 1.0,
  mustHave: ['sh601288', 'sh510300'],
  killCodes: ['sh518850', 'sh518851', 'sh518860', 'sh518880', 'sh601577'],
  killNameRe: /黄金|长沙/,
  nanshan: { code: 'sh600219', shares: 500 },
  trigger: 0
};

const password = process.env.PAGE_PASSWORD;
if (!password) { console.error('FAIL：缺少 PAGE_PASSWORD'); process.exit(2); }
if (!existsSync(ENC)) { console.error('FAIL：找不到 data.enc'); process.exit(2); }

function decrypt(file, password) {
  const env = JSON.parse(readFileSync(file, 'utf8'));
  const all = Buffer.from(env.ct, 'base64');
  const key = pbkdf2Sync(password, Buffer.from(env.salt, 'base64'), 310000, 32, 'sha256');
  const d = createDecipheriv('aes-256-gcm', key, Buffer.from(env.iv, 'base64'));
  d.setAuthTag(all.subarray(all.length - 16));
  return Buffer.concat([d.update(all.subarray(0, all.length - 16)), d.final()]).toString('utf8');
}

let P;
try { P = JSON.parse(decrypt(ENC, password)); }
catch { console.error('FAIL：data.enc 解密失败（信封或口令不一致）'); process.exit(3); }

const a = P?.rows?.a || [];
const sg = P?.rows?.sg || [];
const signals = P?.signals || [];

let fails = 0;
const check = (name, ok, extra = '') => {
  if (!ok) fails++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
};

// ① a 段行数
check('① a 段恰好 6 行', a.length === EXPECT.aRows, `实际 ${a.length}`);

// ② 必含农行与 300ETF
const codes = new Set(a.map((r) => String(r.code)));
const missing = EXPECT.mustHave.filter((c) => !codes.has(c));
check('② 含农业银行 601288 与 300ETF 510300', missing.length === 0, missing.length ? `缺 ${missing.join(',')}` : '');

// ③ 黄金 / 长沙 残留 = 0
const dead = a.filter((r) => EXPECT.killCodes.includes(String(r.code)) || EXPECT.killNameRe.test(String(r.name || '')));
check('③ 黄金/长沙 残留 0', dead.length === 0, `残留 ${dead.length} 行`);

// ④ 南山 500 股
const ns = a.find((r) => String(r.code) === EXPECT.nanshan.code);
check('④ 南山铝业 500 股', !!ns && Number(ns.shares) === EXPECT.nanshan.shares, ns ? `实际 ${ns.shares}` : '缺失');

// ⑤ 总市值口径
const v = Number(P?.totals?.a?.value);
check('⑤ 总市值 = 18227.50（12-09 收盘口径）', isFinite(v) && Math.abs(v - EXPECT.aValue) <= EXPECT.tol, isFinite(v) ? `差 ${(v - EXPECT.aValue).toFixed(2)}` : '无 totals.a.value');

// ⑥ trigger 数
const trig = signals.filter((s) => s && s.level === 'trigger');
check('⑥ trigger 数 = 0', trig.length === EXPECT.trigger, `实际 ${trig.length}`);

// ⑦ SG 段行数（不打印内容）
check('⑦ sg 段 6 行', sg.length === EXPECT.sgRows, `实际 ${sg.length}`);

// ⑧ 行情新鲜度：beat 必须是最近 30 分钟内的
const beat = new Date(P?.beat || 0).getTime();
const ageMin = (Date.now() - beat) / 60000;
check('⑧ beat 在 30 分钟内', isFinite(ageMin) && ageMin >= 0 && ageMin <= 30, `实际 ${isFinite(ageMin) ? ageMin.toFixed(1) + ' 分钟前' : '无'}`);

console.log(fails === 0 ? '\nRESULT: PASS（8/8）' : `\nRESULT: FAIL（${fails} 项不成立）`);
process.exit(fails === 0 ? 0 : 1);
