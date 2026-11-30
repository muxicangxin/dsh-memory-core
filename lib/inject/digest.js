/**
 * 跨渠道摘要：家 + 渠道/qq + 群 + 邮件 最近 12h 的对话，规则压成 ≤400 字（2026-11-06）
 *
 * ===== 本文件是 task-13 三块合并的结果（P0-A + P2 v3），两批语义都在，勿只读一半就改 =====
 *
 * **2026-11-28 P0-A（D1=A′，见 docs/process/contracts/events.md §6）**
 * 第三方私聊原文一律不进摘要，只留一行计数提示；原文仍在 raw_meta，她需要时自己查（受 owner 门禁）。
 * 房间级身份判定全部复用既有权威，不新造猜测规则：
 *   1. 有外部 id 的私聊目录（`渠道/qq-私聊/<id>`、老布局 `私聊_<id>`）：
 *      外部 id 用 `scope.js:resolveExternalContact`（既有解析权威），
 *      归属用 `owner.js:lookupOwnerBinding`（阶段 4「只认 contact_bindings」的权威）查；
 *      没绑定时与 `config.js:resolveOwner()` 给出的 `ownerQQ` **精确字符串比对**；
 *   2. 没有外部 id 的房间（`渠道/qq` 根 / 统一房 / qq-私聊 根）：交给 `owner.js:classifyOwner`
 *      （binding → ownerPrivateDir → trustedDirs，生产 profile 把 `/渠道/qq` 放在 trustedDirs 里）；
 *   3. 判定不出（含判定过程抛错）→ **fail-closed**：按第三方处理，只出提示行。
 * 以上判定收在 `classifyQQRoom()`，对外也是**接缝**：index.js 把它包成 `roomIdentity` 传进来。
 *
 * **2026-11-28 P2 v3（task-8：D11=A / D12=A + RT-05 / RT-06 返工）**
 * - 人粒度（`lib/owner-person.js` 是唯一真源）：她的行（self/self-thought）与主人行（身份命中主人身份集）
 *   进正文；**第三方 + 身份未知（unknown）只计数**，共用同一张 notices Map、同一行提示。
 * - 群聊：说话人标「群友」，群归属标 `[群·<群号全号>]`；群根房按群号拆段，空 person_id → `[群·未知]`；
 *   每群先保 1 条再用剩余名额补第 2 条；段数超上限时被挤掉的部分在提示行留痕（不静默丢）。
 * - 预算 `DIGEST_BUDGET=400`：**先裁正文，提示行整段保留**（先按提示行长度预留）。
 *
 * **合并口径（task-13，按 RT-05 修 3 / RT-06 修 1 的裁定）**
 * 1. **人级优先**：先按「她 / 主人 / 第三方」判；只有人级判出 `unknown` 才回落到房间级 `roomIdentity`。
 * 2. **兜底只对 qq 房生效**：home / email / douyin / 群房的 unknown 一律只计数（不许"顺手修 home"）。
 * 3. **全流程只有一张计数 Map、一行提示**：同一条消息只落一处（正文 xor 计数）。
 * 4. 提示行是**两段拼一行**（两个契约词组都保留）：
 *    - `【第三方消息·原文不进摘要】…` = 人粒度判出的第三方（P2 语义）；
 *    - `【第三方私聊·原文不进摘要】有 N 条第三方私聊，来自 qq:private:<id>` = qq 房回落到房间级判定
 *      仍判不出/判为不是主人的那些行（P0-A 语义，来源标识由 `sourceOf()` 给）。
 *
 * 兼容：没有 `raw_meta.person_id` 列的老库/老测试 → 退回「按 role 渲染」的旧行为（不做人粒度过滤），
 * 但 qq 房的房间级判定照旧生效（P0-A 的老行为）。
 */
import { normalizeRole, roleDisplay, ROLE, selfShortLabel } from '../roles.js'
import { cleanChannelEnvelope } from '../ingest/archive.js'
import { classifyOwner, lookupOwnerBinding } from '../owner.js'
import { resolveExternalContact } from '../scope.js'
import { classifyPersonRow, groupIdOfPerson, hasPersonIdColumn, OWNER_PERSON_ID } from '../owner-person.js'
import { maskSensitive } from '../privacy/mask.js'
import { roomSourceLabel } from '../archive/tools.js'

const PREFIX = /^\d{2}:\d{2}:\d{2} \[\d*\] [^：]+：/

const HOME_ROOT = '/sdcard/DSHA/生活/数据/home'
const QQ_ROOT = '/sdcard/DSHA/渠道/qq'
const QQ_PRIVATE_ROOT = '/sdcard/DSHA/渠道/qq-私聊'
const QQ_GROUP_ROOT = '/sdcard/DSHA/渠道/qq-群'
const EMAIL_ROOT = '/sdcard/DSHA/渠道/email'

/** 房间归类（唯一分类器；群必须排在 qq 之前，否则 `qq-群/<号>` 会被 qq 前缀吞掉） */
const ROOMS = [
  { key: 'home', label: '家', match: (c) => c === HOME_ROOT || c.startsWith(`${HOME_ROOT}/`) },
  { key: 'qq', label: 'QQ', match: (c) => c.startsWith(QQ_ROOT) && !/群_/.test(c) && !c.startsWith(QQ_GROUP_ROOT) },
  { key: 'group', label: '群', match: (c) => c === QQ_GROUP_ROOT || c.startsWith(`${QQ_GROUP_ROOT}/`) },
  { key: 'email', label: '邮件', match: (c) => c === EMAIL_ROOT || c.startsWith(`${EMAIL_ROOT}/`) },
]

const trimSlash = (c) => String(c ?? '').replace(/[/\\]+$/, '')

/** 兼容导出（P0-A / 既有调用方）：只回 {key,label}；老布局 `渠道/qq/群_*` 仍不进摘要 */
export function roomOf(cwd) {
  const c = String(cwd ?? '')
  const r = ROOMS.find((x) => x.match(c))
  return r ? { key: r.key, label: r.label } : null
}

/** 是否是「按 QQ 号分房间」的私聊目录（新布局 `qq-私聊/<id>`；根目录本身也算私聊房） */
export function isQQPrivateRoom(cwd) {
  const c = trimSlash(cwd)
  return c === QQ_PRIVATE_ROOT || c.startsWith(`${QQ_PRIVATE_ROOT}/`)
}

/** 房间归类（P0-A 导出；比 roomOf 多一个 `private` 标记，给「私聊房」的调用方用） */
export function roomOfKind(cwd) {
  const c = trimSlash(cwd)
  if (c === HOME_ROOT || c.startsWith(`${HOME_ROOT}/`)) return { key: 'home', label: '家' }
  if (c === QQ_GROUP_ROOT || c.startsWith(`${QQ_GROUP_ROOT}/`)) return { key: 'group', label: '群' }
  if (c === EMAIL_ROOT || c.startsWith(`${EMAIL_ROOT}/`)) return { key: 'email', label: '邮件' }
  if (isQQPrivateRoom(c)) return { key: 'qq', label: 'QQ', private: true }
  if (c.startsWith(QQ_ROOT) && !/群_/.test(c)) return { key: 'qq', label: 'QQ', private: false }
  return null
}

/** 提示行的来源标识（**不含任何正文**）：`qq:private:<id>` / `qq:<目录尾>` / `qq:unified` */
function sourceOf(cwd) {
  const c = trimSlash(cwd)
  const ext = resolveExternalContact(c)
  if (ext && ext.channel === 'qq' && ext.externalId) return `qq:private:${ext.externalId}`
  if (c === QQ_ROOT) return 'qq:unified'
  const tail = c.split('/').filter(Boolean).pop() ?? ''
  return `qq:${tail || 'unknown'}`
}

/**
 * qq 房间身份判定：主人 or 第三方（P0-A 的权威实现，也是本文件的**接缝**）。
 *
 * @param {string} cwd
 * @param {object} opts
 * @param {object} [opts.db]            sqlite 连接（查 contact_bindings）
 * @param {object} [opts.owner]         resolveOwner() 的产物（ownerQQ / ownerPrivateDir）
 * @param {string[]} [opts.trustedDirs] 受信任目录（classifyOwner 的 trustedDirs）
 * @returns {{isOwner:boolean, source:string, via:string}}
 */
export function classifyQQRoom(cwd, { db = null, owner = null, trustedDirs = [] } = {}) {
  const c = trimSlash(cwd)
  const source = sourceOf(c)
  try {
    if (isQQPrivateRoom(c)) {
      // 1) 外部 id（既有解析权威）→ contact_bindings（阶段 4 唯一权威）
      const ext = resolveExternalContact(c)
      const externalId = String(ext?.externalId ?? '')
      if (externalId) {
        const bound = db ? String(lookupOwnerBinding(db, externalId) ?? '') : ''
        if (bound) return { isOwner: bound === 'contact:owner', source, via: 'binding' }
        // 2) 没绑定：与配置的主人 QQ 精确比对；ownerQQ 为空 = 判定不出
        const ownerQQ = String(owner?.ownerQQ ?? '').trim()
        if (ownerQQ && externalId === ownerQQ) return { isOwner: true, source, via: 'owner-qq' }
      }
      return { isOwner: false, source, via: 'fail-closed' }
    }
    // 3) 没有按 QQ 号分房间（`渠道/qq` 根 / 统一房）：交给既有会话身份判定；track:false 不写库
    const r = classifyOwner(c, { db, owner: owner ?? {}, trustedDirs, track: false })
    if (r?.isOwner) return { isOwner: true, source: '', via: r.via || 'trusted-dir' }
    return { isOwner: false, source, via: 'fail-closed' }
  } catch {
    // 判定过程出任何错 → fail-closed：只出提示行，不带正文
    return { isOwner: false, source: source || 'qq:unknown', via: 'fail-closed' }
  }
}

/** 跨渠道摘要的正文预算：L-13 总账 3040 的一项，导出给总账测试复算。 */
export const DIGEST_BUDGET = 400

/**
 * 她自己的短标识：**唯一真源在 `lib/roles.js`**（各渲染层共用同一份，避免各写一套漂掉）。
 * 这里保留同名导出，只为既有调用方/测试不必改 import 路径。
 *
 * 拿不到（空串 / `self:unknown` / 只有前缀）→ 返回 `''`，调用方必须退化回 `roleDisplay()`：
 * **宁可显示旧的第三人称，也绝不丢行、不输出半句。**
 */
export { selfShortLabel }
/** 普通房间正文最多几条（沿用旧行为，不改语义） */
const LINES_PER_ROOM = 3
/** 群段：**每个群**最多几条（每群先保 1 条，再用剩余名额补第 2 条） */
const LINES_PER_GROUP = 2
/** 群房正文总上限（≤6 个群各 1 条；≤3 个群时每群还能拿第 2 条） */
const LINES_GROUP_ROOM = 6
/** 提示行最多列几个来源（防止提示把正文预算吃光；超出的合并成一句计数） */
const MAX_NOTICE_SOURCES = 5
/** 提示行占正文预算的比例上限：超了就退化成纯计数（提示永不截断，但也不能把正文吃光） */
const NOTICE_MAX_RATIO = 0.4
const NOTICE_LABEL = '第三方消息·原文不进摘要'
const NOTICE_LABEL_PRIVATE = '第三方私聊·原文不进摘要'

/** 群段标签：`群·<群号全号>`；取不到群号 → `群·未知`（不混进任何具体群） */
export function groupSegmentLabel(personId) {
  const gid = groupIdOfPerson(personId)
  return gid ? `群·${gid}` : '群·未知'
}

/**
 * 人粒度提示段（P2）：`【第三方消息·原文不进摘要】有 N 条（家 1 / QQ 1），来自 互动通知、26***@qq.com`
 * 只放计数与来源标签，**不含任何正文**。
 */
export function renderThirdPartyNotice(notices, roomCounts = new Map(), maxChars = DIGEST_BUDGET, extras = []) {
  const extraText = (Array.isArray(extras) ? extras : []).map((x) => String(x ?? '').trim()).filter(Boolean).join('；')
  if (!notices?.size && !extraText) return ''
  // 只有附加留痕（例如群段被上限挤掉）时，也要出一行，但不说「有 0 条」
  if (!notices?.size) return `【${NOTICE_LABEL}】${extraText}`
  const total = [...notices.values()].reduce((sum, n) => sum + n, 0)
  const where = [...roomCounts.entries()].map(([label, n]) => `${label} ${n}`).join(' / ')
  const compact = `【${NOTICE_LABEL}】有 ${total} 条${where ? `（${where}）` : ''}`
  const items = [...notices.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
  const shown = items.slice(0, MAX_NOTICE_SOURCES).map(([src]) => src)
  const more = items.length - shown.length
  const full = `${compact}，来自 ${shown.join('、')}${more > 0 ? ` 等 ${items.length} 个来源` : ''}`
  const short = full.length > Math.floor(maxChars * NOTICE_MAX_RATIO) && compact.length < full.length ? compact : full
  return extraText ? `${short}；${extraText}` : short
}

/**
 * 房间级提示段（P0-A）：`【第三方私聊·原文不进摘要】有 N 条第三方私聊，来自 qq:private:<id>`。
 * 只在「qq 房的人级判不出、房间级也判为不是主人」的那些行上出现（P0-A 的原措辞保留，便于既有断言/日志核对）。
 */
export function renderPrivateNotice(privateNotices, maxChars = DIGEST_BUDGET) {
  if (!privateNotices?.size) return ''
  const total = [...privateNotices.values()].reduce((sum, n) => sum + n, 0)
  const items = [...privateNotices.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
  const shown = items.slice(0, MAX_NOTICE_SOURCES).map(([src, n]) => `有 ${n} 条第三方私聊，来自 ${src}`)
  const rest = items.slice(MAX_NOTICE_SOURCES)
  if (rest.length) shown.push(`另有 ${rest.reduce((sum, [, n]) => sum + n, 0)} 条来自 ${rest.length} 个其他来源`)
  const full = `【${NOTICE_LABEL_PRIVATE}】${shown.join('；')}`
  if (full.length <= Math.floor(maxChars * NOTICE_MAX_RATIO * 2)) return full
  // 太长时退化成纯计数（来源省略），保证「被藏起来的条数」永远看得见
  return `【${NOTICE_LABEL_PRIVATE}】有 ${total} 条第三方私聊`
}

/**
 * 合并后的唯一提示行：两段拼一行（单 Map、单行；`；` 分隔）。
 * @param {{person:Map,priv:Map,rooms:Map,extras:string[],maxChars:number}} p
 */
function renderMergedNotice({ person, priv, rooms, extras = [], maxChars = DIGEST_BUDGET }) {
  const segs = []
  const personSeg = renderThirdPartyNotice(person, rooms, maxChars, extras)
  if (personSeg) segs.push(personSeg)
  const privSeg = renderPrivateNotice(priv, maxChars)
  if (privSeg) segs.push(privSeg)
  return segs.join('；')
}

/**
 * 摘要窗口取行（owner 摘要与「群摘要」**共用同一份查询口径**：同一窗口 / tombstone / 排序 / 上限）。
 * 取不到（老库缺列、SQL 错）返回 `null`，调用方各自决定降级（owner → 空串；群摘要 → 不注入）。
 */
function fetchDigestRows(db, since) {
  const withPerson = hasPersonIdColumn(db)
  // 契约 §16.1（D-X6）：「每房最多 5 条跨房记录」需要认出**跨房镜像行** ⇒ 取行时带上 `extra`。
  // 老库/手搓表可能没有这一列 ⇒ 退回空串（此时一行都不算跨房，行为与本改动前一致）。
  const withExtra = hasRawMetaColumn(db, 'extra')
  const cols = `cwd,role,${withPerson ? 'person_id,' : ''}raw_text,at${withExtra ? ',extra' : ''}`
  try {
    const rows = db.prepare(`SELECT ${cols} FROM raw_meta WHERE at>=? AND tombstone=0 ORDER BY at DESC LIMIT 800`).all(since)
    return rows.map((r) => ({ person_id: '', ...r, extra: String(r.extra ?? '') }))
  } catch { return null }
}

/** `raw_meta` 有没有这一列（老库 / 手工建的测试表；缺列就降级，不硬失败） */
function hasRawMetaColumn(db, name) {
  try {
    return db.prepare('PRAGMA table_info(raw_meta)').all().some((c) => String(c.name) === String(name))
  } catch { return false }
}

/** 这一行是不是「跨房发送镜像」写出来的（`extra.crossRoom === true`，契约 §16.3） */
function isCrossRoomRow(row) {
  const raw = String(row?.extra ?? '').trim()
  if (!raw) return false
  try { return JSON.parse(raw)?.crossRoom === true } catch { return false }
}

/** 一行正文的清洗（去时间信封 / 去渠道信封 / 去换行符），两条摘要通路共用 */
function cleanDigestText(raw) {
  return cleanChannelEnvelope(String(raw ?? '').replace(PREFIX, '')).replace(/⏎/g, ' ').replace(/\s+/g, ' ').trim()
}

export function buildDigest(db, {
  now = Date.now(), hours = 12, maxChars = DIGEST_BUDGET,
  cfg = {},
  // P0-A 的直调签名（老调用方/既有测试）：给了这些就内部构造 classifyQQRoom 当兜底
  owner = null, trustedDirs = [],
  // 接缝（index.js 传 P0-A 的 classifyQQRoom 包装）；只有 qq 房 + 人级 unknown 时才调用
  roomIdentity = null,
  // P1-A″（2026-11-29）：她自己的人格标识（`self:<uuid>`），由调用方从人格层取。
  // 给了 → self 行渲染成 `我(self:xxxxxxxx)：…`（第一人称 + 短标识，她一眼知道那是她自己说的）；
  // 没给/取不到 → 退回 `roleDisplay()` 的旧渲染（**不丢行**）。
  selfId = '',
} = {}) {
  const selfLineLabel = selfShortLabel(selfId)
  const since = Number(now) - hours * 3600 * 1000
  // person_id 是阶段 4 才补的列：没有就退回旧行为（按 role 渲染，不过滤第三方；qq 房仍走房间级判定）
  const withPerson = hasPersonIdColumn(db)
  const fetched = fetchDigestRows(db, since)
  if (fetched === null) return ''
  const rows = fetched

  // 房间级判定（同一 cwd 只判一次）：优先用注入的 roomIdentity，否则用 P0-A 的 classifyQQRoom
  const identityMemo = new Map()
  const roomVerdict = (cwd) => {
    const key = trimSlash(cwd)
    if (identityMemo.has(key)) return identityMemo.get(key)
    let verdict = null
    try {
      if (typeof roomIdentity === 'function') {
        const v = roomIdentity(cwd)
        if (v === true) verdict = { decided: true, isOwner: true, source: '' }
        else if (v && typeof v === 'object') verdict = { decided: true, isOwner: v.isOwner === true, source: String(v.source ?? '') }
        else if (v === false) verdict = { decided: true, isOwner: false, source: '' }
      } else {
        // 直调兼容：用 P0-A 的实现（db/owner/trustedDirs 都可缺；缺了就是 fail-closed）
        const v = classifyQQRoom(cwd, { db, owner, trustedDirs })
        verdict = { decided: true, isOwner: v?.isOwner === true, source: String(v?.source ?? '') }
      }
    } catch { verdict = { decided: false, isOwner: false, source: '' } }  // 抛错 → 不兜底（只计数）
    identityMemo.set(key, verdict)
    return verdict
  }

  const groups = new Map()       // 房间 key → 正文行（普通房间）
  const groupSegs = new Map()    // 群段标签 → 候选行（群房：先收集，最后按「每段至少 1 条」分配名额）
  const groupSegOrder = []       // 群段的出现顺序（= 最近活跃顺序，rows 是 at DESC）
  const seen = new Set()
  const notices = new Map()      // 人粒度第三方：来源标签 → 条数（**全流程唯一**）
  const noticeRooms = new Map()  // 房间名 → 人粒度第三方条数
  const privateNotices = new Map() // qq 房房间级判定为「不是主人」的来源标识 → 条数（P0-A 段）

  for (const r of rows) {
    const room = roomOf(r.cwd); if (!room) continue
    const role = normalizeRole(r.role); if (role !== ROLE.USER && role !== ROLE.SELF) continue
    const text = cleanDigestText(r.raw_text)
    if (!text || seen.has(text)) continue
    seen.add(text)
    const isGroupRoom = room.key === 'group'
    let cls = withPerson
      ? classifyPersonRow(r, cfg)
      // 没有身份列 → 判不出人，只按 role 认「她 / 别人」；群房一律不叫主人（D12 第一步不依赖身份列）
      : { kind: role === ROLE.SELF ? 'self' : 'legacy', source: '' }

    // ① 人级优先：**只有 qq 房**的人级 unknown 才回落到房间级（RT-06 修 1：别"顺手修 home"）
    if (cls.kind === 'unknown' && room.key === 'qq') {
      const v = roomVerdict(r.cwd)
      if (v?.decided && v.isOwner) cls = { kind: 'owner', personId: '', groupId: '', source: '' }
      else cls = { kind: 'private-unknown', personId: '', groupId: '', source: v?.source || sourceOf(r.cwd) }
    }

    // ② 群房：群上下文要给她看（她要在群里接话）→ 进【群】段；但说话人绝不冒认主人
    if (isGroupRoom) {
      const seg = groupSegmentLabel(r.person_id)
      // P1-C：群段里她自己的行同样第一人称 + 短标识（`我(self:xxxxxxxx)`），
      // 否则她在群里读到 `[群·<号>] 汐：…` 会当成别人/系统替她说的（与 ⑤ 同一根因）。
      // owner 行一个字不动（仍是 `主人`），群友仍是 `群友`；拿不到标识 → 退化回 roleDisplay。
      const who = cls.kind === 'self'
        ? ((role === ROLE.SELF && selfLineLabel) ? `我(${selfLineLabel})` : roleDisplay(role))
        : (cls.kind === 'owner' ? roleDisplay(role) : '群友')
      if (!groupSegs.has(seg)) { groupSegs.set(seg, []); groupSegOrder.push(seg) }
      const arr = groupSegs.get(seg)
      if (arr.length < LINES_PER_GROUP) arr.push(`[${seg}] ${who}：${text.slice(0, 60)}`)
      continue
    }

    // ③ qq 房房间级判为不是主人（含判不出）：按 P0-A 语义只计数，来源用 `qq:private:<id>` 这类标识
    if (cls.kind === 'private-unknown') {
      privateNotices.set(cls.source, (privateNotices.get(cls.source) ?? 0) + 1)
      continue
    }

    // ④ 只计数：明确的第三方 + 其它房间的身份未知（D11=A「其余只计数」，同一张 Map、同一行提示）
    if (cls.kind === 'third' || cls.kind === 'unknown') {
      notices.set(cls.source, (notices.get(cls.source) ?? 0) + 1)
      noticeRooms.set(room.label, (noticeRooms.get(room.label) ?? 0) + 1)
      continue
    }

    // ⑤ 进正文：self / owner / legacy（没有身份列的老库按 role 渲染，行为与改前一致）
    // P1-A″：她自己的行改成第一人称 + 人格短标识 —— 否则她在摘要里读到「汐：你好呀」会当成
    // 别人/系统替她说的话（2026-11-29 人格割裂的根因）。owner / legacy 行一个字都不动。
    const who = (role === ROLE.SELF && selfLineLabel) ? `我(${selfLineLabel})` : roleDisplay(role)
    const list = groups.get(room.key) ?? []
    if (list.length < LINES_PER_ROOM) list.push(`${who}：${text.slice(0, 60)}`)
    groups.set(room.key, list)
  }

  // 群房名额分配：每段先保 1 条，再按段序补第 2 条；被总上限挤掉的段要留痕（RT-06 修 2）
  const segs = groupSegOrder.slice(0, LINES_GROUP_ROOM)
  const droppedSegs = groupSegOrder.slice(LINES_GROUP_ROOM)
  let droppedGroupLines = 0
  for (const seg of droppedSegs) droppedGroupLines += (groupSegs.get(seg) ?? []).length
  const allot = new Map(segs.map((seg) => [seg, 1]))
  let spare = LINES_GROUP_ROOM - segs.length
  for (let i = 1; i < LINES_PER_GROUP && spare > 0; i++) {
    for (const seg of segs) {
      if (spare <= 0) break
      if ((groupSegs.get(seg)?.length ?? 0) > i) { allot.set(seg, i + 1); spare -= 1 }
    }
  }
  const groupLines = []
  for (const seg of segs) groupLines.push(...(groupSegs.get(seg) ?? []).slice(0, allot.get(seg) ?? 0))
  if (groupLines.length) groups.set('group', groupLines)

  const parts = []
  for (const room of ROOMS) {
    const list = groups.get(room.key); if (!list?.length) continue
    parts.push(`【${room.label}】${list.join(' / ')}`)
  }
  const extras = droppedGroupLines > 0
    ? [`另有 ${droppedGroupLines} 条来自 ${droppedSegs.length} 个群（群段上限 ${LINES_GROUP_ROOM}，正文只保留最近的若干群）`]
    : []
  const notice = renderMergedNotice({ person: notices, priv: privateNotices, rooms: noticeRooms, extras, maxChars })
  if (!parts.length && !notice) return ''
  const header = '今天各处发生了什么：'
  // 预算：超预算**先裁正文**，提示行整段保留（先按提示行长度预留）
  const reserved = notice ? notice.length + 1 : 0
  const roomBudget = Math.max(0, maxChars - header.length - reserved)
  let body = parts.length ? `\n${parts.join('\n')}` : ''
  if (body.length > roomBudget) body = roomBudget > 1 ? `${body.slice(0, roomBudget - 1)}…` : ''
  return `${header}${body}${notice ? `\n${notice}` : ''}`
}

/** 群摘要预算：非 owner 会话 ≤250 字 */
export const DIGEST_SHARE_BUDGET = 250
/**
 * **每房最多 5 条跨房记录**（契约 §16.1，D-X6，主人 2026-11-29 20:45 原话「每房最多 5 条」）。
 *
 * 这是**字面闸**，与上面的 250 字预算**是两道不同的闸**：字数预算在行短的时候能塞 7–8 条，
 * 只靠它就不满足主人的口径。判据只看跨房镜像行（`extra.crossRoom === true`），
 * **计数按房（目标房 cwd）分开**：某房第 `MAX+1` 条起**跳过这一行（`continue`）**，循环继续往下取别的行。
 *
 * ⚠ 按房 vs 全局（lead 三审 C2）：全局单计数器会让「房 A 被房 B 挤掉」（实测 B 有 5 条时 A 只剩 2 条），
 * 与主人「**每房**最多 5 条」的字面口径不符 ⇒ 这里用 `Map<cwd, count>`。
 *
 * ⚠ 为什么是 `continue` 而不是 `break`（lead 2026-11-29 21:1x 裁定）：取行按 `at DESC`（新的在前），
 * 跨房镜像行通常最靠前；`break` 是「一票否决」，会把第 6 条之后**所有更早的行**（含主人行、
 * 其它房间的正常行）一起吞掉 —— profile 现在走 `self` 档看不出问题，但 `full` 档还活着
 * （`shareConfig` 认它，随时可能被写回去），那就会埋一颗"改回 full 才炸"的雷。
 * `continue` 只丢「超额的跨房行」，其它行照常进 ⇒ 与主人「每房最多 5 条」的口径完全一致。
 * 回归锁见 `tests/xroom-mirror.test.mjs` 第 10 组（8 条跨房 + 更早的 2 条普通行，`full` 档两条必须仍在）。
 */
export const DIGEST_SHARE_MAX_CROSS_ROOM = 5
/** 群摘要表头（短，省预算；不提"第三方"字样，免得模型以为有原文可查） */
export const DIGEST_SHARE_HEADER = '近期共享（只含主人与汐的近话，供你接上话头）：'

/**
 * **群摘要**（非 owner 会话用）：跨房记忆共享，但只共享「主人原话 + 她自己的行」。
 *
 * 口径（与 owner 摘要**共用**同一份取行/清洗/去重/预算逻辑，不另写一套）：
 * - 只收 `role IN ('self','self-thought')`（她）+ `role='user' AND person_id='person:owner'`（主人）；
 *   **第三方一行都不进**（群友 / 陌生人 / 身份未知）：既不进正文，也不出计数提示行
 *   —— 群会话里给一个陌生人看"有多少条别人的消息"也是泄露。
 * - 每行带来源前缀，直接复用检索侧同一份 `roomSourceLabel()`（`[家]` / `[私聊·<号>]` / `[群·<群号>]` / …）；
 * - 正文先过 `maskSensitive()`（B-1 那套判据：口令 / 证件 / 卡号 / 住址 / ≥16 位长数字）；
 * - 预算 `maxChars`（默认 250）按**最终字符串长度**算，表头也计入；连一行都放不下就返回空（不注入空块）。
 *
 * @param {object} db
 * @param {object} [opts]
 * @param {number} [opts.now]
 * @param {number} [opts.hours=12] 窗口
 * @param {number} [opts.maxChars=DIGEST_SHARE_BUDGET]
 * @param {'full'|'self'} [opts.mode='full'] `self` = 只她自己的行
 * @param {string} [opts.selfId=''] 她自己的人格标识（`self:<uuid>`，由调用方从人格层取）。
 *   给了 → 她的行渲染成 `我(self:xxxxxxxx)：…` / 想法行 `我·想(self:xxxxxxxx)：…`；
 *   没给/取不到 → 退回 `roleDisplay()` 的旧渲染（**不丢行、绝不输出半句 `我(`**）。
 * @returns {{text:string, chars:number, sources:string[], ownerLines:number, selfLines:number,
 *   thirdPartyLines:number, thirdPartySkipped:number}} `thirdPartyLines` 恒 0（进正文的第三方行数）
 */
export function buildSharedDigest(db, { now = Date.now(), hours = 12, maxChars = DIGEST_SHARE_BUDGET, mode = 'full', cfg = {}, selfId = '' } = {}) {
  const shareMode = mode === 'self' ? 'self' : 'full'
  // P1-C：与 owner 摘要 / 群段共用同一份短标识规则（`selfShortLabel`），不新造第二套。
  const selfLineLabel = selfShortLabel(selfId)
  const out = { text: '', chars: 0, sources: [], ownerLines: 0, selfLines: 0, thirdPartyLines: 0, thirdPartySkipped: 0 }
  const since = Number(now) - hours * 3600 * 1000
  const rows = fetchDigestRows(db, since)
  if (!rows) return out

  const seen = new Set()
  const cand = []          // [{ prefix, who, line, kind }]
  // 字面闸：**按房计数**（契约 §16.1「每房最多 5 条」）—— key 是目标房 cwd。
  // 全局单计数器会让房 A 被房 B 挤掉（lead 三审 C2 抓到：房 A 只剩 2 条）。
  const crossRoomUsed = new Map()   // cwd -> 已收条数
  // 2026-11-29（D15）：主人判定与 `buildDigest` 同口径 —— 都走 `classifyPersonRow`。
  // 之前这里写的是字面相等 `pid === 'person:owner'`，于是「主人自己的邮箱行」
  // （`person:contact:email:<主人邮箱>`，以及归一后的 `qq:<主人邮箱>`）在群/共享摘要里被当成第三方。
  // 没有 person_id 列的老库仍退回旧行为（按 role + 字面 person:owner 判），不吃新口径的空。
  const withPerson = hasPersonIdColumn(db)
  for (const r of rows) {
    const role = normalizeRole(r.role)
    const isSelf = role === ROLE.SELF || role === ROLE.SELF_THOUGHT
    const pid = String(r.person_id ?? '')
    const isOwnerRow = !isSelf && role === ROLE.USER
      && (withPerson ? classifyPersonRow(r, cfg).kind === 'owner' : pid === OWNER_PERSON_ID)
    // 第三方：一律不进（正文不写、计数也不写）
    if (!isSelf && !isOwnerRow) { out.thirdPartySkipped += 1; continue }
    if (shareMode === 'self' && !isSelf) continue
    if (!roomOfKind(r.cwd)) continue                       // 认不出的房间不进（与 owner 摘要同一套房间表）
    const text = cleanDigestText(r.raw_text)
    if (!text) continue
    // 契约 §16.1（D-X6）：跨房镜像行**每房**最多 5 条 —— 该房第 6 条起只跳过**这一行**（`continue`，
    // 不终止循环：更早的主人行 / 其它房间的正常行必须照常进；`break` 会连它们一起吞掉）
    if (isCrossRoomRow(r)) {
      const key = trimSlash(r.cwd)
      const used = Number(crossRoomUsed.get(key) ?? 0)
      if (used >= DIGEST_SHARE_MAX_CROSS_ROOM) continue
      crossRoomUsed.set(key, used + 1)
    }
    const masked = maskSensitive(text).text                // 先遮再截，避免把占位符截断
    const prefix = roomSourceLabel({ cwd: r.cwd, person_id: pid, role: r.role })
    // P1-C：她的行第一人称 + 短标识；想法行保留「想」的语义（`我·想(...)`）。
    // 拿不到标识 → 退回 roleDisplay（`汐` / `汐·想`），一行都不丢。
    const who = isSelf
      ? (selfLineLabel ? `我${role === ROLE.SELF_THOUGHT ? '·想' : ''}(${selfLineLabel})` : roleDisplay(role))
      : '主人'
    const line = `${prefix} ${who}：${masked.slice(0, 60)}`
    const key = `${prefix}|${masked.slice(0, 60)}`
    if (seen.has(key)) continue
    seen.add(key)
    cand.push({ prefix, line, kind: isSelf ? 'self' : 'owner' })
  }
  if (!cand.length) return out

  const parts = [DIGEST_SHARE_HEADER]
  let used = DIGEST_SHARE_HEADER.length
  for (const c of cand) {
    if (used + 1 + c.line.length > maxChars) break
    parts.push(c.line)
    used += 1 + c.line.length
    if (c.kind === 'self') out.selfLines += 1; else out.ownerLines += 1
    if (!out.sources.includes(c.prefix)) out.sources.push(c.prefix)
  }
  if (parts.length === 1) return out                       // 预算连一行都放不下 → 不注入空块
  out.text = parts.join('\n')
  out.chars = out.text.length
  return out
}

/** 自我近况预算：≤150 字 */
export const SELF_RECAP_BUDGET = 150
/** 自我近况表头（短；这块是"兜底"，不是摘要的替代） */
export const SELF_RECAP_HEADER = '【自我近况】'

/**
 * **自我近况**（兜底块）：只装**她自己的行**，给非 owner 会话在「摘要里没有主人行」时用。
 *
 * 与 A（`buildSharedDigest`）的分工：A 有主人原话时已经够她接话头了，C 只在 A 只剩她自己（或为空）
 * 的时候补一块 —— 免得同一份预算里两处重复她自己的话。
 *
 * 口径：
 * - 只收 `role IN ('self','self-thought')` 且 `person_id` 为空或 `person:owner` 的行
 *   （`person_id` 为空的自己行是老库/未回填形态，按她自己的处理；**第三方的行仍然不进**）；
 * - 窗口默认 **24h**（比 A 的 12h 宽：她自己说话本来就比主人稀）；
 * - 每行 `房间前缀 + 正文前 60 字`（前缀复用检索侧同一份 `roomSourceLabel()`），正文过 `maskSensitive()`；
 * - `cwd` 给了就把**当前房间**的行排到后面（本房间的话已在对话里，跨房接话头更有用）；
 * - 预算 `maxChars`（默认 150）按最终字符串长度算，表头计入；连一行都放不下 → 返回空。
 *
 * @param {string} [opts.selfId=''] 她自己的人格标识（同上：给了 → `我(...)` / `我·想(...)`；
 *   没给/取不到 → 退回 `roleDisplay()` 的 `汐` / `汐·想`，**绝不输出半句 `我(`**）
 * @returns {{text:string, chars:number, lines:number, sources:string[], skippedForeign:number}}
 */
export function buildSelfRecap(db, { now = Date.now(), hours = 24, maxChars = SELF_RECAP_BUDGET, cwd = '', selfId = '' } = {}) {
  const out = { text: '', chars: 0, lines: 0, sources: [], skippedForeign: 0 }
  // P1-C：同一份短标识规则（`selfShortLabel`）
  const selfLineLabel = selfShortLabel(selfId)
  const since = Number(now) - hours * 3600 * 1000
  const rows = fetchDigestRows(db, since)
  if (!rows) return out
  const here = trimSlash(cwd)
  const seen = new Set()
  const cand = []
  for (const r of rows) {
    const role = normalizeRole(r.role)
    if (role !== ROLE.SELF && role !== ROLE.SELF_THOUGHT) { out.skippedForeign += 1; continue }
    const pid = String(r.person_id ?? '')
    if (pid && pid !== OWNER_PERSON_ID) { out.skippedForeign += 1; continue }
    if (!roomOfKind(r.cwd)) continue
    const text = cleanDigestText(r.raw_text)
    if (!text) continue
    const masked = maskSensitive(text).text
    const slice = masked.slice(0, 60)
    const prefix = roomSourceLabel({ cwd: r.cwd, person_id: pid, role: r.role })
    // P1-C：她的行第一人称 + 短标识（想法行 `我·想(...)`）；拿不到 → 退回 `汐` / `汐·想`
    const who = selfLineLabel
      ? `我${role === ROLE.SELF_THOUGHT ? '·想' : ''}(${selfLineLabel})`
      : roleDisplay(role)
    const line = `${prefix} ${who}：${slice}`
    if (seen.has(line)) continue
    seen.add(line)
    // 当前房间排最后（那里的对话她本来就看得见）
    cand.push({ line, prefix, isHere: trimSlash(r.cwd) === here })
  }
  if (!cand.length) return out
  cand.sort((a, b) => Number(a.isHere) - Number(b.isHere))
  const parts = [SELF_RECAP_HEADER]
  let used = SELF_RECAP_HEADER.length
  for (const c of cand) {
    if (used + 1 + c.line.length > maxChars) break
    parts.push(c.line)
    used += 1 + c.line.length
    out.lines += 1
    if (!out.sources.includes(c.prefix)) out.sources.push(c.prefix)
  }
  if (parts.length === 1) return out
  out.text = parts.join('\n')
  out.chars = out.text.length
  return out
}
