/**
 * S5b：L3 画像（「她记得的我们」）注入块 —— **纯读**，不写库、不改 profiles。
 *
 * 载体：`profiles` 表 `speaker_id='owner'` 的 `summary` 列（写入方只有 consolidate 的 runL3）。
 * 门槛：`meta['l3.lastAt'] > 0`（requireL3=true 时）——L3 真跑过之前恒返回空，保证合入即零效果。
 * 预算（D-1 = B 案）：正文 ≤300 码点 + 固定头尾 20 码点（头 8 + 尾 10 + 2 换行）= 整块 ≤320 码点。
 *   300 与写入侧 `L3_MAX_CHARS`（consolidate/blocks.js）同义 ⇒ 默认配置下本文件永远不进裁剪分支。
 * 切句：与写入侧 parseL3 同源（import `L3_SENTENCE_RE`），不在本文件另抄一份正则。
 * 去重：注入时把与事实卡可见行 / 长期偏好**逐字相同**的句子丢掉（≥12 字地板，避免 2–3 字短句误杀）；
 *   只影响注入视图，**不修改** `profiles.summary`（库里是事实源，注入是视图）。
 * 裁剪：只在人工改库 / l3.maxChars>300 时生效：按句倒序丢整句 → 只剩一句仍超则 grapheme 累加硬裁，
 *   保证不切开 ZWJ 家庭 emoji / 国旗，且结果 charLen(body) ≤ maxChars。
 * 记账（RT-47 MEDIUM-1）：裁剪丢字与去重丢字**分开**回填 stats ——
 *   dedupeDroppedChars = charLen(text) − charLen(joinedAfterDedupe)
 *   clipDroppedChars   = charLen(joinedAfterDedupe) − charLen(finalBody)
 *   日志/验收只认 `clipDroppedChars`（去重属于正常路径，不算"画像被裁"）。
 */
import { L3_SENTENCE_RE } from '../consolidate/blocks.js'

export const PROFILE_MAX_CHARS = 300
export const PROFILE_BLOCK_HEAD = '【她记得的我们】'
export const PROFILE_BLOCK_TAIL = '【她记得的我们结束】'
/** 固定头尾开销：头 8 + 尾 10 + 2 个换行 = 20 码点。 */
export const PROFILE_BLOCK_OVERHEAD = [...PROFILE_BLOCK_HEAD].length + [...PROFILE_BLOCK_TAIL].length + 2
/** 整块上限：正文 300 + 头尾 20 = 320 码点（总账 W2 账户记这个数）。 */
export const PROFILE_BLOCK_CAP = PROFILE_MAX_CHARS + PROFILE_BLOCK_OVERHEAD

/** 去重的地板：短于 12 码点的句子不参与「子串」命中（只参与逐字相等），防「主人/她/我们」被误杀。 */
const DEDUPE_MIN_CHARS = 12
const DEDUPE_PUNCT_RE = /[\s，。！？；：、\u201c\u201d\u2018\u2019（）()\-—…]/g

/** 码点长度：与 consolidate/blocks.js 的 charLen 同义（禁止用 .length 做 cap 判断）。 */
const charLen = (s) => [...String(s ?? '')].length
const norm = (s) => String(s ?? '').replace(DEDUPE_PUNCT_RE, '')

let segmenter = null
try {
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  }
} catch { segmenter = null }

/** grapheme 切分：Intl.Segmenter 优先，回退按码点（至少不切代理对）。 */
function graphemes(value) {
  const text = String(value ?? '')
  if (segmenter) {
    try { return Array.from(segmenter.segment(text), (part) => part.segment) } catch { /* 回退 */ }
  }
  return Array.from(text)
}

/** 归一化：折叠空白 → 去控制字符（U+0000–U+001F / U+007F） → trim。 */
function normalizeText(value) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim()
}

/** 与 parseL3 同一切句法（L3_SENTENCE_RE 是 lookbehind 切分，句末标点留在句子里）。 */
function splitSentences(text) {
  return String(text ?? '').split(L3_SENTENCE_RE).map((s) => s.trim()).filter(Boolean)
}

/** 该句是否与去重源某一行重（逐字相等；或 ≥12 码点且是某行的子串）。 */
function echoOf(sentence, normLines) {
  const ns = norm(sentence)
  if (!ns) return false
  const long = charLen(ns) >= DEDUPE_MIN_CHARS
  for (const nl of normLines) {
    if (ns === nl) return true
    if (long && nl.includes(ns)) return true
  }
  return false
}

/**
 * 超长正文裁剪（只在真实超限时调用；maxChars 按码点）：
 * a. 按句倒序丢整句，直到 ≤ maxChars；
 * b. 只剩一句仍超 ⇒ grapheme 累加 ≤ maxChars-1，末尾补 '…'（收敛且不切簇）。
 */
function clipBody(sentences, maxChars) {
  const kept = sentences.slice()
  while (kept.length > 1 && charLen(kept.join('')) > maxChars) kept.pop()
  let body = kept.join('')
  if (charLen(body) <= maxChars) return body
  const target = Math.max(0, maxChars - 1)
  const out = []
  let used = 0
  for (const g of graphemes(body)) {
    const w = charLen(g)
    if (used + w > target) break
    out.push(g)
    used += w
  }
  return out.join('') + '…'
}

/**
 * 构造 L3 画像注入块。
 *
 * @param {object} db sqlite 连接（只读使用）
 * @param {object} [opts]
 * @param {number} [opts.maxChars=300] 正文预算（码点）
 * @param {number} [opts.minChars=60] 正文下限：太短（没写出来）不占位
 * @param {boolean} [opts.requireL3=true] 要求 meta['l3.lastAt']>0（只上 L3 画像，不上旧日结版）
 * @param {boolean} [opts.legacy=false] true = 连旧日结画像也注入（跳过 l3.lastAt 门槛）
 * @param {string} [opts.dedupeText=''] 去重源（事实卡可见行 + 长期偏好块，由调用方取）
 * @param {object|null} [opts.log=null] 只用于读库失败时 warn
 * @param {object|null} [opts.stats=null] 回填对象（out-param）：bodyChars/blockChars/clipDroppedChars/dedupeDroppedChars/dedupeDroppedSentences
 * @returns {string} 注入块；空字符串 = 不注入
 */
export function buildProfileBlock(db, {
  maxChars = PROFILE_MAX_CHARS,
  minChars = 60,
  requireL3 = true,
  legacy = false,
  dedupeText = '',
  log = null,
  stats = null,
} = {}) {
  if (stats && typeof stats === 'object') {
    Object.assign(stats, {
      bodyChars: 0, blockChars: 0, dedupeDroppedChars: 0, clipDroppedChars: 0, dedupeDroppedSentences: 0,
    })
  }
  if (!db) return ''

  // 2) 读画像；5) l3.lastAt 门槛（读库失败一律当"没有"：绝不让整轮失败）
  let row = null
  let l3At = 0
  try {
    row = db.prepare("SELECT summary FROM profiles WHERE speaker_id='owner'").get() ?? null
    if (requireL3 && !legacy) l3At = Number(db.prepare("SELECT v FROM meta WHERE k='l3.lastAt'").get()?.v ?? 0) || 0
  } catch (e) {
    try { log?.warn?.(`画像读取失败：${e?.message ?? e}`) } catch {}
    return ''
  }

  // 3) 归一化；4) 空 → 不注入
  const text = normalizeText(row?.summary)
  if (!text) return ''
  // 5) 门槛：只有旧日结画像（无 l3.lastAt）时默认不注入
  if (requireL3 && !legacy && !(l3At > 0)) return ''
  // 6) 太短 = 没写出来，不占位
  const min = Number(minChars)
  if (Number.isFinite(min) && min > 0 && charLen(text) < min) return ''

  // 7) 与写入侧同源切句；8) 去掉与事实卡/偏好重复的句子
  const sentences = splitSentences(text)
  if (!sentences.length) return ''
  const normLines = String(dedupeText ?? '').split('\n').map((l) => norm(l)).filter(Boolean)
  const kept = []
  let dedupeDroppedSentences = 0
  for (const s of sentences) {
    if (echoOf(s, normLines)) { dedupeDroppedSentences += 1; continue }
    kept.push(s)
  }
  const joinedAfterDedupe = kept.join('')

  // 9) 裁剪 → 组块 → 回填 stats（裁剪丢字与去重丢字分开）
  if (!joinedAfterDedupe) {
    if (stats) Object.assign(stats, {
      dedupeDroppedChars: charLen(text), clipDroppedChars: 0, dedupeDroppedSentences,
    })
    return ''
  }
  const limit = Number(maxChars)
  const limitChars = Number.isFinite(limit) && limit > 0 ? limit : PROFILE_MAX_CHARS
  const body = charLen(joinedAfterDedupe) > limitChars ? clipBody(kept, limitChars) : joinedAfterDedupe
  const block = `${PROFILE_BLOCK_HEAD}\n${body}\n${PROFILE_BLOCK_TAIL}`
  if (stats) Object.assign(stats, {
    bodyChars: charLen(body),
    blockChars: charLen(block),
    dedupeDroppedChars: charLen(text) - charLen(joinedAfterDedupe),
    clipDroppedChars: charLen(joinedAfterDedupe) - charLen(body),
    dedupeDroppedSentences,
  })
  return block
}
