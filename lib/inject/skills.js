/**
 * 做法（kind='skill'）触发匹配 / hint 渲染 / 频控 —— 纯模块，不接注入链路。
 *
 * 数据约定（复用 memories.meta，零 schema 变更）：
 *   meta = {
 *     triggers: ['host:<domain>', 'kw:<word>'],   // 登记表，host 按 label 边界、kw 必须 ≥2 个不同词命中
 *     title?: '标题', when?: '什么时候用', steps?: ['第一步', ...],
 *     verified_at?, ok_count?, fail_count?, suspect?, lastInjectedAt?
 *   }
 * 触发是确定性的（不做语义检索）：输入先正则取 URL/host，再与登记表比对。
 * 本模块只读 DB；频控只动进程内状态，`meta.lastInjectedAt` 由调用方经 `commitSkillInjection` 的 persist 回调写回。
 *
 * 频控两阶段（避免「试探即消耗额度」）：
 *   shouldInjectSkill(...)     只判定，不改 state/Map；
 *   commitSkillInjection(...)  真正发出后调用一次，才记 state/Map（并可写 meta 实现进程重启后的自愈）。
 *
 * 已知残余风险（R1，主控裁定接受 fail-open，本版不实现硬化）：
 *   ① 触发条件：设备时钟在一天内被**大幅回拨**（mid-day），已记的未来时间戳会被 clamp 到 now 并合并，
 *      使 24h「最多 2 次」上限可能被绕过；
 *   ② 残余风险仅限跨会话的 24h 档；**同一会话最多 1 次**由 `state.injected` 档兜底；
 *   ③ 后续可选硬化（本版不做）：`healSkillClock`（检测到回拨时 deny 一次并把合法 now 写回 meta，
 *      不占额度），或按日计数 `meta.injectDay`（{day,count}）替代单时间戳。
 *
 * 来源: dsh-prime-memory@0.27.5（只借思路，未拷贝代码）
 *       路径: dist/hooks/skill-recall.js（TurnInjectGate / hint-body 分层 / 注入去重）
 *       许可: MIT（LICENSE 1070B / sha256 前16 936deca2ff5619e5）
 */
import { touchAccess } from './access.js'
import { scopeWhere } from '../scope.js'

const DAY_MS = 24 * 3600 * 1000

/** 单条 hint / body 的字符上限（按 grapheme 计，emoji 不切半）。 */
export const SKILL_HINT_MAX_CHARS = 60
export const SKILL_BODY_MAX_CHARS = 400
/** 同一做法默认每轮最多 1 条、24h 内最多 2 次。 */
export const SKILL_HINT_PER_TURN = 1
export const SKILL_DAY_CAP = 2

/**
 * 泛词黑名单（登记校验用，**全等**判定，不做包含匹配）：
 * 例如 `短链` 被拒，但 `图文短链` 是合法登记词。实现侧可继续加词。
 */
export const GENERIC_TRIGGER_WORDS = Object.freeze([
  '抖音', '视频', '链接', '图文', '短链', '帮忙', '看看', '怎么', '读',
  '分享', '下载', '打开', '内容', '东西', '这个', '那个', '一下', '什么', '如何',
])

/** 单 label 就构成公共后缀的常见项（host 必须是真正的域名，不能只登记后缀）。 */
const PUBLIC_SUFFIXES = new Set([
  'com', 'net', 'org', 'edu', 'gov', 'mil', 'int', 'io', 'co', 'cn', 'uk', 'jp', 'de', 'fr',
  'ru', 'br', 'au', 'ca', 'us', 'hk', 'tw', 'sg', 'me', 'tv', 'cc', 'xyz', 'top', 'site',
  'online', 'shop', 'info', 'biz', 'app', 'dev', 'ai', 'cloud', 'pro', 'mobi', 'asia',
  'name', 'link', 'live', 'work', 'club', 'vip', 'fun', 'store', 'tech', 'wang', 'xin',
])
/** 「二级公共后缀」常见组合（co.uk 之类不能单独当域名登记）。 */
const PUBLIC_SUFFIX_PAIRS = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn',
  'com.hk', 'com.tw', 'com.sg', 'com.au', 'net.au', 'co.jp', 'co.kr', 'co.nz', 'com.br',
  'co.in', 'com.mx', 'com.tr', 'com.ru',
])

const URL_RE = /https?:\/\/[^\s，。！？；、）)】」"'<>]+/gi
const BARE_HOST_RE = /(?<![\w./-])((?:[a-z0-9-]+\.)+[a-z]{2,})(\/[^\s，。！？；、）)】」"'<>]*)?/gi
const TRIGGER_RE = /^(host|kw):(.*)$/i
const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/
const CJK_RE = /[\u4e00-\u9fff]/g
const CJK_TEST = /[\u4e00-\u9fff]/

const toText = (value) => String(value ?? '')

// grapheme 切分：优先 Intl.Segmenter；回退按 code point（至少不切代理对）
let graphemeSegmenter = null
try {
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  }
} catch { graphemeSegmenter = null }

function graphemes(value) {
  const text = toText(value)
  if (graphemeSegmenter) {
    try { return Array.from(graphemeSegmenter.segment(text), (part) => part.segment) } catch { /* 回退 */ }
  }
  return Array.from(text)
}

const graphemeLength = (value) => graphemes(value).length

function clipGraphemes(value, max) {
  const list = graphemes(value)
  const limit = Math.max(0, Math.floor(Number(max) || 0))
  return list.length <= limit ? list.join('') : list.slice(0, limit).join('')
}

/**
 * 从任意文本里提 URL 候选：带 scheme 的原样保留，裸域名补 `https://`。
 * 输出可能含同一 host 的多个候选，去重交给 `hostsOf`。
 */
export function urlCandidates(text) {
  const s = toText(text)
  const out = []
  const seen = new Set()
  const push = (value) => { if (value && !seen.has(value)) { seen.add(value); out.push(value) } }
  for (const m of s.match(URL_RE) ?? []) push(m)
  for (const m of s.match(BARE_HOST_RE) ?? []) push(`https://${m}`)
  return out
}

/** 文本里所有 URL 的小写 hostname（去重，解析失败静默跳过）。 */
export function hostsOf(text) {
  const out = []
  const seen = new Set()
  for (const candidate of urlCandidates(text)) {
    try {
      const host = new URL(candidate).hostname.toLowerCase()
      if (host && !seen.has(host)) { seen.add(host); out.push(host) }
    } catch { /* 非法 URL 直接吞掉，不阻断其它候选 */ }
  }
  return out
}

/**
 * host 是否落在 domain 内：按 DNS label 边界，`h === d || h.endsWith('.' + d)`。
 * `evilv.douyin.com` 不属于 `v.douyin.com`；`v.douyin.com.evil.com` 也不属于。
 */
export function hostMatches(host, domain) {
  const h = toText(host).trim().toLowerCase().replace(/\.$/, '')
  const d = toText(domain).trim().toLowerCase().replace(/^\.+|\.+$/g, '')
  if (!h || !d) return false
  return h === d || h.endsWith(`.${d}`)
}

/** meta 可能是对象、JSON 字符串、NULL 或脏串；统一转成对象或 null。 */
function metaObject(meta) {
  if (!meta) return null
  if (typeof meta === 'object') return meta
  try {
    const parsed = JSON.parse(toText(meta))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch { return null }
}

/**
 * 解析 `meta.triggers`（数组里是 `host:<domain>` / `kw:<word>`）。
 * 脏 JSON / NULL / 非数组 / 非字符串元素一律忽略，返回 `[]`，不抛。
 */
export function parseTriggers(meta) {
  const list = metaObject(meta)?.triggers
  if (!Array.isArray(list)) return []
  const out = []
  for (const raw of list) {
    const value = toText(raw).trim()
    const m = value.match(TRIGGER_RE)
    if (!m) continue
    const kind = m[1].toLowerCase()
    const body = m[2].trim()
    if (!body) continue
    out.push(`${kind}:${kind === 'host' ? body.toLowerCase() : body}`)
  }
  return out
}

const cjkCount = (value) => (toText(value).match(CJK_RE) ?? []).length

function isGenericWord(word) {
  const w = toText(word).trim().toLowerCase()
  if (!w) return false
  return GENERIC_TRIGGER_WORDS.some((generic) => generic.toLowerCase() === w)
}

function validKeyword(word) {
  const w = toText(word).trim()
  if (!w || isGenericWord(w)) return false
  if (CJK_TEST.test(w)) return cjkCount(w) >= 2
  return /^[a-z0-9][a-z0-9-]*$/i.test(w) && w.length >= 3
}

function normalizeHost(value) {
  const raw = toText(value).trim().toLowerCase().replace(/^https?:\/\//, '')
  return raw.split('/')[0].replace(/\.$/, '')
}

/**
 * host 登记校验：必须是「至少两个 label 的域名」。
 * - 拒绝单 label（`com`/`localhost`）与常见公共后缀/二级公共后缀；
 * - 拒绝 IPv4 字面量与带 `:` 的 IPv6；
 * - label 必须 `[a-z0-9-]`、不以 `-` 开头结尾、长度 1–63，整体 ≤253。
 * @returns {string} 空串 = 合法；否则为 error reason
 */
export function hostDomainError(value) {
  const host = normalizeHost(value)
  if (!host) return 'empty-host'
  if (host.length > 253) return 'host-too-long'
  if (host.includes(':') || IPV4_RE.test(host)) return 'ip-host'
  const labels = host.split('.')
  if (labels.length < 2) {
    return PUBLIC_SUFFIXES.has(host) ? 'public-suffix-host' : 'single-label-host'
  }
  if (labels.some((label) => !HOST_LABEL_RE.test(label))) return 'invalid-label'
  if (!/^[a-z]{2,63}$/.test(labels[labels.length - 1])) return 'invalid-label'
  if (labels.length === 2 && PUBLIC_SUFFIX_PAIRS.has(host)) return 'public-suffix-host'
  return ''
}

/**
 * 登记校验（写入侧用；本模块不写库）：
 * - 先按大小写不敏感**去重**（kws/hosts/triggers），重复词只算 1 个；
 * - `kw:` 词：CJK ≥2 或 ASCII 词长 ≥3；泛词黑名单**全等**判定；
 * - `host:` 必须是≥2 label 的合法域名（`host:com` 拒绝）；
 * - **合法性 = host ≥1 或 ≥2 个不同合法 kw**（L-06）：host 是精确触发，host-only / host+1kw 均有效；
 *   `insufficient-kw` 只在「没有任何 host 且 kw<2」时给（单 kw 无 host 仍非法）。
 * @returns {{ok:boolean, valid:boolean, triggers:string[], hosts:string[], kws:string[], duplicates:string[], errors:{value:string,reason:string}[]}}
 */
export function validateTriggers(list) {
  const triggers = []
  const hosts = []
  const kws = []
  const duplicates = []
  const errors = []
  const seenHost = new Set()
  const seenKw = new Set()
  for (const raw of Array.isArray(list) ? list : []) {
    const value = toText(raw).trim()
    if (!value) continue
    const m = value.match(TRIGGER_RE)
    if (!m) { errors.push({ value, reason: 'bad-prefix' }); continue }
    const kind = m[1].toLowerCase()
    const body = m[2].trim()
    if (!body) { errors.push({ value, reason: 'empty' }); continue }
    if (kind === 'host') {
      const host = normalizeHost(body)
      const reason = hostDomainError(host)
      if (reason) { errors.push({ value, reason }); continue }
      if (seenHost.has(host)) { duplicates.push(`host:${host}`); continue }
      seenHost.add(host)
      hosts.push(host)
      triggers.push(`host:${host}`)
      continue
    }
    if (!validKeyword(body)) {
      errors.push({ value, reason: isGenericWord(body) ? 'generic-word' : 'kw-too-short' })
      continue
    }
    const key = body.toLowerCase()
    if (seenKw.has(key)) { duplicates.push(`kw:${body}`); continue }
    seenKw.add(key)
    kws.push(body)
    triggers.push(`kw:${body}`)
  }
  // L-06：host 命中是精确触发，host ≥1 即有效；否则要求 ≥2 个不同 kw。
  // insufficient-kw 只在 hosts 为空且 kw 不足 2 个时给（host-only / host+1kw 不留这个 error）。
  if (hosts.length === 0 && kws.length < 2) {
    errors.push({ value: kws.length ? `kw:${kws[0]}` : '', reason: 'insufficient-kw' })
  }
  const ok = errors.length === 0 && (hosts.length >= 1 || kws.length >= 2)
  return { ok, valid: ok, triggers, hosts, kws, duplicates, errors }
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** kw 命中：CJK 用子串（大小写不敏感），ASCII 词要求两侧非字母数字。 */
function keywordHit(text, word) {
  const t = toText(text).toLowerCase()
  const w = toText(word).toLowerCase()
  if (!w) return false
  if (CJK_TEST.test(w)) return t.includes(w)
  return new RegExp(`(^|[^a-z0-9])${escapeRe(w)}([^a-z0-9]|$)`, 'i').test(t)
}

function skillTitle(skill) {
  const meta = metaObject(skill?.meta) ?? {}
  const title = toText(meta.title ?? skill?.title ?? '').trim()
  if (title) return title
  return toText(skill?.text).replace(/^\s*做法\s*[:：]\s*/, '').trim() || '未命名做法'
}

function isNoBody(skill, meta) {
  return meta?.suspect === true || Number(meta?.fail_count ?? 0) >= 2
}

/**
 * 查 owner 的 active 做法，按本轮文本匹配触发条件。
 * 排序：host 命中 > 多个不同 kw 命中（≥2 个才触发）> kw 命中数多；每轮默认只回 1 条。
 *
 * 安全边界：必须传 `scope`，且只有 `scope.level==='owner'` 才查库；非 owner / 缺 scope 直接返回 `[]`
 * （可传 `audit` 回调记录拒绝原因）。
 *
 * 返回数组每项补 `title/hint/body/noBody/triggers/scope`；数组上带 `injectedIds`
 *（= 传入的 injectedIds ∪ 本次返回条目的 id，供与 hits/remembered 按 id 去重）。
 *
 * @returns {Array<object> & {injectedIds:number[]}}
 */
export function matchSkills(db, text, { scope = null, now = Date.now(), limit = SKILL_HINT_PER_TURN, injectedIds = [], audit = null } = {}) {
  const passedIds = [...(injectedIds instanceof Set ? injectedIds : Array.isArray(injectedIds) ? injectedIds : [])]
    .map((value) => Number(value)).filter((value) => Number.isFinite(value) && value > 0)
  const tagIds = (items, ids) => {
    Object.defineProperty(items, 'injectedIds', { value: ids, enumerable: false, configurable: true })
    return items
  }
  const deny = (reason) => {
    try { audit?.({ action: 'skill.match.denied', reason, scope }) } catch {}
    return tagIds([], passedIds)
  }
  if (scope?.level !== 'owner') return deny('scope-not-owner')
  const input = toText(text)
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  if (!db || !input.trim()) return tagIds([], passedIds)
  const hostList = hostsOf(input)
  const skipIds = new Set(passedIds)
  let rows = []
  try {
    const w = scopeWhere(scope)
    // F4：owner 的 scopeWhere 是 1=1，必须显式钉住 scope_type='owner'，否则同触发器的 group skill 会泄漏进来
    rows = db.prepare(`SELECT id,kind,text,importance,meta FROM memories
      WHERE kind='skill' AND status='active' AND scope_type='owner' AND ${w.sql}
        AND (valid_to IS NULL OR valid_to>?)
      ORDER BY pinned DESC, importance DESC, COALESCE(last_access_epoch,created_at_epoch) DESC LIMIT 100`).all(...w.params, at)
  } catch { return tagIds([], passedIds) }
  const matched = []
  for (const row of rows) {
    const id = Number(row.id)
    if (skipIds.has(id)) continue
    const meta = metaObject(row.meta) ?? {}
    const checked = validateTriggers(parseTriggers(meta))
    if (!checked.ok) continue
    let hostHits = 0
    for (const host of hostList) {
      if (checked.hosts.some((domain) => hostMatches(host, domain))) hostHits++
    }
    let kwHits = 0
    for (const word of checked.kws) if (keywordHit(input, word)) kwHits++
    if (!hostHits && kwHits < 2) continue
    matched.push({
      id, kind: String(row.kind ?? 'skill'), text: String(row.text ?? ''),
      importance: Number(row.importance ?? 0), meta, triggers: checked.triggers,
      noBody: isNoBody(row, meta), match: { hostHits, kwHits },
    })
  }
  matched.sort((a, b) => {
    const hostA = a.match.hostHits > 0 ? 1 : 0
    const hostB = b.match.hostHits > 0 ? 1 : 0
    if (hostA !== hostB) return hostB - hostA
    if (a.match.kwHits !== b.match.kwHits) return b.match.kwHits - a.match.kwHits
    if (a.importance !== b.importance) return b.importance - a.importance
    return b.id - a.id
  })
  const cap = Math.max(0, Math.min(5, Math.floor(Number(limit) || SKILL_HINT_PER_TURN)))
  const items = matched.slice(0, cap).map((item) => ({
    ...item,
    title: skillTitle(item),
    hint: renderHint(item),
    body: renderBody(item),
    scope,
  }))
  return tagIds(items, [...new Set([...passedIds, ...items.map((item) => item.id)])])
}

/**
 * hint：只给标题 + 展开入口，≤60 字（grapheme 计，emoji 不切半）。
 */
export function renderHint(skill) {
  const title = skillTitle(skill)
  const id = Number(skill?.id) || 0
  const suffix = id ? `】… → dy_memory_detail(${id})` : '】'
  const prefix = '【做法·'
  const budget = SKILL_HINT_MAX_CHARS - graphemeLength(prefix) - graphemeLength(suffix)
  const clipped = budget > 0 ? clipGraphemes(title, budget) : ''
  return clipGraphemes(`${prefix}${clipped}${suffix}`, SKILL_HINT_MAX_CHARS)
}

/**
 * body：步骤列表（≤400 grapheme）。**先截 steps、再追加 `→ dy_memory_detail(id)` 末行**，
 * 保证长 steps 时展开入口不被截掉；缺 steps 的旧条目降级成「只标题 + 展开入口」。
 * `noBody` 的条目（suspect / fail_count≥2）由调用方跳过，这里直接返回 ''。
 */
export function renderBody(skill) {
  if (skill?.noBody) return ''
  const title = skillTitle(skill)
  const meta = metaObject(skill?.meta) ?? {}
  const steps = Array.isArray(meta.steps)
    ? meta.steps.map((step) => toText(step).trim()).filter(Boolean)
    : []
  const id = Number(skill?.id) || 0
  const detail = id ? `→ dy_memory_detail(${id})` : ''
  const max = SKILL_BODY_MAX_CHARS
  const detailCost = detail ? graphemeLength(detail) + 1 : 0
  // 先给 detail 留位，再截标题/正文
  const head = clipGraphemes(`【做法·${title}】`, Math.max(0, max - detailCost))
  const headCost = graphemeLength(head)
  const bodyBudget = Math.max(0, max - detailCost - headCost - (head ? 1 : 0))
  let bodyText = ''
  if (steps.length) {
    const lines = []
    let used = 0
    for (let i = 0; i < steps.length; i++) {
      const line = `${i + 1}. ${steps[i]}`
      const cost = graphemeLength(line) + (lines.length ? 1 : 0)
      if (used + cost <= bodyBudget) { lines.push(line); used += cost; continue }
      const remaining = bodyBudget - used - (lines.length ? 1 : 0)
      if (remaining >= 2) lines.push(`${clipGraphemes(line, remaining - 1)}…`)
      break
    }
    bodyText = clipGraphemes(lines.join('\n'), bodyBudget)
  } else {
    bodyText = clipGraphemes('（暂无步骤，展开看原文）', bodyBudget)
  }
  const text = [head, bodyText, detail].filter(Boolean).join('\n')
  return clipGraphemes(text, max)
}

// 进程内频控兜底（与 meta.lastInjectedAt 双保险）：id → 最近注入时间戳
const processInjectedAt = new Map()

/** 建一个「会话级」频控状态；每个会话一个，跨会话不要复用。 */
export function createSkillState() {
  return { injected: new Set() }
}

/** 频控状态重置（探针/测试隔离用，不参与生产逻辑）。 */
export function resetSkillProcessState() {
  processInjectedAt.clear()
}

const normalizeTs = (value) => {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : null
}

/** 空记录（没写过/显式 0）按「无记录」跳过，不算脏值、不留 ignored 噪声。 */
const isEmptyRecord = (value) => value === null || value === undefined || value === '' || value === 0 || value === '0' || value === false

/**
 * 汇总某个做法的「最近注入时间」：进程 Map ∪ meta.lastInjectedAt，**按时间戳取并集去重**
 *（同一笔注入在 Map 与 meta 各有一份也只算 1 次）。
 * - NaN/脏值：按「无记录」处理（fail-open），并在 ignored 里留原因；
 * - 未来时间戳：clamp 到 now（与现在同一时刻的重复记录会自然合并）；
 * - 时间回拨：未来记录被 clamp 成 now，不会出现「先 ok 后 day-cap」的抖动。
 */
function collectRecentInjects(id, skill, now) {
  const ignored = []
  const raw = []
  for (const value of processInjectedAt.get(id) ?? []) {
    if (isEmptyRecord(value)) continue
    const ts = normalizeTs(value)
    if (ts == null) { ignored.push('dirty-process-record'); continue }
    raw.push(ts)
  }
  const meta = metaObject(skill?.meta)
  if (meta && Object.prototype.hasOwnProperty.call(meta, 'lastInjectedAt') && !isEmptyRecord(meta.lastInjectedAt)) {
    const ts = normalizeTs(meta.lastInjectedAt)
    if (ts == null) ignored.push('dirty-meta-lastInjectedAt')
    else raw.push(ts)
  }
  const seen = new Set()
  const times = []
  let future = 0
  for (const ts of raw) {
    const norm = ts > now ? now : ts
    if (ts > now) future++
    if (!seen.has(norm)) { seen.add(norm); times.push(norm) }
  }
  if (future) ignored.push('future-clamped')
  return { times: times.filter((ts) => now - ts < DAY_MS), ignored }
}

/**
 * 频控**只判定**（不改 state/Map）：同一做法每会话 1 次、24h 内最多 2 次。
 * @returns {{inject:boolean, reason:'ok'|'no-id'|'session-done'|'day-cap', id:number, injectedIds:number[], ignored?:string[]}}
 */
export function shouldInjectSkill(state, skill, { now = Date.now() } = {}) {
  const id = Number(skill?.id) || 0
  if (!id) return { inject: false, reason: 'no-id', id: 0, injectedIds: [] }
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  const injected = state && typeof state === 'object' && state.injected instanceof Set ? state.injected : null
  if (injected?.has(id)) return { inject: false, reason: 'session-done', id, injectedIds: [] }
  const { times, ignored } = collectRecentInjects(id, skill, at)
  if (times.length >= SKILL_DAY_CAP) return { inject: false, reason: 'day-cap', id, injectedIds: [], ignored }
  const result = { inject: true, reason: 'ok', id, injectedIds: [id] }
  if (ignored.length) result.ignored = ignored
  return result
}

/**
 * 真正发出后调用一次：记 state/进程 Map，并可选通过 `persist(at)` 把时间写回 meta
 *（进程重启后仍能用 meta.lastInjectedAt 兜底）。`shouldInjectSkill` 本身不写任何状态。
 * @returns {{ok:boolean, id:number, injectedIds:number[], at?:number, persisted?:boolean}}
 */
export function commitSkillInjection(state, skill, { now = Date.now(), persist = null, db = null, log = null } = {}) {
  const id = Number(skill?.id) || 0
  if (!id) return { ok: false, id: 0, injectedIds: [] }
  const raw = Number(now)
  const at = Number.isFinite(raw) && raw > 0 ? raw : Date.now()
  const st = state && typeof state === 'object' ? state : createSkillState()
  if (!(st.injected instanceof Set)) st.injected = new Set()
  st.injected.add(id)
  const prev = (processInjectedAt.get(id) ?? [])
    .map((value) => normalizeTs(value))
    .filter((value) => value != null && at - value < DAY_MS)
  const seen = new Set(prev)
  if (!seen.has(at)) prev.push(at)
  processInjectedAt.set(id, prev.slice(-SKILL_DAY_CAP))
  let persisted = false
  if (typeof persist === 'function') {
    try { persist(at); persisted = true } catch { persisted = false }
  }
  // S5c W5：做法提示「真正注入」后回写访问（与 recall 的回写同一口径）
  if (db) { try { touchAccess(db, [id], { now: at, log }) } catch {} }
  return { ok: true, id, injectedIds: [id], at, persisted }
}
