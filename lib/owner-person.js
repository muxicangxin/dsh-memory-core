/**
 * 人粒度判定（2026-11-28 P2：D11=A 摘要按人过滤 / D12=A 群聊标签与拆段 / D14=C 日结按人归纳）
 *
 * **唯一真源**：一条 `raw_meta` 行到底算「她的 / 主人的」还是「第三方」，只在这里判一次；
 * `lib/inject/digest.js`（摘要）与 `lib/consolidate/daily.js`（日结）都调它，不再各写一套 SQL。
 *
 * 规则（主人裁定，2026-11-28）：
 *   1. `role IN ('self','self-thought')` → **算她**。
 *      她的行 `person_id` 恒为空（生产 home 房实测 self 2117 + self-thought 3775 行 person_id 全空），
 *      **绝不能只按 person_id 收**，否则她自己的话全丢。
 *   2. `role='user'` 且 `person_id` 命中「主人身份集」→ **算主人**。
 *   3. 其余 → 第三方（别人的私聊 / 互动通知 / 别人的邮件 / 陌生人 QQ / 群友）。
 *
 * 主人身份集 = `person:owner`（写入侧按 `contact_bindings` 把主人的 QQ 号与两个邮箱解析成
 * person:owner；**具体号/邮箱不落源码**，见 lib/config.js 的 ownerQQ / ownerEmails）+ 配置项
 * `digest.ownerPersonIds`
 * （默认 `['person:contact:qq:样例主号','person:contact:qq:样例小号']`：抖音私信里她自己的两个别名，
 * 这两个别名没进 contact_bindings，只能落配置兜；**不写死在判定路径里**）。
 *
 * 兼容：`raw_meta.person_id` 是阶段 4 才补的列，老库/老测试的手工表可能没有 → 所有调用方先用
 * `hasPersonIdColumn(db)` 探一次，没有就退回旧行为（按 role 判，别把历史数据全丢掉）。
 */
import { normalizeRole, ROLE } from './roles.js'
import { parsePersonId } from './person/id.js'
import { buildContactPersonId, classifyPersonIdShape, normalizeLegacyPersonId } from './store/person-id.js'

export const OWNER_PERSON_ID = 'person:owner'

/**
 * 主人身份集里「非 person:owner」的那部分**默认值 = 空**（2026-11-28 RT-05 返工修正）。
 *
 * 上一版预置了 `person:contact:qq:样例主号` / `样例小号`（抖音显示名兜底产物），红队反例证明这是 fail-open：
 * 显示名不唯一 —— 任何陌生人在抖音把昵称改成同一个名字，写出来的 `person_id` 就一模一样，
 * 于是「真主人」和「冒充者」两行都被渲染成「主人：」。这与 `lib/owner.js:1-9`「禁止靠昵称判定」直接冲突。
 *
 * 现在的口径（D-RT-34 / D15，2026-11-29 复核）：**只认能指到"某一个人"的标识** ——
 *   - 可当硬身份：`person:owner`、纯数字 QQ 号、合法邮箱；
 *   - **不可**当硬身份：名称类（中文昵称 / `douyin` 这种短标签）、`dmc_*` 会话 id（本质是名称的哈希，
 *     谁把昵称改成同一个就能撞上）、`notify:*` 通知 id（只代表一条通知）、群级 `group:<群号>`。
 * 前两类即使写进配置也一律拒绝，由 `rejectedOwnerPersonIdsOf()` 暴露出来可审计。
 * **想让抖音里的她算主人，靠配 `dmc_*` 是不行的**（那不是唯一的人身份）；正确做法是配机器可验证的
 * 唯一标识（数字号 / 邮箱），或等 persona 侧给出稳定的人 id。
 */
export const DEFAULT_OWNER_PERSON_IDS = Object.freeze([])

/** `person:contact:qq:group:<群号>`：群消息的 person 是**群级**的，没有成员级身份 */
const GROUP_PERSON_RE = /^person:contact:qq:group:(\d+)$/

/**
 * 「像机器标识」的形态：纯数字号（≥5 位）或 ≥8 位的 ASCII 标识（`dmc_…` / `notify:ntf_…` / uuid…）。
 *
 * ⚠ 2026-11-29（D-RT-34 / D15）起，**这个正则只用来区分"名称类"**（`isNameLikeContactId` 用它反判），
 * 它已经**不再**代表"可当身份" —— 硬身份的判定在 `lib/store/person-id.js:classifyPersonIdShape()`
 * （`dmc_*` / `notify:*` 都硬性 `hardId=false`）。改动这一处前请先读那条口径。
 */
const MACHINE_ID_RE = /^(?:\d{5,}|[A-Za-z0-9_.:-]{8,})$/

const str = (v) => String(v ?? '').trim()

/** 提示行里「身份没解析出来」的来源标签（与第三方共用同一条计数行，但分类可区分） */
export const UNKNOWN_SOURCE_LABEL = '未知来源'

/** 是不是「名称类」联系人 id（中文昵称 / 短显示名兜底）；含 `@` 的邮箱一律不算名称类 */
export function isNameLikeContactId(contactId) {
  const s = str(contactId)
  if (!s) return true
  if (s.includes('@')) return false
  return !MACHINE_ID_RE.test(s)
}

/**
 * 是不是「硬身份」（可安全当主人判定依据的 person id）。
 * `person:owner` 直接算；`person:contact:<channel>:<id>` 看 id 形态：邮箱 / 数字号 / 机器 id 算硬身份，名称类不算。
 */
export function isHardPersonId(personId) {
  const pid = str(personId)
  if (!pid) return false
  // 唯一真源：lib/store/person-id.js 的 classifyPersonIdShape（硬线见那里的注释）
  // 注意：配置里**必须写规范拼法**（`person:contact:email:<址>`），脏形态（`qq:<邮箱>` / `mail:<址>`）
  // 不算硬身份 —— 行级判定才会做归一（classifyPersonRow），配置层不放宽。
  return classifyPersonIdShape(pid).hardId
}

/** 配置里写的主人身份（原样，过滤前；给「哪些被拒」的审计用） */
function rawOwnerPersonIdsOf(cfg = {}) {
  const src = cfg && typeof cfg === 'object' ? cfg : {}
  const nested = src.digest && typeof src.digest === 'object' ? src.digest : {}
  const raw = nested.ownerPersonIds ?? src.ownerPersonIds
  const list = Array.isArray(raw) ? raw : DEFAULT_OWNER_PERSON_IDS
  return list.map(str).filter(Boolean)
}

/**
 * 解析主人身份集（永远包含 `person:owner`）—— **只收硬身份**（见 isHardPersonId）。
 * 支持 `cfg.digest.ownerPersonIds`（推荐）与顶层 `cfg.ownerPersonIds`（便捷写法）；非法值回落默认，不抛。
 *
 * @param {object} cfg 插件级配置（loadConfig() 的产物）
 * @returns {string[]} 去重后的 person id 列表（名称类已被拒，见 rejectedOwnerPersonIdsOf）
 */
export function ownerPersonIdsOf(cfg = {}) {
  const out = [OWNER_PERSON_ID]
  for (const id of rawOwnerPersonIdsOf(cfg)) {
    if (!isHardPersonId(id)) continue
    if (!out.includes(id)) out.push(id)
  }
  return out
}

/**
 * 主人的**邮箱身份**（内部用；不进 ownerPersonIdsOf，避免改对外清单与启动日志计数）。
 *
 * 与 `seedOwnerPeople` 同口径：配置的 `ownerEmails` + `<ownerQQ>@qq.com`。
 * 为什么要单独一支：`raw_meta.person_id` 里主人自己的邮件行写的是 `person:contact:email:<址>`，
 * 不是 `person:owner`；不认它就等于把主人降级成陌生人（摘要/日结会少认那几行）。
 */
function ownerEmailPersonIdsOf(cfg = {}) {
  const src = cfg && typeof cfg === 'object' ? cfg : {}
  const qq = str(src.ownerQQ)
  const out = []
  // 身份串一律由唯一真源的构造器产出（D16 静态闸门：lib/ 里不许再自拼 `person:contact:`）
  if (Array.isArray(src.ownerEmails)) for (const e of src.ownerEmails) { const v = str(e).toLowerCase(); if (v) out.push(buildContactPersonId({ channel: 'email', contactId: v })) }
  if (/^\d{5,20}$/.test(qq)) out.push(buildContactPersonId({ channel: 'email', contactId: `${qq}@qq.com` }))
  return out
}

/** 配置里被拒的「名称类」主人身份（不参与判定，只用于审计/报告：让人看得见「配了但没生效」） */
export function rejectedOwnerPersonIdsOf(cfg = {}) {
  return rawOwnerPersonIdsOf(cfg).filter((id) => !isHardPersonId(id))
}

/**
 * 启动日志用的「生效主人身份集」摘要（2026-11-28 RT-06 修 3，给主控/合入后做一致性核对留锚点）。
 *
 * 一行就能核对两件事：memory 侧到底认哪些 `person_id`（= 摘要/日结的判定输入），
 * 以及配置里有没有被拒的名称类（配了但没生效，不静默）。
 * 例：`摘要主人身份 3 条（硬身份 2 / 拒名称 1；person:owner + person:contact:qq:9100000001）`
 *
 * @param {object} cfg 插件级配置
 * @returns {{line:string, hard:string[], rejected:string[], total:number}}
 */
export function ownerIdentitySummary(cfg = {}) {
  const hard = ownerPersonIdsOf(cfg)
  const rejected = rejectedOwnerPersonIdsOf(cfg)
  const shown = hard.slice(0, 4).join(' + ')
  const more = hard.length > 4 ? ` + …（共 ${hard.length}）` : ''
  const line = `[memory] 摘要主人身份 ${hard.length} 条（硬身份 ${hard.length} / 拒名称 ${rejected.length}；${shown}${more}）`
  return { line, hard, rejected, total: hard.length }
}

/** 群号：`person:contact:qq:group:<群号>` → 群号；其它（含空）→ '' */
export function groupIdOfPerson(personId) {
  const m = GROUP_PERSON_RE.exec(str(personId))
  return m ? m[1] : ''
}

/**
 * 当前库有没有 `raw_meta.person_id` 列。
 * 没有 → 所有调用方退回「按 role 判」的旧行为（老库/手工建表的老测试都走这条）。
 */
export function hasPersonIdColumn(db) {
  try {
    return db.prepare('PRAGMA table_info(raw_meta)').all().some((c) => String(c.name) === 'person_id')
  } catch { return false }
}

/**
 * 行级判定（唯一真源）。
 *
 * @param {{role?:string,person_id?:string}} row 一行 raw_meta（至少要有 role / person_id）
 * @param {object} cfg 插件级配置（取 digest.ownerPersonIds）
 * @returns {{kind:'self'|'owner'|'group'|'unknown'|'third'|'other', personId:string, groupId:string, source:string}}
 *   kind：
 *     self    她自己（self / self-thought）
 *     owner   主人
 *     group   群友（person 是群级 `group:<群号>`，没有成员身份）
 *     unknown role=user 但 person_id 为空（写入时身份没解析出来：老数据 / 未配置身份的渠道）——
 *             **不认主人、也不进正文，只计数**（D11=A「其余只计数」，RT-05 修 1；群房例外见 digest.js D12）
 *     third   明确的第三方（别人的私聊、通知、邮件、陌生人）
 *     other   非对话角色（具/果/步/量…），摘要与日结都不用
 */
export function classifyPersonRow(row, cfg = {}) {
  const role = normalizeRole(row?.role)
  const rawPid = str(row?.person_id)
  // 2026-11-29：历史拼法/脏形态先归一再判 —— `contact:mail:<址>` → `contact:email:<址>`，
  // `contact:qq:<址>`（邮箱塞进 qq 位）→ `contact:email:<址>`。归一不出来就用原值（行为不变）。
  const personId = normalizeLegacyPersonId(rawPid) || rawPid
  if (role === ROLE.SELF || role === ROLE.SELF_THOUGHT) {
    return { kind: 'self', personId, groupId: groupIdOfPerson(personId), source: '' }
  }
  if (role !== ROLE.USER) {
    return { kind: 'other', personId, groupId: '', source: '' }
  }
  // 主人身份集只含硬身份（名称类在 ownerPersonIdsOf 里已被拒），所以这里不会因「同名」命中
  if (personId && ownerPersonIdsOf(cfg).includes(personId)) {
    return { kind: 'owner', personId, groupId: groupIdOfPerson(personId), source: '' }
  }
  // 主人自己的邮件行（`person:contact:email:<主人邮箱>`）也算主人 —— 名单来自配置，不落源码
  if (personId && ownerEmailPersonIdsOf(cfg).includes(personId)) {
    return { kind: 'owner', personId, groupId: '', source: '' }
  }
  const groupId = groupIdOfPerson(personId)
  if (groupId) return { kind: 'group', personId, groupId, source: `群·${groupId}` }
  // 身份没解析出来（person_id 为空）：**不认主人**，按「其余只计数」处理（D11=A 原文；RT-05 修 1）
  if (!personId) return { kind: 'unknown', personId: '', groupId: '', source: UNKNOWN_SOURCE_LABEL }
  return { kind: 'third', personId, groupId: '', source: personSourceLabel(personId) }
}

/**
 * 任务卡要求的共享入口：这条行算不算「她的 / 主人的」。
 * 严格口径（第三方 / 群友 / 身份未知都返回 false），与规则 1/2/3 一一对应。
 */
export function isOwnerPersonRow(row, cfg = {}) {
  const kind = classifyPersonRow(row, cfg).kind
  return kind === 'owner' || kind === 'self'
}

/**
 * 等价 SQL 片段（给日结这类要在库里过滤的调用方）：`(person_id IN (…) OR role IN ('self','self-thought'))`
 * 与 isOwnerPersonRow 同口径；`person_id` 的参数顺序与返回的 args 一一对应。
 *
 * @param {object} cfg 插件级配置
 * @param {{column?:string}} [opts] 列名（默认 person_id；调用方须先 hasPersonIdColumn 探过）
 * @returns {{sql:string, args:string[]}}
 */
export function ownerPersonSql(cfg = {}, { column = 'person_id' } = {}) {
  const ids = ownerPersonIdsOf(cfg)
  const col = String(column || 'person_id').replace(/[^A-Za-z0-9_]/g, '') || 'person_id'
  return {
    sql: `(${col} IN (${ids.map(() => '?').join(',')}) OR role IN ('self','self-thought'))`,
    args: ids,
  }
}

/** 邮箱脱敏：`9100000002@qq.com` → `26**********@qq.com`（提示行里不给人看完整地址） */
function maskEmail(addr) {
  const s = str(addr)
  const at = s.lastIndexOf('@')
  if (at <= 0) return s.slice(0, 12)
  const local = s.slice(0, at)
  const domain = s.slice(at)
  const head = local.slice(0, 2)
  return `${head}${'*'.repeat(Math.max(2, local.length - 2))}${domain}`
}

/**
 * 提示行用的「来源」标签（**只描述是谁，不带任何正文**）。
 * 群 → `群·<群号>`；通知 → `互动通知`；邮箱 → 脱敏地址；其它 → 渠道内 id（截 16 字）。
 */
export function personSourceLabel(personId) {
  const pid = str(personId)
  if (!pid) return UNKNOWN_SOURCE_LABEL
  if (pid === OWNER_PERSON_ID) return '主人'
  const parsed = parsePersonId(pid)
  if (!parsed) return pid.slice(0, 24)
  if (parsed.kind === 'owner') return '主人'
  const cid = str(parsed.contactId)
  if (!cid) return pid.slice(0, 24)
  const groupId = groupIdOfPerson(pid)
  if (groupId) return `群·${groupId}`
  if (cid.includes('@')) return maskEmail(cid)
  if (/^notify:/.test(cid)) return '互动通知'
  return cid.length > 16 ? `${cid.slice(0, 16)}…` : cid
}
