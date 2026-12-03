// push-gate.mjs —— ntfy 推送闸门 v2：额度硬顶 + 内容去重 + 分级
//
// 背景（2026-12-03，YG）：
//   ntfy.sh 免费版每个 visitor 每 24 小时只有 250 条消息额度
//   （撞墙时的报错是 {"code":42908,"http":429,"error":"limit reached: daily message quota reached"}）。
//   此前的结构缺陷：analyze.mjs / major.mjs / news.mjs 各自直连 ntfy.sh，完全绕过闸门；
//   而 notify-loop.ps1 每 60 秒就轮流跑这四个脚本一次。于是一天能把 250 条烧光，
//   真正重要的结论反而发不出去。
//
// 现在的规则：
//   noise     —— 一律不发（已收到 / 已派单 / 进度 / 例行确认）
//   progress  —— 只有显式 force 才发（默认丢弃）
//   important —— used < 200 才发；同指纹 3 小时内不重复
//   critical  —— used < 250 仍发；不参与去重（出事了必须喊得出来）
//
// 外加一层持仓白名单（2026-12-03，见文件下半部分的 checkOutbound）：
//   持仓 ∪ watchlist(armed) 才放行；realized（已清仓）一律拒。
//
// 用法：
//   import { allow, noteSent, noteBlocked, makeFp, dupBlocked, markFp, quota,
//            isPushable, checkOutbound, describePolicy } from './push-gate.mjs'
//   const gate = checkOutbound({ title, message, codes: [code] })
//   if (!gate.ok) return                       // 清仓股/编码坏了，不出站
//   if (!allow('important')) return
//   const fp = makeFp(title, text)
//   if (dupBlocked(fp, 'important')) return
//   ... 真正 POST 成功 ...
//   noteSent('important'); markFp(fp)
//   ... 收到 429 ...
//   noteBlocked(retryAfterSec)
import { readFileSync, writeFileSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

const DIR = dirname(fileURLToPath(import.meta.url))
const STATE = join(DIR, '.ntfy_quota.json')
// 测试时可用环境变量指向别的持仓文件；生产就是同目录的 portfolio.json。
const PF_PATH = process.env.DSH_PUSH_PORTFOLIO || join(DIR, 'portfolio.json')

export const DAILY_CAP = 250                          // ntfy 免费版硬顶
export const SOFT_CAP = 200                           // 到 200 只留 critical
export const DEDUP_WINDOW_MS = 3 * 60 * 60 * 1000     // 同内容 3 小时内不重复

const LEVELS = new Set(['noise', 'progress', 'important', 'critical'])

const today = () => {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function load() {
  let s = null
  try { s = JSON.parse(readFileSync(STATE, 'utf8')) } catch { s = null }
  if (!s || s.day !== today()) s = { day: today(), used: 0, resetAt: 0, blocked: 0, fp: {} }
  if (!s.fp) s.fp = {}
  return s
}

function save(s) {
  try { writeFileSync(STATE, JSON.stringify(s), 'utf8') } catch { }
}

/** 这个级别现在放不放行。force=true 只在 YG 显式要求时用（progress 也要发）。 */
export function allow(level = 'important', opts = {}) {
  const lv = LEVELS.has(level) ? level : 'important'
  if (lv === 'noise') return false
  if (lv === 'progress' && !opts.force) return false
  const s = load()
  if (s.used >= DAILY_CAP) return false
  if (s.used >= SOFT_CAP) return lv === 'critical'
  return true
}

/** 内容指纹：同一条消息（标题 + 正文前 160 字）算同一个。 */
export function makeFp(title, text) {
  return createHash('sha1')
    .update(String(title) + '|' + String(text || '').slice(0, 160))
    .digest('hex')
    .slice(0, 12)
}

/** 指纹在窗口内已经发过 → 不再发。critical 不参与去重。 */
export function dupBlocked(fp, level = 'important', windowMs = 0) {
  if (!fp) return false
  if (level === 'critical') return false
  const s = load()
  const t = s.fp[fp]
  const w = windowMs > 0 ? windowMs : DEDUP_WINDOW_MS
  return !!(t && Date.now() - t < w)
}

export function markFp(fp) {
  if (!fp) return
  const s = load()
  s.fp[fp] = Date.now()
  const cut = Date.now() - 24 * 3600 * 1000
  for (const [k, v] of Object.entries(s.fp)) if (!(v > cut)) delete s.fp[k]
  save(s)
}

/** 真的发出去之后记账。 */
export function noteSent(level = 'important', n = 1) {
  const s = load()
  s.used += n
  s.lastLevel = level
  s.lastAt = Date.now()
  save(s)
  return s.used
}

/** 收到 429：把计数拉满，并按 retry-after 记住什么时候能恢复。 */
export function noteBlocked(retryAfterSec = 0) {
  const s = load()
  s.used = DAILY_CAP
  s.blocked += 1
  s.resetAt = Date.now() + Math.max(0, Number(retryAfterSec) || 0) * 1000
  save(s)
  return s
}

/** 当前账面（给面板/排查用）。 */
export function quota() {
  const s = load()
  return { ...s, softCap: SOFT_CAP, dailyCap: DAILY_CAP, fpCount: Object.keys(s.fp || {}).length }
}

// ═══════════════════════════════════════════════════════════════════
// 持仓白名单闸门（2026-12-03，YG 定的规则）
//
// 三层状态，各管各的：
//   持仓      portfolio.a / sg（shares > 0）   → 纪律线、接近线、异动、简报，可推
//   已清仓    portfolio.realized（含 shares=0） → 一个字都不推
//   重新关注  portfolio.watchlist              → 只有 armed:true 且到价才推「可买入」
//
// 硬性规则：realized 里的标的，任何出站链路都不得推送，除非它在 watchlist 里
// 且 armed:true。这里把判断收成唯一实现，notify.mjs / ntfy.mjs（phone、--say、
// 授权闸门、宿主守卫、relay、mem-guard 全走它）都必须先过 checkOutbound()。
// ═══════════════════════════════════════════════════════════════════

const normCode = (c) => String(c == null ? '' : c).trim().toLowerCase()

let pfCache = { mtime: -1, policy: null }

/**
 * 读 portfolio.json 得到推送策略（按 mtime 缓存，文件一改立刻生效）。
 * 返回 { held:Set, armed:Set, cleared:Set, clearedList:[{code,name}], watchlist:[] }
 */
export function portfolioPolicy() {
  let mtime = -1
  try { mtime = statSync(PF_PATH).mtimeMs } catch { /* 没有持仓文件就按空处理 */ }
  if (pfCache.policy && pfCache.mtime === mtime) return pfCache.policy

  const held = new Set()
  const cleared = new Set()
  const clearedList = []
  const watchlist = []
  let pf = {}
  try { pf = JSON.parse(readFileSync(PF_PATH, 'utf8')) } catch { pf = {} }

  for (const side of ['a', 'sg']) {
    for (const it of pf[side] || []) {
      if (!it || !it.code) continue
      const code = normCode(it.code)
      if (Number(it.shares) > 0) held.add(code)
      else {
        // 股数 0 = 已清仓，哪怕记录还留在 a/sg 里
        cleared.add(code)
        clearedList.push({ code, name: it.name || '' })
      }
    }
  }

  const rz = pf.realized || {}
  const addCleared = (x) => {
    if (!x || !x.code) return
    const code = normCode(x.code)
    if (!cleared.has(code)) { cleared.add(code); clearedList.push({ code, name: x.name || '' }) }
  }
  addCleared(rz.last)
  for (const x of Array.isArray(rz.list) ? rz.list : []) addCleared(x)
  for (const x of Array.isArray(rz.items) ? rz.items : []) addCleared(x)

  // 真正持仓的代码不算「已清仓」（同一标的可能先清仓后重新买入）
  for (const code of [...cleared]) if (held.has(code)) cleared.delete(code)
  const clearedList2 = clearedList.filter((x) => cleared.has(x.code))

  const armed = new Set()
  for (const w of Array.isArray(pf.watchlist) ? pf.watchlist : []) {
    if (!w || !w.code) continue
    watchlist.push(w)
    if (w.armed === true) armed.add(normCode(w.code))
  }

  pfCache = { mtime, policy: { held, armed, cleared, clearedList: clearedList2, watchlist } }
  return pfCache.policy
}

/** 'held' | 'watch-armed' | 'cleared' | 'unknown' */
export function classifyCode(code) {
  const c = normCode(code)
  if (!c) return 'unknown'
  const p = portfolioPolicy()
  if (p.held.has(c)) return 'held'
  if (p.armed.has(c)) return 'watch-armed'
  if (p.cleared.has(c)) return 'cleared'
  return 'unknown'
}

/** 只有「持仓 ∪ watchlist(armed)」放行；realized 一律拒。 */
export function isPushable(code) {
  const k = classifyCode(code)
  return k === 'held' || k === 'watch-armed'
}

/**
 * 出站文本编码体检。
 * 返回 '' 表示干净；否则返回人话原因。
 *
 * 2026-12-03 18:27 那条「?????? � ?????」根因：调用方用 PowerShell 5.1
 * Invoke-RestMethod 把中文塞进 JSON body（PS 5.1 默认按 ISO-8859-1/ANSI 序列化），
 * 每个中文字在源头就被替换成 '?'，服务端收到的是不可逆的垃圾。所以出站文本必须
 * 先自检：含 U+FFFD，或整段几乎全是 '?' 且没有汉字，就拒绝发送。
 */
export function encodingProblem(text) {
  const t = String(text == null ? '' : text)
  if (!t) return ''
  if (t.includes('\uFFFD')) return '含 U+FFFD 替换字符（源头编码已损坏）'
  // 按行判断：标题是正常中文时，不能因为标题有汉字就放过一整行 '?' 的正文。
  for (const line of t.split(/\r?\n/)) {
    const q = (line.match(/\?/g) || []).length
    if (q >= 4 && q / line.length >= 0.3 && !/[\u4e00-\u9fff]/.test(line)) {
      return `这一行出现 ${q} 个 '?'（占 ${(q / line.length * 100).toFixed(0)}%），疑似 ANSI/GBK 转码`
    }
  }
  return ''
}

const SIGNALISH = /触发|纪律线|接近纪律线|到价可买|可买入|买入价|现价|止损|减仓|清仓|加仓/

/**
 * 所有出站统一入口。
 *   title/message —— 要发的内容
 *   codes         —— 这条推送对应的标的代码（自动信号必须传；回复类可以不传）
 *   purpose       —— 'signal'（默认，自动信号，文本里出现清仓股名也拦）
 *                    'reply'（人问人答，允许提到清仓股，只做编码与代码检查）
 *                    'receipt'（来件回执，同 reply）
 * 返回 { ok, reason?, code?, detail?, policy }
 */
export function checkOutbound({ title = '', message = '', codes = [], purpose = 'signal' } = {}) {
  const text = `${title}\n${message}`
  const enc = encodingProblem(text)
  if (enc) {
    return { ok: false, reason: 'encoding', detail: enc, policy: portfolioPolicy() }
  }

  const pol = portfolioPolicy()

  // 1) 明确声明了代码：代码本身必须可推（持仓 or armed watchlist）
  for (const raw of Array.isArray(codes) ? codes : [codes]) {
    const c = normCode(raw)
    if (!c) continue
    const kind = classifyCode(c)
    if (kind === 'cleared') {
      return { ok: false, reason: 'cleared', code: c, detail: '已清仓标的：只有 watchlist 且 armed:true 才放行', policy: pol }
    }
    if (kind === 'unknown') {
      return { ok: false, reason: 'unknown', code: c, detail: '既不在持仓也不在 armed watchlist', policy: pol }
    }
  }

  // 2) 自动信号类：正文出现「已清仓标的」的名字/代码就拦（防止调用方漏传 codes）
  if (purpose === 'signal' && SIGNALISH.test(text)) {
    const lower = text.toLowerCase()
    for (const it of pol.clearedList) {
      if (pol.armed.has(it.code)) continue
      const hitCode = it.code && lower.includes(it.code)
      const hitName = it.name && it.name.length >= 2 && text.includes(it.name)
      if (hitCode || hitName) {
        return {
          ok: false, reason: 'cleared-text', code: it.code,
          detail: `正文提到已清仓的 ${it.name || it.code}（信号类推送一律不出）`, policy: pol
        }
      }
    }
  }

  return { ok: true, policy: pol }
}

/** 给排查/自检看的一行摘要。 */
export function describePolicy() {
  const p = portfolioPolicy()
  return {
    held: [...p.held],
    cleared: p.clearedList.map((x) => x.name || x.code),
    armed: [...p.armed],
    watchlist: p.watchlist.map((w) => ({ code: w.code, name: w.name, armed: !!w.armed, buyBelow: w.buyBelow ?? null }))
  }
}
