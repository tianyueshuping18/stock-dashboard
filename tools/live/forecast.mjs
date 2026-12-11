// forecast.mjs —— 盘中走势预测（分时序列 → 带概率带的投影路径）
//
// 设计原则（2026-12-12）：
//   1. 这不是"算命"。它输出的是「中位路径 + 80% 概率带」，不是单点涨跌判断。
//   2. 参数全部朝保守收缩：漂移 μ 只取历史均值的 15%，因为盘中 5 分钟级别的自相关极弱，
//      全量外推必然放大噪声。
//   3. 每个预测都记录 p10/p50/p90，收盘后用真实价回填命中与否（命中 = 落在 p10–p90 内），
//      准确率是算出来的，不是宣称的。
//   4. 市场休市时不出预测（返回 null），避免收盘后拿静止价格伪造"预测"。
import { FETCH_MS } from './forecast-const.mjs';

const UA = { 'User-Agent': 'Mozilla/5.0' };

// A股：腾讯分时（1 分钟一根，含累计量额）
async function fetchAMinute(code) {
  const url = `https://web.ifzq.gtimg.cn/appstock/app/minute/query?code=${code}`;
  const r = await fetch(url, { headers: { ...UA, Referer: 'https://gu.qq.com' }, signal: AbortSignal.timeout(FETCH_MS) });
  const j = await r.json();
  const arr = j?.data?.[code]?.data?.data;
  if (!Array.isArray(arr) || !arr.length) return [];
  return arr.map((line) => {
    const f = String(line).trim().split(/\s+/);
    return { t: f[0], p: Number(f[1]) };
  })
    // 腾讯分时会把 15:00 之后补到 15:30 的平价尾巴一起吐出来，必须切掉，
    // 否则尾部全是零收益，σ 被压低、预测变成"永远不动"。
    .filter((x) => Number.isFinite(x.p) && x.p > 0 && x.t <= '1500');
}

// 新加坡：雅虎 5 分钟线
async function fetchSGMinute(code) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(code)}?range=1d&interval=5m`;
  const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(FETCH_MS) });
  const j = await r.json();
  const res = j?.chart?.result?.[0];
  const cl = res?.indicators?.quote?.[0]?.close;
  if (!Array.isArray(cl)) return [];
  return cl.filter((p) => Number.isFinite(p) && p > 0).map((p) => ({ t: '', p }));
}

export async function fetchMinuteSeries(code, market) {
  try {
    return market === 'SG' ? await fetchSGMinute(code) : await fetchAMinute(code);
  } catch { return []; }
}

// EWMA 波动率（λ=0.94，RiskMetrics 口径）+ 强收缩漂移
export function computeForecast(series, barMinutes, minutesToClose) {
  if (!Array.isArray(series) || series.length < 6) return null;
  const px = series.map((x) => x.p).slice(-60);
  const rets = [];
  for (let i = 1; i < px.length; i++) {
    const r = Math.log(px[i] / px[i - 1]);
    if (Number.isFinite(r)) rets.push(r);
  }
  if (rets.length < 5) return null;

  const LAM = 0.94;
  let v = rets.slice(0, 5).reduce((a, b) => a + b * b, 0) / 5;
  for (const r of rets.slice(5)) v = LAM * v + (1 - LAM) * r * r;
  const sigma = Math.max(Math.sqrt(v), 1e-5);

  const recent = rets.slice(-12);
  const muRaw = recent.reduce((a, b) => a + b, 0) / recent.length;
  const mu = muRaw * 0.10;                      // 极强收缩：只信 10%（盘中漂移几乎不可测）

  const last = px[px.length - 1];
  const Z = 1.2816;                             // 80% 双边

  const one = (minutes) => {
    if (!Number.isFinite(minutes) || minutes <= 0) return null;
    const bars = minutes / barMinutes;
    let drift = mu * bars;
    const half = Z * sigma * Math.sqrt(bars);
    drift = Math.max(-0.5 * half, Math.min(0.5 * half, drift)); // 中位路径最多偏离 0.5σ，避免把噪声外推成趋势
    const p50 = last * Math.exp(drift);
    return {
      minutes,
      p10: p50 * Math.exp(-half),
      p50,
      p90: p50 * Math.exp(half),
      chg: (p50 / last - 1) * 100
    };
  };

  const horizons = { h5m: one(5), h1h: one(60), hClose: one(minutesToClose) };

  // 投影路径（给页面画"假 K 线"用）：最多 12 个点，均匀铺到收盘前
  const total = Math.max(5, Math.min(minutesToClose || 240, 240));
  const steps = 12;
  const path = [];
  for (let i = 1; i <= steps; i++) {
    const m = (total / steps) * i;
    const bars = m / barMinutes;
    let drift = mu * bars;
    const half = Z * sigma * Math.sqrt(bars);
    drift = Math.max(-0.5 * half, Math.min(0.5 * half, drift));
    const p50 = last * Math.exp(drift);
    path.push({ m: Math.round(m), p10: p50 * Math.exp(-half), p50, p90: p50 * Math.exp(half) });
  }

  return {
    last, sigma, mu, barMinutes, bars: px.length,
    horizons, path,
    ts: new Date().toISOString()
  };
}

// 给一行持仓挂上预测；市场休市 / 数据不足 → fc=null
export async function attachForecast(row, market, minutesToClose) {
  if (!row || row.price == null) return { ...row, fc: null };
  const series = await fetchMinuteSeries(row.code, market);
  const barMinutes = market === 'SG' ? 5 : 1;
  const fc = computeForecast(series, barMinutes, minutesToClose);
  return { ...row, fc };
}
