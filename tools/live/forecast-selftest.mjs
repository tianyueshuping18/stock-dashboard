// forecast-selftest.mjs —— 预测模块回归自检（可离线跑，不依赖持仓）
//
// 为什么要有：预测是唯一"没人看得出错"的模块——页面上一条漂亮的概率带，
// 哪怕 σ 算错、单位错、路径反了，也不会报错。所以给它一个能当场证伪的自检：
//   1. 真实行情源能取到分时序列（A股 1 分钟、新加坡 5 分钟）
//   2. p10 < p50 < p90，且随视野变宽单调变宽
//   3. 路径点数为 12、时间递增、每点带三档
//   4. 极端输入（数据不足 / 全平价）不抛异常，返回 null 或零宽带
//
// 用法：node tools/live/forecast-selftest.mjs
// 退出码 0 = 全通过；1 = 有断言不成立。
//
// 隐私：这里用大盘指数与公开蓝筹做样本，**不写任何持仓标的**，可以安全留在公开仓库。
import { fetchMinuteSeries, computeForecast } from './forecast.mjs';

const CASES = [
  { code: 'sh000001', market: 'CN', name: '上证指数', bar: 1, close: 240 },
  { code: 'sh600000', market: 'CN', name: '浦发银行', bar: 1, close: 180 },
  { code: 'D05.SI', market: 'SG', name: '星展银行', bar: 5, close: 120 }
];

let fails = 0;
const ok = (cond, msg) => { if (!cond) fails++; console.log(`${cond ? 'PASS' : 'FAIL'}  ${msg}`); };

console.log(`\n=== forecast 自检  ${new Date().toISOString()} ===\n`);

for (const c of CASES) {
  const s = await fetchMinuteSeries(c.code, c.market);
  ok(Array.isArray(s) && s.length >= 6, `${c.name}(${c.code}) 取到分时：${s.length} 根`);
  if (s.length < 6) continue;

  const f = computeForecast(s, c.bar, c.close);
  ok(!!f, `${c.name} 产出预测对象`);
  if (!f) continue;

  const h5 = f.horizons.h5m, h1 = f.horizons.h1h, hc = f.horizons.hClose;
  for (const [k, x] of [['5分钟', h5], ['1小时', h1], ['收盘前', hc]]) {
    if (!x) { ok(false, `${c.name} ${k} 档缺失`); continue; }
    ok(x.p10 < x.p50 && x.p50 < x.p90, `${c.name} ${k} p10<p50<p90（${x.p10.toFixed(3)} / ${x.p50.toFixed(3)} / ${x.p90.toFixed(3)}）`);
  }
  if (h5 && h1 && hc) {
    const w5 = h5.p90 / h5.p10, w1 = h1.p90 / h1.p10, wc = hc.p90 / hc.p10;
    ok(w5 <= w1 + 1e-9 && w1 <= wc + 1e-9, `${c.name} 带宽随视野单调变宽（${w5.toFixed(4)} ≤ ${w1.toFixed(4)} ≤ ${wc.toFixed(4)}）`);
    // 中位路径不许离现价太远（漂移上限 0.5σ 的设计约束）
    const drift5 = Math.abs(h5.p50 / f.last - 1);
    const band5 = Math.abs(h5.p90 / h5.p10 - 1);
    ok(drift5 <= band5, `${c.name} 5分钟中位偏离(${(drift5 * 100).toFixed(3)}%)不超过带宽(${(band5 * 100).toFixed(3)}%)`);
  }
  ok(Array.isArray(f.path) && f.path.length === 12, `${c.name} 路径 12 点`);
  ok(f.path.every((p, i) => i === 0 || p.m > f.path[i - 1].m), `${c.name} 路径时间递增`);
  ok(f.path.every((p) => p.p10 <= p.p50 && p.p50 <= p.p90), `${c.name} 路径每点 p10≤p50≤p90`);
}

// 边界：数据不足
ok(computeForecast([{ p: 1 }, { p: 2 }], 1, 100) === null, '数据不足返回 null');

// 边界：全平价序列（停牌/收盘后）→ σ 触底，不许抛异常、不许出 NaN
const flat = Array.from({ length: 30 }, () => ({ p: 10 }));
const ff = computeForecast(flat, 1, 60);
ok(!!ff && Number.isFinite(ff.horizons.h5m.p50), '全平价序列不产生 NaN');
// σ 有 1e-5 的地板（故意不设 0，否则带宽退化成一条线，页面画不出东西）
if (ff) {
  const w = ff.horizons.h5m.p90 / ff.horizons.h5m.p10 - 1;
  ok(w >= 0 && w < 1e-4, `σ 触底时带宽收敛到近零（${(w * 100).toFixed(5)}%，地板 1e-5 生效）`);
}

console.log(fails === 0 ? '\nRESULT: PASS\n' : `\nRESULT: FAIL（${fails} 项）\n`);
process.exit(fails === 0 ? 0 : 1);
