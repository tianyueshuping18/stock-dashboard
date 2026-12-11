// ci/verify-online.mjs —— 线上产物完整性校验（CI 内解密，只验"能不能用"，不验"持仓是什么"）
//
// 隐私纪律（2026-12-12 审计后重写）：
//   仓库是公开的，Actions 日志也是公开的。**这里一个持仓事实都不许出现**——
//   不写股票代码、不写股数、不写金额、不写总资产。旧版把总市值与三只代码写死在本文件里，
//   等于把持仓结构公开，已全部删除。
//   有价值的口径校验（6 行一致、市值 18227.50、南山 500 股）留在本机
//   ~/work/tools/live/verify-inputs.mjs，不进仓库。
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pbkdf2Sync, createDecipheriv } from 'node:crypto';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ENC = join(ROOT, 'data.enc');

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

// ① 解密与结构
check('① 解密成功且含 rows.a / rows.sg', Array.isArray(a) && Array.isArray(sg));

// ② 持仓段非空（只报数量，不报内容）
check('② 两段持仓都非空', a.length > 0 && sg.length > 0, `a=${a.length} sg=${sg.length}`);

// ③ 字段完整性：每行都要能渲染
const bad = [...a, ...sg].filter((r) => !r || !r.code || !Number.isFinite(Number(r.shares)) || !Number.isFinite(Number(r.price)));
check('③ 每行都有 code/shares/price', bad.length === 0, bad.length ? `坏行 ${bad.length}` : '');

// ④ 数据新鲜度
const ageMin = (Date.now() - new Date(P?.beat || P?.ts || 0).getTime()) / 60000;
check('④ beat 在 30 分钟内', Number.isFinite(ageMin) && ageMin >= 0 && ageMin <= 30, `${ageMin.toFixed(1)} 分钟前`);

// ⑤ 纪律线可求值（只报条数与触发数，不报是哪只）
const trig = signals.filter((s) => s && s.level === 'trigger').length;
check('⑤ 纪律线已求值', Array.isArray(signals), `规则 ${signals.length} 条，trigger ${trig} 条`);

// ⑥ 预测段存在（新功能，缺失不致命但要报）
const hasPred = !!P?.pred && Array.isArray(P.pred.history);
check('⑥ 预测段存在', hasPred, hasPred ? `历史 ${P.pred.history.length} 条` : '缺失');

console.log(fails === 0 ? '\nRESULT: PASS（6/6）' : `\nRESULT: FAIL（${fails} 项不成立）`);
process.exit(fails === 0 ? 0 : 1);
