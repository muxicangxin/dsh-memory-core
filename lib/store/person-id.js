/**
 * memories.person_id 的写侧归一（单点）
 *
 * 为什么要有这一列：`memories` 原来只靠 `speaker_id` 这个自由文本认人，同一个人被记成好几种写法
 * （主人一个就有 `<主人QQ>` / 空 / `owner` / `contact:owner` 四种），而画像（profiles）是按
 * `speaker_id='owner'` 取的 —— 于是另外一大半主人发言对画像**不可见**。档案侧早就把
 * `person:owner` 解析出来了（见 `lib/ingest/archive.js` 的 person 解析），只是从没落到 `memories`。
 *
 * 这一列做的事：**写入时**把「这条记忆是谁说的」归一成稳定的身份串，让读取侧（画像/日结/摘要）
 * 不必再猜 `speaker_id` 的写法。老行**一律不回溯改名**（保持 NULL），要不要回填是另一个决定。
 *
 * 取值口径（主人 2026-11-28 裁定，沿用既有命名空间，不新造）：
 *   - `<主人QQ>`（ownerQQ）/ `owner` / `contact:owner` / 主人的邮箱 → `person:owner`
 *   - `self` / `self:<uuid>` → `self:<当前 selfId>`；**拿不到 selfId 就 NULL，绝不写 `self:unknown`**
 *     （`self:unknown` 是原话档案里"待回填"的临时态，写进记忆正好等于把未知当成身份钉死）
 *   - 已经是 `person:*` 的：过一遍白名单后**原样保留**（白名单见 PERSON_WHITELIST）
 *   - 其它一切（包括 `contact:<某QQ>`、空、乱码、伪造的 `person:evil`）→ **NULL**
 *     （不猜、不编造：猜错比空着更贵 —— 把别人的话记到主人名下，是隐私事故）
 *
 * 与 `source_session_id` 的分工（见 docs/process/contracts/events.md §13/§14）：
 *   那一列是「哪个会话说的」，只溯源、不授权；这一列是「谁说的」，是**身份轴**。
 *   但身份轴的权威仍然是 cwd + `contact_bindings`（`scopeForSession`）——这一列只是让读取侧
 *   少猜，**不能**拿它当权限或可见性依据。
 */

/** 长度上限：128。现有最长形态是 `person:contact:qq:group:<群号>` ≈ 37、`person:contact:email:<址>` ≈ 45，
 *  128 留足余量，同时挡住垃圾长串（与 source_session_id 同一档口径，便于统一排查）。 */
export const PERSON_ID_MAX = 128

/** 主人本人 */
export const PERSON_OWNER = 'person:owner'

/**
 * 合法 `person:*` 白名单（顺序无关；用整串锚定，不做前缀模糊匹配 —— 前缀匹配会让
 * `person:contact:qq:123abc` 这类脏值漏进来）。
 */
const PERSON_WHITELIST = [
  /^person:owner$/,
  /^person:contact:qq:\d{5,20}$/,
  /^person:contact:email:[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/,
  /^person:contact:qq:group:\d{5,20}$/,
]

/** `<speaker>` 侧等价于"主人"的字面量（历史遗留下来的两种写法） */
const OWNER_ALIASES = ['owner', 'contact:owner']

const CTRL_RE = /[\u0000-\u001f\u007f-\u009f]/
const SPACE_RE = /\s/

const REASON_TEXT = {
  'not-string': '不是字符串',
  'too-long': `超过 ${PERSON_ID_MAX} 字符上限`,
  'control-char': '含控制字符',
  'inner-space': '含空白',
  'person-not-whitelisted': 'person:* 不在白名单内（不认识的命名空间一律不写）',
  'no-self-id': '拿不到当前 selfId（绝不写 self:unknown）',
  'unknown-self': 'self:unknown 是「待回填」标记、不是身份（不猜成她本人）',
  'unknown-speaker': '不认识的 speaker 写法（不猜、不编造）',
}

const preview = (s) => JSON.stringify(String(s).slice(0, 48))

/** `<speaker>` → 是否就是主人（ownerQQ / owner / contact:owner / 主人的邮箱，均忽略大小写与空白） */
function isOwnerSpeaker(speaker, { ownerQQ = '', ownerEmails = [] } = {}) {
  const v = speaker.toLowerCase()
  const qq = String(ownerQQ ?? '').trim()
  if (qq && v === qq.toLowerCase()) return true
  if (OWNER_ALIASES.includes(v)) return true
  const mails = (Array.isArray(ownerEmails) ? ownerEmails : []).map((e) => String(e ?? '').trim().toLowerCase()).filter(Boolean)
  if (mails.includes(v)) return true
  // 「已经是本人的写法」也归到 person:owner —— 否则同一个人会在库里出现两种 person_id。
  // 注意 `person:contact:qq:group:<号>` **不在此列**：群是群、不是人，群的身份只能原样透传
  // （群号恰好等于主人 QQ 也不行 —— 那是类别错误，不是同义词）。
  if (qq && v === `person:contact:qq:${qq.toLowerCase()}`) return true
  if (mails.some((m) => v === `person:contact:email:${m}`)) return true
  return false
}

/** 把 selfId 归一成 `self:<uuid>`；空 / 已经是 self:unknown 都算"拿不到" */
function normalizeSelf(selfId) {
  const v = String(selfId ?? '').trim()
  if (!v || v.toLowerCase() === 'self:unknown') return ''
  return v.toLowerCase().startsWith('self:') ? v : `self:${v}`
}

/**
 * ───────────────────────── 人 id 的「唯一真源」区（读侧也用这几支） ─────────────────────────
 *
 * 2026-11-29：原来有**两份**实现 —— `lib/person/id.js`（产 `contact:mail:`）与 `lib/store/person-id.js`
 * （白名单是 `contact:email:`）。同一件事两套拼法，读侧还得写翻译，必然漂。现在：
 *   - 拼法与白名单**只在这一支**；
 *   - `lib/person/id.js` 变成薄适配层（旧导出名保留，行为见该文件注释）；
 *   - 读侧（owner-person 的 `isHardPersonId` / `classifyPersonRow`）也用这里的 `classifyPersonIdShape`
 *     与 `normalizeLegacyPersonId`，不再各写一套正则。
 */

/** 邮箱渠道的**唯一拼法**：`email`。历史值 `mail`（`person:contact:mail:<址>`）在读侧归一，不再新产。 */
export const CHANNEL_EMAIL = 'email'
/** 输入侧渠道名归一（`mail`/`email` 都收，输出统一 email；qq 不变；其它原样小写） */
export function normalizeChannelName(ch) {
  const c = String(ch ?? '').trim().toLowerCase()
  if (c === 'qq') return 'qq'
  if (c === 'mail' || c === 'email') return CHANNEL_EMAIL
  return c || 'unknown'
}

/** 拆 person id（`person:owner` / `person:contact:<渠道>:<id>`）；不认识返回 null */
export function parsePersonId(pid) {
  const p = String(pid ?? '')
  if (!p.startsWith('person:')) return null
  const rest = p.slice('person:'.length)
  if (rest === 'owner') return { kind: 'owner' }
  const [kind, ch, ...id] = rest.split(':')
  if (kind !== 'contact') return null
  return { kind, channel: ch, contactId: id.join(':') }
}

const EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/
const QQ_DIGITS_RE = /^\d{5,20}$/
const GROUP_DIGITS_RE = /^group:\d{5,20}$/
/** 机器标识（会话 id / 通知 id / uuid…）：≥8 位 ASCII，但不是纯数字、也不是邮箱 */
const MACHINE_ID_RE = /^[A-Za-z0-9_.:-]{8,}$/

/**
 * 把「历史拼法」归一到当前唯一拼法；不需要/不认识就返回 ''（调用方保留原值）。
 *
 * ① `person:contact:mail:<址>` → `person:contact:email:<址>`（拼法统一）；
 * ② `person:contact:qq:<址>`（**邮箱塞进了 qq 位**）→ `person:contact:email:<址>`。
 *    ②是 2026-11-29 生产实测的真实脏形态（3 行，值就是主人自己的 QQ 邮箱）：
 *    不归一就等于把主人降级成陌生人（摘要/日结会少认这 3 行），所以「可安全归一的一律归一」。
 */
export function normalizeLegacyPersonId(pid) {
  const p = String(pid ?? '').trim()
  if (!p) return ''
  const parsed = parsePersonId(p)
  if (!parsed || parsed.kind !== 'contact') return ''
  const cid = String(parsed.contactId ?? '').trim()
  if (!cid) return ''
  const ch = String(parsed.channel ?? '').toLowerCase()
  if (ch === 'mail' && EMAIL_RE.test(cid)) return `person:contact:${CHANNEL_EMAIL}:${cid.toLowerCase()}`
  if (ch === 'qq' && EMAIL_RE.test(cid)) return `person:contact:${CHANNEL_EMAIL}:${cid.toLowerCase()}`
  return ''
}

/**
 * 人 id 形态分类（**读侧唯一真源**）。`hardId` = 能不能当「主人身份」依据（可配进 cfg 白名单）。
 *
 * 硬线：只有「机器唯一标识」才可能是 hard —— `person:owner`、纯数字 QQ 号、合法邮箱、群号；
 * 名称类（`样例主号` / `半夏动漫` / `douyin`）、`dmc_*` 会话 id、`notify:*` 通知 id **一律不是 hard**
 * （它们指不到"某一个人"，或指到的是"一次会话/一条通知"；按它们判主人 = fail-open）。
 *
 * @returns {{shape:string, hardId:boolean, contactId:string, groupId:string, normalized:string, why:string}}
 *   shape ∈ owner | self | contact-qq | contact-group | contact-email | machine-id | notify | name-like |
 *           email-in-qq | legacy-mail | malformed | unknown
 *   `normalized` 非空表示「这条应被归一成这个值再判」（见 normalizeLegacyPersonId）
 */
export function classifyPersonIdShape(pid) {
  const raw = String(pid ?? '').trim()
  const none = { shape: 'unknown', hardId: false, contactId: '', groupId: '', normalized: '', why: '' }
  if (!raw) return none
  if (raw === PERSON_OWNER) return { shape: 'owner', hardId: true, contactId: '', groupId: '', normalized: '', why: '主人本体' }
  if (raw.toLowerCase().startsWith('self:')) return { ...none, shape: 'self', why: '她自己（self:*）不是"联系人"' }
  const parsed = parsePersonId(raw)
  if (!parsed || parsed.kind !== 'contact') return { ...none, shape: 'unknown', why: '不是 person:contact:* 形态' }
  const ch = String(parsed.channel ?? '').toLowerCase()
  const cid = String(parsed.contactId ?? '').trim()
  const normalized = normalizeLegacyPersonId(raw)
  if (!cid) return { ...none, shape: 'malformed', normalized, why: '渠道后没有 id' }
  const base = { contactId: cid, groupId: '', normalized }
  // 群：只有纯数字群号算群；非数字群 id 是脏值
  if (ch === 'qq' && cid.toLowerCase().startsWith('group:')) {
    return GROUP_DIGITS_RE.test(cid)
      ? { ...base, shape: 'contact-group', hardId: false, groupId: cid.slice('group:'.length), why: '群级 person（群友），永远不是某个人' }
      : { ...base, shape: 'malformed', hardId: false, why: '群号不是纯数字' }
  }
  if (ch === 'qq') {
    if (EMAIL_RE.test(cid)) return { ...base, shape: 'email-in-qq', hardId: false, why: '邮箱塞进 qq 位（归一后按 email 判）' }
    if (QQ_DIGITS_RE.test(cid)) return { ...base, shape: 'contact-qq', hardId: true, why: '纯数字 QQ 号' }
    if (/^notify:/i.test(cid)) return { ...base, shape: 'notify', hardId: false, why: '互动通知 id，不是人' }
    if (MACHINE_ID_RE.test(cid)) return { ...base, shape: 'machine-id', hardId: false, why: '机器标识（如 dmc_* 会话 id），指不到确定的人' }
    return { ...base, shape: 'name-like', hardId: false, why: '名称类（昵称/短标签），不唯一、不能当身份' }
  }
  if (ch === CHANNEL_EMAIL || ch === 'mail') {
    if (EMAIL_RE.test(cid)) return { ...base, shape: ch === 'mail' ? 'legacy-mail' : 'contact-email', hardId: true, why: ch === 'mail' ? '历史拼法 mail（等价 email）' : '合法邮箱' }
    return { ...base, shape: 'malformed', hardId: false, why: '邮箱渠道但 id 不是合法邮箱' }
  }
  // 其它渠道（douyin / unknown…）：只要不是邮箱，就当名称类/未知，不 hard
  if (EMAIL_RE.test(cid)) return { ...base, shape: 'contact-email', hardId: true, why: '合法邮箱（非 qq/email 渠道）' }
  return { ...base, shape: 'unknown', hardId: false, why: '未知渠道且不是邮箱' }
}

/** 造一个「联系人 person id」（读侧/写入侧共用这一支，保证拼法唯一） */
export function buildContactPersonId({ channel = '', contactId = '', group = '' } = {}) {
  const ch = normalizeChannelName(channel)
  const cid = String(contactId ?? '').trim()
  if (!cid) return ''
  if (group) return `person:contact:qq:group:${cid}`
  if (ch === 'qq') return `person:contact:qq:${cid}`
  if (ch === CHANNEL_EMAIL) return `person:contact:${CHANNEL_EMAIL}:${cid.toLowerCase()}`
  return ''
}

/** 是不是「在某渠道下写给主人自己的」——邮箱/QQ 命中主人身份集时统一归 person:owner */
export function isOwnerContact({ channel = '', contactId = '', ownerQQ = '', ownerEmails = [] } = {}) {
  const ch = normalizeChannelName(channel)
  const cid = String(contactId ?? '').trim().toLowerCase()
  if (!cid) return false
  const qq = String(ownerQQ ?? '').trim().toLowerCase()
  if (ch === 'qq' && qq && cid === qq) return true
  const mails = (Array.isArray(ownerEmails) ? ownerEmails : []).map((e) => String(e ?? '').trim().toLowerCase()).filter(Boolean)
  if (ch === CHANNEL_EMAIL && mails.includes(cid)) return true
  return false
}

/**
 * 校验一个**已经归一好**的值（纯函数，便于测试与复用）。
 * @returns {{ok:true,value:string}|{ok:false,rejected:string}}
 */
export function validatePersonId(raw) {
  if (raw === null || raw === undefined) return { ok: false, rejected: 'not-string' }
  const s = String(raw).trim()
  if (!s) return { ok: false, rejected: 'unknown-speaker' }
  if (s.length > PERSON_ID_MAX) return { ok: false, rejected: 'too-long' }
  if (CTRL_RE.test(s)) return { ok: false, rejected: 'control-char' }
  if (SPACE_RE.test(s)) return { ok: false, rejected: 'inner-space' }
  if (s.startsWith('person:')) {
    return PERSON_WHITELIST.some((re) => re.test(s))
      ? { ok: true, value: s }
      : { ok: false, rejected: 'person-not-whitelisted' }
  }
  if (s.startsWith('self:')) {
    // self:unknown 是「待回填」标记、不是身份（写进记忆等于把未知钉成身份）
    if (s.toLowerCase() === 'self:unknown') return { ok: false, rejected: 'unknown-self' }
    // 其余只校验形状；是不是"当前 selfId"由 resolvePersonId 决定
    return /^self:[A-Za-z0-9._:-]{1,80}$/.test(s) ? { ok: true, value: s } : { ok: false, rejected: 'unknown-speaker' }
  }
  return { ok: false, rejected: 'unknown-speaker' }
}

/**
 * 把一个「身份串」分类成 person_id。**显式值与 speaker 共用这一份规则** ——
 * 显式值不是免检通道：`self:evil` 一样要归一到当前 selfId，`person:evil` 一样要过白名单。
 *
 * 顺序（先人、后她、再透传，最后不猜）：
 *   主人写法 → person:owner；self 写法 → self:<当前 selfId>；合法 person:* → 原样；其它 → 拒
 *
 * @returns {{value:string|null, rejected:string, via?:string}}
 */
function classifyIdentity(raw, { ownerQQ = '', ownerEmails = [], selfId = '' } = {}) {
  const s = String(raw ?? '').trim()
  if (!s) return { value: null, rejected: '' }        // 没给：不算非法
  // 主人：ownerQQ / owner / contact:owner / 主人邮箱 / 本人的 person:contact:qq:<ownerQQ>|email:<主人邮箱>
  if (isOwnerSpeaker(s, { ownerQQ, ownerEmails })) {
    const qq = String(ownerQQ ?? '').trim().toLowerCase()
    return { value: PERSON_OWNER, via: qq && s.toLowerCase() === qq ? 'owner-qq' : 'owner-alias' }
  }
  // 她自己：self / self:<uuid> → self:<当前 selfId>；拿不到 selfId 就 NULL，绝不写 self:unknown
  if (s.toLowerCase() === 'self' || s.toLowerCase().startsWith('self:')) {
    if (s.toLowerCase() === 'self:unknown') return { value: null, rejected: 'unknown-self', via: 'self' }
    const self = normalizeSelf(selfId)
    if (!self) return { value: null, rejected: 'no-self-id', via: 'self' }
    return { value: self, via: 'self' }
  }
  // 已是 person:*：白名单整串比对后原样透传。
  // 注意这里**包含第三方**（person:contact:qq:<别人的号> / email:<别人的址>）与**群**
  // （person:contact:qq:group:<群号>）—— 透传是把「已经是人的写法」保持原样，不是认成主人。
  if (s.startsWith('person:')) {
    const v = validatePersonId(s)
    return v.ok ? { value: v.value, via: 'person-passthrough' } : { value: null, rejected: v.rejected, via: 'person-passthrough' }
  }
  // 其它写法（contact:<别人>、别的数字号、乱码…）：不猜
  return { value: null, rejected: CTRL_RE.test(s) ? 'control-char' : SPACE_RE.test(s) ? 'inner-space' : 'unknown-speaker' }
}

/**
 * 归一条记忆的 person_id。**纯函数**：不写库、不打日志。
 *
 * @param {object} o
 * @param {string} [o.explicit]    调用方显式给的 personId（优先；**同样过归一/白名单**，非法则记 warn 后退回推导）
 * @param {string} [o.speakerId]   memories.speaker_id 的原值（自由文本）
 * @param {string} [o.ownerQQ]     主人 QQ（配置里的 ownerQQ）
 * @param {string[]} [o.ownerEmails] 主人邮箱清单
 * @param {string} [o.selfId]      persona 的 selfId（`self:<uuid>`，不带前缀也可）
 * @returns {{value:string|null, rejected:string, reason:string, via:string, length:number, preview:string,
 *   explicitRejected:string, explicitReason:string, explicitPreview:string}}
 *   `via` 说明这个值是怎么来的（owner-alias / owner-qq / self / person-passthrough / explicit / ''）；
 *   `rejected` 是**最终值**为 NULL 的原因（空串 = 没被拒，含「本来就没给」）；
 *   `explicitRejected` 非空表示「显式值被丢弃」（要记一条 warn），此时 `value` 来自 speaker 推导或为 NULL。
 */
export function resolvePersonId({ explicit = '', speakerId = '', ownerQQ = '', ownerEmails = [], selfId = '' } = {}) {
  const speaker = typeof speakerId === 'string' ? speakerId.trim() : ''
  const base = {
    value: null, rejected: '', reason: '', via: '', length: speaker.length, preview: preview(speaker),
    explicitRejected: '', explicitReason: '', explicitPreview: '',
  }
  const ctx = { ownerQQ, ownerEmails, selfId }

  // 1) 显式给了 personId：**和 speaker 走同一套分类**（显式值不是免检通道：`self:evil` 也必须归一，
  //    `person:evil` 也必须过白名单）。非法 ⇒ 记一条 warn + 退回按 speaker 推导（契约 §14.2），
  //    不静默丢弃、也不整条拒绝。
  const explicitRaw = typeof explicit === 'string' ? explicit.trim() : ''
  if (explicitRaw) {
    const hit = classifyIdentity(explicitRaw, ctx)
    if (hit.value) return { ...base, value: hit.value, via: 'explicit' }
    const code = hit.rejected || 'unknown-speaker'
    const derived = classifyIdentity(speaker, ctx)
    return {
      ...base,
      value: derived.value ?? null,
      rejected: derived.value ? '' : (derived.rejected || ''),
      reason: derived.value ? '' : (REASON_TEXT[derived.rejected] ?? derived.rejected ?? ''),
      via: derived.value ? (derived.via ?? '') : '',
      explicitRejected: code,
      explicitReason: REASON_TEXT[code] ?? code,
      explicitPreview: preview(explicitRaw),
    }
  }

  // 按 speaker 推导（显式值没给，或给了但非法已在上面的分支退回这里）
  const hit = classifyIdentity(speaker, ctx)
  if (hit.value) return { ...base, value: hit.value, via: hit.via ?? '' }
  // 2) 没有 speaker：拿不到就是 NULL（不刷告警，与 source_session_id 的"空=没给"一致）
  if (!hit.rejected) return base
  return { ...base, rejected: hit.rejected, reason: REASON_TEXT[hit.rejected] ?? hit.rejected }
}

/**
 * 写侧上下文：主人 QQ / 主人邮箱 / 当前 selfId。
 * store 层没有配置对象（历史上由 index.js 的 apply() 统一持有），所以照 `source-session.js`
 * 的做法留一个可注入 provider；默认空 → 推导不出就 NULL（不会瞎写）。
 */
let contextProvider = () => ({ ownerQQ: '', ownerEmails: [], selfId: '' })

export function setPersonIdContext(fn) {
  contextProvider = typeof fn === 'function' ? fn : () => ({ ownerQQ: '', ownerEmails: [], selfId: '' })
}

export function currentPersonContext() {
  try {
    const c = contextProvider() ?? {}
    return { ownerQQ: String(c.ownerQQ ?? ''), ownerEmails: Array.isArray(c.ownerEmails) ? c.ownerEmails : [], selfId: String(c.selfId ?? '') }
  } catch {
    return { ownerQQ: '', ownerEmails: [], selfId: '' }
  }
}

/** 告警出口（与 source-session 同款：可注入、吞掉 sink 异常，告警失败不得反噬写入） */
let warnSink = () => {}

export function setPersonIdWarnSink(fn) {
  warnSink = typeof fn === 'function' ? fn : () => {}
}

export function warnPersonIdExplicitRejected(result) {
  try {
    // 形如：person_id 丢弃显式值：[person-not-whitelisted] …（explicit "person:evil"）
    warnSink(`person_id 丢弃显式值：[${result.explicitRejected}] ${result.explicitReason}（explicit ${result.explicitPreview}；改按 speaker 推导）`)
  } catch {
    /* 告警通道坏了也不能影响入库 */
  }
}

export function warnPersonIdRejected(result) {
  try {
    // 形如：person_id 丢弃写 NULL：[unknown-speaker] 不认识的 speaker 写法（speaker "contact:123456"，长度 14）
    warnSink(`person_id 丢弃写 NULL：[${result.rejected}] ${result.reason}（speaker ${result.preview}，长度 ${result.length}）`)
  } catch {
    /* 告警通道坏了也不能影响入库 */
  }
}
