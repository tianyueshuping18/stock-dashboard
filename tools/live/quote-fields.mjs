// quote-fields.mjs —— 行情字段解析的唯一实现（生产 collector 与验证脚本共用）
//
// 2026-12-09 重建：原文件从未进过 git（历史被 "privacy: squash history" 压平过），
// 2026-12-04 起 stock-collect 云端腿因 ERR_MODULE_NOT_FOUND 全红。
// 本次**不是凭记忆抄**，字段位全部由 2026-12-09 16:1x 的实测响应反推：
//
//   curl -s 'https://qt.gtimg.cn/q=sh600000' | iconv -f GBK -t UTF-8
//   curl -s 'https://qt.gtimg.cn/q=sz000001' | iconv -f GBK -t UTF-8
//
// 两份响应各 88 段（f[0]..f[87]），同一字段位在两市语义一致。判据（数值特征）：
//
//   f[ 1] 名称        "浦发银行" / "平安银行"
//   f[ 2] 代码        "600000" / "000001"
//   f[ 3] 现价        10.32 / 12.08
//   f[ 4] 昨收        10.27 / 12.19   ← 交叉验证：Yahoo chartPreviousClose 同值
//   f[ 5] 今开        10.32 / 12.16
//   f[ 6] 成交量(手)   464737 / 1314087 ← 与 f[36] 完全相同；f[7]+f[8] 外盘+内盘 = f[6]
//   f[ 9..28] 买五档→卖五档（价/量交替，共 20 段）  ← 因为占 20 段，后面全部后移
//   f[29] 空串        ← 这一格是 2026-12-03 老注释错位一格的根源
//   f[30] 时间戳       "20261209161500"
//   f[31] 涨跌额       0.05 / -0.11
//   f[32] 涨跌幅%      0.49 / -0.90      ← 0.05/10.27=0.487%；-0.11/12.19=-0.902%，自洽
//   f[33] 最高        10.34 / 12.20
//   f[34] 最低        10.12 / 11.93
//   f[35] 价/量/额(元) "10.32/464737/477143022"  ← 额 477143022 元 = 47714.3 万元 = f[37]
//   f[36] 成交量(手)   464737 / 1314087  （与 f[6] 冗余）
//   f[37] 成交额(万元)  47714 / 158576   ← 与 f[35] 第三段 /1e4 一致
//   f[38] 换手率%      0.14 / 0.68       ← 46473700股 / 333.06亿股 = 0.1395%
//   f[39] 市盈率       6.64 / 5.39
//   f[41] 最高(重复)   10.34 / 12.20
//   f[42] 最低(重复)   10.12 / 11.93
//   f[43] 振幅%        2.14 / 2.21       ← (10.34-10.12)/10.27 = 2.142%，自洽
//   f[44] 流通市值(亿)  3437.16 / 2344.21
//   f[45] 总市值(亿)    3437.16 / 2344.23
//   f[47] 涨停价       11.30 (= 10.27*1.1)
//   f[48] 跌停价        9.24 (= 10.27*0.9)
//
// 结论：现价 3 / 昨收 4 / 今开 5 / 最高 33 / 最低 34 / 量 36 / 额 37 / 换手 38 / 振幅 43，
// 与 collector.mjs 里 2026-12-03 的注释完全一致（那行注释是对的，错的是我肉眼数串时漏了 f[29]）。

export const TENCENT_QUOTE_URL = 'https://qt.gtimg.cn/q=';

// 腾讯港股指数用 r_hk 前缀，但 collector 的 fetchIndexes() 按 '^HSI' 取值，
// 所以这里补一份别名，否则恒指会退回雅虎（实测报价比交易所旧约 15 分钟）。
const ALIAS = { r_hkHSI: '^HSI' };

const num = (v) => {
  if (v == null) return null;
  const s = String(v).trim();
  if (s === '' || s === '-') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
};

/** 振幅统一口径：(最高 - 最低) / 昨收 * 100。三件缺一就是 null，绝不猜。 */
export function amplitudeOf(high, low, prev) {
  const h = num(high), l = num(low), p = num(prev);
  if (h == null || l == null || p == null || p <= 0) return null;
  return ((h - l) / p) * 100;
}

/**
 * 解析腾讯行情响应（GBK 解码后的文本）。返回 { [symbol]: quote }，多个标的可一次请求。
 * quote = { code, name, price, prev, open, high, low, vol, amount, turnover, chgPct, amplitude, ts }
 * 单位：vol = 手，amount = 万元（腾讯原样，不换算），turnover = %。
 */
export function parseTencentQuotes(text) {
  const out = {};
  if (!text) return out;
  const re = /v_([A-Za-z0-9_^.]+)="([^"]*)"/g;
  let m;
  while ((m = re.exec(String(text))) !== null) {
    const sym = m[1];
    const f = m[2].split('~');
    // 少于 44 段说明不是行情（可能是错误提示），整条跳过
    if (f.length < 44) continue;
    const price = num(f[3]);
    const q = {
      code: f[2] || sym,
      name: (f[1] || '').trim(),
      price,
      prev: num(f[4]),
      open: num(f[5]),
      high: num(f[33]),
      low: num(f[34]),
      vol: num(f[36]) ?? num(f[6]),
      amount: num(f[37]),
      turnover: num(f[38]),
      chgPct: num(f[32]),
      ts: f[30] || null
    };
    q.amplitude = amplitudeOf(q.high, q.low, q.prev);
    out[sym] = q;
    if (ALIAS[sym]) out[ALIAS[sym]] = q;
  }
  return out;
}

/** Yahoo chart API：日线、当天。沪深/港股/新加坡/指数通用（^ 会被编码成 %5E）。 */
export function yahooChartUrl(code) {
  return `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(code)}?interval=1d&range=1d`;
}

/**
 * 从 Yahoo chart 的 meta 里取字段。
 *
 * 昨收：**只用 fulldayPrice - fulldayChange**，缺失才用同一快照的
 * regularMarketChangePercent 反推；都没有就 null。
 *
 * 为什么不用 chartPreviousClose：2026-12-09 实测（range=1d&interval=1d）
 *   000001.SS  chartPreviousClose=3600.62  而 fulldayPrice-fulldayChange=3639.594
 *              用前者算出 +0.96%，与同一 meta 的 regularMarketChangePercent=-0.124% 矛盾；
 *              用后者算出 -0.124%，自洽。
 *   ^HSI       chartPreviousClose=22351.90 而 fulldayPrice-fulldayChange=22552.780
 *              前者 +0.409%，后者 -0.485%，meta 自报 -0.485%。
 *   ^STI       chartPreviousClose=4940.43  与反推值相同（本例恰好对，不能当依据）。
 *   previousClose / regularMarketPreviousClose：三个标的本轮**都不返回**（undefined）。
 * 即：chartPreviousClose 会滞后一个交易日，用它等于静默换基准，±1.5% 的护栏就变成掷骰子。
 *
 * 注意：meta 里没有"今开"，所以 open 恒为 null —— 要今开得读 indicators.quote[0].open，
 * 而 collector 的 fetchSG() 只把 meta 传进来。不在这里假装有值。
 */
export function yahooFields(meta) {
  if (!meta || typeof meta !== 'object') return { price: null, prev: null, open: null, high: null, low: null, vol: null, amount: null, turnover: null, chgPct: null, amplitude: null };
  const m = meta;
  const price = num(m.regularMarketPrice) ?? num(m.fulldayPrice);
  let prev = null;
  const fp = num(m.fulldayPrice), fc = num(m.fulldayChange);
  if (fp != null && fc != null) prev = fp - fc;
  else if (price != null && num(m.regularMarketChangePercent) != null) {
    const pct = num(m.regularMarketChangePercent);
    if (pct > -100) prev = price / (1 + pct / 100);
  }
  const high = num(m.regularMarketDayHigh);
  const low = num(m.regularMarketDayLow);
  const q = {
    price,
    prev,
    open: null,
    high,
    low,
    vol: num(m.regularMarketVolume),   // 股，不是手（腾讯是手）
    amount: null,
    turnover: null,
    chgPct: price != null && prev != null && prev > 0 ? ((price - prev) / prev) * 100 : null
  };
  q.amplitude = amplitudeOf(high, low, prev);
  return q;
}
