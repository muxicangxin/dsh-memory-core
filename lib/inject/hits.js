/** P5：本轮相关记忆块（pre-step 注入）
 *
 * 按 id 去重（注入器回传 `injectedIds`）：去重不依赖文本相似度 —— ASCII 密集文本的 bigram 比值
 * 实测 0.7059 < 0.8，文本去重会漏；文本 overlaps 只保留给「与常驻块事实卡」的跨块兜底。
 * 注：同一 hits 数组内的重复 id（含 `'1'` 与 `1` 混用）也会被去重，这是函数级预期（F3）；
 * 生产 `recall()` 返回唯一数值 id，只有跨通道（remembered / hint）重复才必须传 `injectedIds`。
 *
 * 来源: dsh-prime-memory@0.27.5（只借思路，未拷贝代码）
 *       路径: dist/hooks/skill-recall.js（TurnInjectGate / 注入去重）
 *       许可: MIT（LICENSE 1070B / sha256 前16 936deca2ff5619e5）
 */
import { NOTICE_SOURCE_KIND } from './notice.js'
const HEAD = '【记忆·本轮相关】'
const TAIL = '【本轮相关结束】'
const MAX_CHARS = 200
const MAX_ITEMS = 3
const MIN_SCORE = 0.55
const GAP_MS = 24 * 3600 * 1000
const FALLBACK_TURNS = 5

/* ── S6-2：命中排序的 kind tie-break ────────────────────────────────────────
 * 相关度差 |Δ| ≤ 0.05 视作同一档；档内按 kind 优先级：relation/preference/episode
 * （关系与共同经历优先）> fact > skill/todo（做法与待办最后）。
 * 差 > 0.05 完全按相关度，不动。 */
export const KIND_TIE_EPS = 0.05
export const KIND_PRIORITY = Object.freeze({
  relation: 0, preference: 0, episode: 0,
  fact: 1,
  skill: 2, todo: 2,
})
const kindRank = (kind) => (KIND_PRIORITY[String(kind ?? '')] ?? 1)

/* ── S6-3：新房间前 3 轮只放行不加字 ────────────────────────────────────────
 * turn <= 3 时会话上限 10 次/2000 字放宽到 20 次/3000 字；maxChars 不变。 */
const EARLY_TURN_LIMIT = 3
const SESSION_INJECT_LIMIT = 10
const SESSION_CHARS_LIMIT = 2000
const EARLY_INJECT_LIMIT = 20
const EARLY_CHARS_LIMIT = 3000

/* ── S6-5：模糊指代的 query 增强（只放大 query，不新增 recall 调用）──────────
 * 命中这些说法时，把用户消息聚合上限 3 条/160 字放宽到 5 条/220 字（总预算 600 不变），
 * 让「继续上次那个事」这类指代能带出更多上文。 */
export const FUZZY_RECALL_PATTERNS = Object.freeze([
  /继续上次/,
  /那个事/,
  /你之前答应/,
  /我们说过/,
  /还记得吗/,
  /上次聊/,
])
export const FUZZY_MAX_USERS = 5
export const FUZZY_USER_CHARS = 220

export function isFuzzyRecall(text) {
  const s = String(text ?? '')
  return FUZZY_RECALL_PATTERNS.some((re) => re.test(s))
}

/**
 * S6-2：先按相关度降序（保留原顺序做稳定 tie），再把「与档首差 ≤0.05」的连续段
 * 按 kind 优先级重排。用分段而不是 pairwise 比较器，避免 ±0.05 关系不传递产生环。
 */
export function orderHitsForInjection(hits) {
  const list = (Array.isArray(hits) ? hits : []).slice()
  list.sort((a, b) => relevanceOf(b) - relevanceOf(a))
  const out = []
  for (let i = 0; i < list.length;) {
    const anchor = relevanceOf(list[i])
    let j = i + 1
    while (j < list.length && anchor - relevanceOf(list[j]) <= KIND_TIE_EPS + 1e-9) j++
    const band = list.slice(i, j)
    band.sort((a, b) => kindRank(a?.kind) - kindRank(b?.kind))
    out.push(...band)
    i = j
  }
  return out
}

/** 只从本轮自动注入通道排除由 dy-preference 常驻管理的长期偏好。 */
export function filterPersistentPreferenceHits(hits) {
  return (Array.isArray(hits) ? hits : []).filter((hit) => {
    if (hit?.kind !== 'preference') return true;
    let meta = hit?.meta;
    if (typeof meta === 'string') {
      try { meta = JSON.parse(meta || '{}'); } catch { return true; }
    }
    if (!meta || typeof meta !== 'object') return true;
    return !(meta.persist === true && meta.persistence === 'long_term');
  });
}

export function relevanceOf(hit) {
  const s = hit?.scores ?? {}
  return Math.max(Number(s.keyword ?? 0), Number(s.semantic ?? 0), Number(s.graph ?? 0))
}

function bigramsOf(s) {
  const out = new Set()
  const t = String(s ?? '').replace(/[^\u4e00-\u9fff]/g, '')
  for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2))
  return out
}

export function overlaps(a, b) {
  const x = String(a ?? ''), y = String(b ?? '')
  if (!x || !y) return false
  if (x.includes(y) || y.includes(x)) return true
  const A = bigramsOf(x), B = bigramsOf(y)
  if (!A.size || !B.size) return false
  let hit = 0
  for (const g of A) if (B.has(g)) hit++
  return hit / Math.max(A.size, B.size) >= 0.8
}

/** 命中 → 块；与常驻块按文本去重、命中之间与已注入集合按 id 去重，空则 '' */
const idKey = (value) => (value === null || value === undefined ? '' : String(value))
const hitId = (hit) => idKey(hit?.id)

function idSetOf(injectedIds) {
  const set = new Set()
  const list = injectedIds instanceof Set ? injectedIds : (Array.isArray(injectedIds) ? injectedIds : [])
  for (const v of list) { const k = idKey(v); if (k) set.add(k) }
  return set
}

/**
 * 命中 → `{block, injectedIds}`。
 * - `injectedIds` 入参：其它通道（remembered / hint）已注入的 id，按 id 跳过——**不依赖文本 overlaps**
 *   （ASCII 密集文本的 bigram 比值实测 0.7059 < 0.8，文本去重会漏）。
 * - `injectedIds` 返回：入参 ∪ 本块实际注入的 id，供下一通道/下一轮继续去重。
 */
export function buildHits(hits, { stableText = '', maxItems = MAX_ITEMS, maxChars = MAX_CHARS, minScore = MIN_SCORE, injectedIds = [], kindTieBreak = true } = {}) {
  const used = idSetOf(injectedIds)
  const picked = []
  const pickedIds = []
  const ordered = kindTieBreak ? orderHitsForInjection(hits) : (hits ?? [])
  for (const h of ordered) {
    if (picked.length >= maxItems) break
    if (relevanceOf(h) < minScore) continue
    const id = hitId(h)
    if (id && (used.has(id) || pickedIds.includes(id))) continue
    const stableLines = String(stableText ?? '').split('\n').map((x) => x.trim()).filter(Boolean)
    if (stableLines.some((line) => overlaps(h.text, line))) continue
    const line = `- [${h.kind}] ${String(h.text).slice(0, 60)}`
    // S6-1：按 [HEAD, ...picked, line, TAIL].join('\n') 的真实长度判断预算，
    // 不再用固定 +2 估算（会随 picked 条数把换行算少）。
    if ([HEAD, ...picked, line, TAIL].join('\n').length > maxChars) break
    picked.push(line)
    if (id) pickedIds.push(id)
  }
  const block = picked.length ? [HEAD, ...picked, TAIL].join('\n') : ''
  return { block, injectedIds: [...used, ...pickedIds] }
}

export function buildHitsBlock(hits, opts = {}) {
  return buildHits(hits, opts).block
}

/** 抽一条消息的纯文本（content 数组里的 text 块）。 */
export function messageText(message) {
  const c = message?.content
  if (Array.isArray(c)) return c.filter((x) => x && x.type === 'text' && x.text).map((x) => x.text).join(' ').trim()
  return String(c ?? '').trim()
}

const EXCLUDED_QUERY_SOURCES = new Set(['runtime-context', NOTICE_SOURCE_KIND, 'time-context', 'handoff-note'])
const EXCLUDED_QUERY_PREFIX = /^(?:Current runtime context|【记忆·|【本轮相关|【相关原话|【上次聊到)/u

/**
 * 本轮命中 query：最多汇总最近 3 条真实用户消息，再附最近一条 assistant 文本。
 * S6-5：命中模糊指代（FUZZY_RECALL_PATTERNS）时只把用户消息上限放宽到 5 条/220 字
 * （总预算 maxChars 600 不变）；不额外调用 recall。
 * @returns {{user:string,self:string,query:string,fuzzy:boolean}}
 */
export function buildHitQuery(messages, {
  includeSelf = true, maxUsers = 3, userChars = 160,
  maxSelfChars = 150, maxChars = 600, fuzzyRecall = true,
} = {}) {
  const list = Array.isArray(messages) ? messages : []
  const baseUsers = Math.max(0, Number(maxUsers) || 0)
  const baseChars = Math.max(0, Number(userChars) || 0)
  // 先按两套上限里更宽的那个收集候选（纯遍历，不新增 recall），再按是否模糊指代决定取舍。
  const scanUsers = Math.max(baseUsers, FUZZY_MAX_USERS)
  const scanChars = Math.max(baseChars, FUZZY_USER_CHARS)
  const candidates = []
  for (let i = list.length - 1; i >= 0 && candidates.length < scanUsers; i--) {
    const msg = list[i] ?? {}
    const kind = String(msg?.source?.kind ?? '')
    if (EXCLUDED_QUERY_SOURCES.has(kind)) continue
    if (!(msg.role === 'user' || kind === 'user' || kind === 'channel-inbound')) continue
    const value = messageText(msg)
    if (!value || EXCLUDED_QUERY_PREFIX.test(value)) continue
    candidates.push({ text: value, fuzzy: isFuzzyRecall(value) })
  }
  const fuzzy = fuzzyRecall === true && candidates.some((c) => c.fuzzy)
  const takeUsers = fuzzy ? Math.max(baseUsers, FUZZY_MAX_USERS) : baseUsers
  const takeChars = fuzzy ? Math.max(baseChars, FUZZY_USER_CHARS) : baseChars
  const users = candidates.slice(0, takeUsers).map((c) => c.text.slice(0, takeChars))
  let user = users.reverse().filter(Boolean).join('\n')
  let self = ''
  if (includeSelf && users.length) {
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i]?.role !== 'assistant') continue
      const value = messageText(list[i])
      if (!value || EXCLUDED_QUERY_PREFIX.test(value)) continue
      self = value.slice(0, Math.max(0, Number(maxSelfChars) || 0))
      break
    }
  }
  const budget = Math.max(0, Number(maxChars) || 0)
  user = user.slice(0, budget)
  const remaining = Math.max(0, budget - user.length - (user && self ? 1 : 0))
  self = self.slice(0, remaining)
  return { user, self, query: [user, self].filter(Boolean).join('\n').trim(), fuzzy }
}

/** query CJK bigram 命中率；分母为 query 的去重 bigram 数。 */
export function keywordOverlapRatio(query, text) {
  const q = bigramsOf(query)
  if (!q.size) return 0
  const t = bigramsOf(text)
  let matched = 0
  for (const gram of q) if (t.has(gram)) matched++
  return matched / q.size
}

/** 仅供自动注入路径使用；工具 recall 不经过此过滤。 */
export function filterInjectionHits(hits, query, {
  minSemantic = 0.55, minKeywordOverlap = 0.35,
} = {}) {
  return (Array.isArray(hits) ? hits : []).filter((hit) => {
    const semantic = Number(hit?.scores?.semantic ?? 0)
    const overlap = keywordOverlapRatio(query, hit?.text)
    return semantic >= minSemantic || overlap >= minKeywordOverlap
  })
}

export function createHitState() { return new Map() }

/**
 * 刷新条件：首轮 / top1 提升 ≥0.15 / 新实体 / 每 5 轮兜底 / 集合变化
 * @returns {{inject:boolean, reason:string}}
 */
export function shouldInject(state, key, { hits, turn, entities = [], chars = 0, now = Date.now(), maxPerTurn = 0 }) {
  const st = state.get(key)
  const top1 = hits?.length ? relevanceOf(hits[0]) : 0
  const entityKey = [...new Set(entities)].sort().join(',')
  if (!st || now - st.at > GAP_MS || turn < st.turn) {
    if (!hits?.length) return { inject: false, reason: 'first-empty' }
    state.set(key, { turn, top1, entities: entityKey, at: now, injected: 1, turnInjected: 1, chars: Number(chars) || 0, exhausted: false })
    return { inject: true, reason: 'first' }
  }
  if (!hits?.length) return { inject: false, reason: 'no-hits' }
  const setChanged = entityKey !== st.entities
  const improved = top1 - st.top1 >= 0.15
  const newEntity = entityKey.split(',').some((e) => e && !st.entities.split(',').includes(e))
  const fallback = turn - st.turn >= FALLBACK_TURNS
  // S6-3：新房间前 3 轮「只放行不加字」——上限放宽到 20 次/3000 字；turn 4 起恢复 10 次/2000 字
  const early = Number(turn) <= EARLY_TURN_LIMIT
  const exhausted = st.exhausted
    || st.injected >= (early ? EARLY_INJECT_LIMIT : SESSION_INJECT_LIMIT)
    || st.chars >= (early ? EARLY_CHARS_LIMIT : SESSION_CHARS_LIMIT)
  let reason = improved ? 'top1' : newEntity ? 'new-entity' : fallback ? 'fallback' : 'set-changed'
  if (!setChanged && !improved && !newEntity && !fallback) return { inject: false, reason: 'same' }
  // 每一步都匹配时：同一轮内限制注入次数，避免工具循环里越注越多
  const turnInjected = st.turn === turn ? Number(st.turnInjected ?? 0) : 0
  if (maxPerTurn > 0 && turnInjected >= maxPerTurn) return { inject: false, reason: 'turn-cap' }
  // 会话上限：10 次或 2,000 字后，只允许「首轮」和「新实体」，兜底不再生效
  if (exhausted && reason !== 'new-entity') return { inject: false, reason: 'exhausted' }
  if (fallback && exhausted) return { inject: false, reason: 'exhausted' }
  state.set(key, { turn, top1, entities: entityKey, at: now, injected: (st.injected ?? 0) + 1, turnInjected: turnInjected + 1, chars: (st.chars ?? 0) + (Number(chars) || 0), exhausted })
  return { inject: true, reason }
}
