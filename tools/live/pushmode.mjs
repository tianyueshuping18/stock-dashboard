// pushmode.mjs — 推送内容的隐私模式
// signal（默认）：只写信号，隐藏股数/成本/盈亏/金额；价格是公开信息，保留
// full：原样输出
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = dirname(fileURLToPath(import.meta.url));
const MODE_F = join(DIR, '.push_mode');

export const MODE = (() => {
  try {
    return existsSync(MODE_F) ? readFileSync(MODE_F, 'utf8').trim() : 'signal';
  } catch {
    return 'signal';
  }
})();

const RULES = [
  [/\d[\d,]*(\.\d+)?\s*股/g, '[股数已隐藏]'],
  [/(成本|均价)\s*[:：]?\s*[\d.]+/g, '$1 [已隐藏]'],
  [/浮动\s*[−+\-]?[\d,]+(\.\d+)?/g, '浮动 [已隐藏]'],
  [/(市值|盈亏|浮亏|浮盈)\s*[:：]?\s*[−+\-]?[\d,]+(\.\d+)?/g, '$1 [已隐藏]'],
  [/[−+\-]?\d[\d,]*(\.\d+)?\s*(元|新币|SGD|CNY|HKD|USD)/g, '[金额已隐藏]'],
  [/持有\s*\d[\d,]*/g, '持有 [已隐藏]'],
  [/(可提|现金|总资产|账户总资产)\s*[:：]?\s*[\d,]+(\.\d+)?/g, '$1 [已隐藏]']
];

export function scrub(text) {
  if (MODE !== 'signal') return text;
  let t = String(text);
  for (const [re, rep] of RULES) t = t.replace(re, rep);
  return t;
}
