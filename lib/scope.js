/**
 * 记忆 scope（2026-11-06 P0）
 *
 * scope 是记忆的一等键：core（人格/规则）、owner（主人事实/隐私）、
 * contact（某联系人）、group（某个群）、public（公开/安全）。会话能看哪些层由 cwd/身份决定，
 * **不由模型传参决定**；工具层只认会话推导出的 scope，越权请求返回空并写审计。
 *
 * 兼容：现有 memories 行迁移后全部是 `scope_type='owner'`；owner 会话（home/主人私聊）
 * 继续看全量，行为不变。group 是 2026-11-09 新增的地基：只按群隔离，不做实时抽取。
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { isGroupCwd } from './owner.js'

/**
 * qq 根房：`/sdcard/DSHA/渠道/qq`（**精确等于**，不含子目录）。
 *
 * 它是历史遗留的统一投递房（生产 503 行、最后写于 2026-11-06），但**是一间普通 qq 房，不是主人房**。
 * 以前 profile 把它放进 `trustedDirs`，于是它靠 `classifyOwner` 的 trusted-dir 分支走进 owner：
 * 读取侧不遮盖、出站闸门整条跳过 —— 而闸门侧 `levelOfRow()` 一直把它判 external，三处口径不一致。
 * 这里给它一个**明确房间身份**，不再依赖配置：把它从 `trustedDirs` 拿掉之后它是 external，
 * 而不是掉进 unknown（unknown 会整条拦 + 写入降级 public，等于把这间房弄废）。
 */
export const QQ_ROOT_ROOM = '/sdcard/DSHA/渠道/qq'
/** qq 根房的稳定身份（写进 contactId / scopeId，便于溯源与按房聚合） */
export const QQ_ROOT_ROOM_ID = 'qq:root'

/** 五个合法 scope_type */
export const SCOPE_TYPES = Object.freeze(['core', 'owner', 'contact', 'group', 'public'])
const SCOPE_SET = new Set(SCOPE_TYPES)

/** 模型/调用方不许自己传 scope：工具层发现这些键就拒绝 */
export const SCOPE_ARG_KEYS = Object.freeze(['scope', 'scope_type', 'scopeType', 'scope_id', 'scopeId', 'allowedScopes', 'ownerScope', 'visibility'])

/** 从参数里找出非法 scope 键（返回第一个键名，没有返回 ''） */
export function findScopeArg(args) {
  if (!args || typeof args !== 'object') return ''
  for (const k of SCOPE_ARG_KEYS) if (Object.hasOwn(args, k)) return k
  return ''
}

/**
 * 从外部渠道 cwd 解析联系人：
 *   /sdcard/DSHA/渠道/douyin/123456      → { channel:'douyin', externalId:'123456', scopeId:'douyin:123456' }
 *   /root/qq-agent/QQ会话/私聊_1000000009 → { channel:'qq', externalId:'1000000009', scopeId:'qq:1000000009' }
 */
export function resolveExternalContact(cwd) {
  const p = String(cwd ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '')
  if (!p) return null
  let m = p.match(/\/渠道\/([^/]+)\/([^/]+)(?:\/|$)/)
  if (m && m[1] && m[2]) {
    // 目录名带后缀（`qq-私聊/123`、`qq-群/456`）时 channel 必须规范回 `qq`：
    // 否则同一联系人会产出 `qq:123` 与 `qq-私聊:123` 两个 scope_id，记忆按 scope 隔离就串了。
    const channel = /^qq-/.test(m[1]) ? 'qq' : m[1]
    return { channel, externalId: m[2], scopeId: `${channel}:${m[2]}` }
  }
  m = p.match(/私聊_([0-9]{5,})\/?$/)
  if (m) return { channel: 'qq', externalId: m[1], scopeId: `qq:${m[1]}` }
  // 抖音统一接待室（2026-11-14）：一个共享会话，不按联系人拆；固定为 douyin:others
  if (/\/渠道\/douyin\/?$/.test(p)) return { channel: 'douyin', externalId: 'others', scopeId: 'douyin:others' }
  return null
}

/**
 * 群 cwd → groupId（形如 `qq:<群号>`）。
 *
 * 新形态 `<groupCwd>/<群号>` 取最后一段纯数字；
 * 老形态 `群_<群号>` 沿用归档侧同样的取号方式（lib/ingest/archive.js:`room.match(/群_(\d+)/)`）；
 * 只剩根目录 `.../qq-群` 时退回整段 `qq-群`；都取不到给空串（该群视图看不到任何 group 行）。
 */
export function groupIdFromCwd(cwd) {
  const p = String(cwd ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '')
  if (!p) return ''
  const last = p.split('/').pop() ?? ''
  if (/^\d+$/.test(last)) return `qq:${last}`
  const legacy = last.match(/群_(\d+)$/)
  if (legacy) return `qq:${legacy[1]}`
  if (/(?:^|\/)qq-群$/.test(p)) return 'qq:qq-群'
  return ''
}

/**
 * 会话 → scope 视图。
 *
 * @param {object} opts
 * @param {string} opts.cwd 会话 cwd
 * @param {string} [opts.sessionId]
 * @param {boolean} [opts.isOwner] 调用方用既有 classifyOwner/isOwnerCwd 判定（home/主人私聊为 true）
 * @returns {{level:'owner'|'external'|'group'|'unknown', cwd:string, sessionId:string,
 *   contactId:string, channel:string, groupId:string, scopeTypes:string[], raw:'all'|'own'|'none',
 *   scopeType:string, scopeId:string, write:{scopeType:string,scopeId:string}}}
 */
export function scopeForSession({ cwd = '', sessionId = '', isOwner = false } = {}) {
  const path = String(cwd ?? '').trim().replace(/\/+$/, '')
  const sid = String(sessionId ?? '')
  if (isOwner === true) {
    return { level: 'owner', cwd: path, sessionId: sid, contactId: '', channel: '', scopeTypes: [...SCOPE_TYPES], raw: 'all', scopeType: 'owner', scopeId: '', write: { scopeType: 'owner', scopeId: '' } }
  }
  if (isGroupCwd(path)) {
    const gid = groupIdFromCwd(path)
    return {
      level: 'group', cwd: path, sessionId: sid, contactId: '', channel: 'qq',
      groupId: gid, scopeTypes: ['core', 'public', 'group'],
      raw: 'none',
      scopeType: 'group', scopeId: gid,
      write: { scopeType: 'group', scopeId: gid },
    }
  }
  // qq 根房（`/渠道/qq` 本身）：普通 qq 房，**不是** owner 房。只认精确等于：
  // `/渠道/qq-群/...`（群）与 `/渠道/qq-私聊/...`（他人私聊）分别走上面的 group 分支与下面的
  // resolveExternalContact，绝不会被这条吞掉（都带 `/` 或 `-` 后缀，字符串不相等）。
  if (path === QQ_ROOT_ROOM) {
    return {
      level: 'external', cwd: path, sessionId: sid,
      contactId: QQ_ROOT_ROOM_ID, channel: 'qq',
      scopeTypes: ['core', 'public', 'contact'],
      raw: 'own',
      scopeType: 'contact', scopeId: QQ_ROOT_ROOM_ID,
      write: { scopeType: 'contact', scopeId: QQ_ROOT_ROOM_ID },
    }
  }
  const ext = resolveExternalContact(path)
  if (ext) {
    return {
      level: 'external', cwd: path, sessionId: sid,
      contactId: ext.scopeId, channel: ext.channel,
      scopeTypes: ['core', 'public', 'contact'],
      raw: 'own',
      scopeType: 'contact', scopeId: ext.scopeId,
      write: { scopeType: 'contact', scopeId: ext.scopeId },
    }
  }
  // 未知 cwd：最小权限，只看 core/public；不读原话
  return { level: 'unknown', cwd: path, sessionId: sid, contactId: '', channel: '', scopeTypes: ['core', 'public'], raw: 'none', scopeType: 'owner', scopeId: '', write: { scopeType: 'public', scopeId: '' } }
}

/** 是否为 owner 级的全量视图（home / 主人私聊） */
export function isScopeOwner(scope) { return scope?.level === 'owner' }

/** SQL WHERE 片段：只允许 scope 内的行。owner 全量 → 1=1（保持老行为） */
export function scopeWhere(scope, { alias = '' } = {}) {
  if (!scope || scope.level === 'owner') return { sql: '1=1', params: [] }
  const a = alias ? `${String(alias)}.` : ''
  const types = Array.isArray(scope.scopeTypes) ? scope.scopeTypes.filter((t) => SCOPE_SET.has(t)) : []
  // contact/group 必须带 scope_id 精确匹配，不能混进 IN (...)：否则群 111 会看到群 222 的 group 行
  const simple = types.filter((t) => t !== 'contact' && t !== 'group')
  const clauses = []
  const params = []
  if (simple.length) {
    clauses.push(`${a}scope_type IN (${simple.map(() => '?').join(',')})`)
    params.push(...simple)
  }
  if (types.includes('contact')) {
    if (scope.contactId) { clauses.push(`(${a}scope_type='contact' AND ${a}scope_id=?)`); params.push(String(scope.contactId)) }
  }
  if (types.includes('group')) {
    if (scope.groupId) { clauses.push(`(${a}scope_type='group' AND ${a}scope_id=?)`); params.push(String(scope.groupId)) }
  }
  if (!clauses.length) return { sql: '0=1', params: [] }
  return { sql: `(${clauses.join(' OR ')})`, params }
}

/** JS 侧最终校验（SQL 之外的第二道闸） */
export function scopeAllows(scope, row) {
  if (!scope || scope.level === 'owner') return true
  const type = String(row?.scope_type ?? '')
  if (!scope.scopeTypes?.includes(type)) return false
  if (type === 'contact') return Boolean(scope.contactId) && String(row?.scope_id ?? '') === String(scope.contactId)
  if (type === 'group') return Boolean(scope.groupId) && String(row?.scope_id ?? '') === String(scope.groupId)
  return true
}

/** 原话/档案：owner 全量；external 只看自己房间；group/unknown 不给 */
export function rawAllowsCwd(scope, cwd) {
  if (!scope) return false
  if (scope.raw === 'all') return true
  if (scope.raw !== 'own' || !scope.cwd) return false
  const p = String(cwd ?? '').replace(/\/+$/, '')
  return p === scope.cwd || p.startsWith(`${scope.cwd}/`)
}

/** 原始档案 channel 过滤（qq/home/douyin…；owner 不强制） */
export function scopeRawChannel(scope) {
  if (!scope || scope.level === 'owner') return ''
  return String(scope.channel ?? '')
}

/**
 * 频道 → 可读「房间根」清单（契约 §12.3a，**唯一一份定义**）。
 *
 * 三个检索工具（`dy_archive_read` / `dy_memory_quote_search` / `dy_archive_research`）都从
 * `retrievalGate()` 拿这份清单，不许各自再写一套：门禁统一了、读取范围没统一，等于没统一。
 *
 * 注意：边界**只按 cwd 判**，不许用 `raw_meta.channel`——生产上该列恒为 `'qq'`
 * （`lib/ingest/archive.js` 的 `channelOf = () => 'qq'`），拿它判频道会把所有渠道当成 qq。
 */
export const CHANNEL_ROOM_ROOTS = Object.freeze({
  // qq：新布局拆成 `qq-群/<号>` / `qq-私聊/<号>`，老部署是 `QQ会话/私聊_<号>`，再加上 qq 根房。四根缺一都会让对应房型"失忆"。
  qq: Object.freeze(['/sdcard/DSHA/渠道/qq', '/sdcard/DSHA/渠道/qq-群', '/sdcard/DSHA/渠道/qq-私聊', '/root/qq-agent/QQ会话']),
  douyin: Object.freeze(['/sdcard/DSHA/渠道/douyin']),
  email: Object.freeze(['/sdcard/DSHA/渠道/email']),
  home: Object.freeze(['/sdcard/DSHA/生活/数据/home']),
})

/** 家（owner 房间根）：**只**对 owner 会话可读（契约 §12.3a） */
export const OWNER_HOME_ROOT = '/sdcard/DSHA/生活/数据/home'

/**
 * 她自己的话 / 想法（含旧显示名别名）—— public 档白名单的第 ① 条（契约 §12.3a-5）。
 * 口径与 `lib/roles.js` 的 `ROLE.SELF` / `ROLE.SELF_THOUGHT` 及 `ROLE_ALIASES` 一一对应：
 * 这里多一个值就是"多放一类行出来"，必须两边一起改并跑 `tests/e3-public-scope.test.mjs`。
 */
export const SELF_ROLE_VALUES = Object.freeze(['self', '汐', '她', 'self-thought', '汐·想', '想'])

/**
 * 群房 cwd 的 SQL 形态 —— 与 `lib/owner.js:GROUP_CWD_PATTERN`（`/qq-群(\/|$)|QQ群|群_/`）一一对应。
 * 三种真实形态：`<groupCwd>/<群号>`、老部署 `.../QQ群/...`、老部署 `.../群_<群号>`。
 * ⚠ 改这里必须同步 `GROUP_CWD_PATTERN`（否则"群聊可查"的口径会两套）。
 */
const GROUP_CWD_LIKES = Object.freeze(['%/qq-群', '%/qq-群/%', '%QQ群%', '%群\\_%'])

/**
 * public 档的行级白名单谓词（契约 §12.3a-5，D-E3-1=1b，主人 2026-11-29 19:05）。
 *
 * 非 owner 会话**只能看到**这三类行（白名单，不是黑名单）：
 *   ① 她自己的话与想法（`role ∈ SELF_ROLE_VALUES`，任何房间）；
 *   ② 群聊（全部群房，`cwd` 命中群房形态）；
 *   ③ **本房间**（`cwd = scope.cwd` 或在其子路径下，含对方说的话 —— 接话头要用）。
 * 其余一律不给：主人私聊房里除她自己以外的一切（主人原话 + 过程行 + 工具结果夹带的原话）、
 * 第三方私聊房、`cwd` 为空的 69 行、`role` 归一失败的 2 行（白名单天然排除）。
 *
 * **fail-closed 的两道保险**：
 *   - `cwd <> ''` 对所有分支生效 ⇒ 房间判不出来（空 cwd）时连"她自己的行"也不给；
 *   - ③ 只在 `scope.cwd` 非空**且不是 owner 级房间**时才拼进去（非 owner 会话不该以 owner 房为家，
 *     但配置写错时不靠"应该不会"兜）。
 *
 * 谓词要**下沉到 SQL**（契约 §12.4-6），由调用方 AND 进 WHERE；`alias` 用来生成第二种形态
 * （`raw_fts JOIN raw_meta m` 需要 `m.` 前缀，`FROM raw_meta` 用裸列）。
 *
 * @param {object|null} scope 会话 scope（只读 `cwd`）
 * @param {object} [opts]
 * @param {string} [opts.alias] 表别名（如 `'m'`）
 * @param {string[]} [opts.ownerDirs] owner 级房间目录（家 + 主人私聊房）
 * @returns {{sql:string, params:any[]}}
 */
export function publicRowWhere(scope, { alias = '', ownerDirs = [] } = {}) {
  const a = alias ? `${String(alias)}.` : ''
  const clauses = []
  const params = []
  // ① 她自己的话 / 想（任何房间）
  clauses.push(`${a}role IN (${SELF_ROLE_VALUES.map(() => '?').join(',')})`)
  params.push(...SELF_ROLE_VALUES)
  // ② 群聊（全部群房）
  clauses.push(`(${GROUP_CWD_LIKES.map(() => `${a}cwd LIKE ? ESCAPE '\\'`).join(' OR ')})`)
  params.push(...GROUP_CWD_LIKES)
  // ③ 本房间（含对方说的话）；本房间为空或是 owner 级房间 ⇒ 不拼这条
  const own = String(scope?.cwd ?? '').trim().replace(/[/\\]+$/, '')
  const ownerRoots = normalizeRoots([OWNER_HOME_ROOT, ...(Array.isArray(ownerDirs) ? ownerDirs : [])])
  const ownIsOwnerRoom = ownerRoots.some((r) => own === r || own.startsWith(`${r}/`))
  if (own && !ownIsOwnerRoom) {
    clauses.push(`(${a}cwd = ? OR ${a}cwd LIKE ? ESCAPE '\\')`)
    params.push(own, `${escapeLike(own)}/%`)
  }
  // fail-closed：空 cwd 一律不给（房间判不出来就不给任何行，含她自己的行）
  return { sql: `(${a}cwd <> '' AND (${clauses.join(' OR ')}))`, params }
}

/** 归一化房间根：去空白、去尾斜杠、丢空串（`/x/home` 与 `/x/home/` 视为同一根） */
export function normalizeRoots(list) {
  const arr = Array.isArray(list) ? list : (typeof list === 'string' && list.trim() ? [list] : [])
  const out = []
  for (const item of arr) {
    const p = String(item ?? '').trim().replace(/[/\\]+$/, '')
    if (p && !out.includes(p)) out.push(p)
  }
  return out
}

/**
 * 频道 → 房间根清单。
 * @returns {string[]|null} 已知频道 → 根清单；未知 / 空频道 → `null`（**不是**"不过滤"，调用方按 fail-closed 处理）
 */
export function channelRoomRoots(channel) {
  const ch = String(channel ?? '')
  if (!ch) return null
  const roots = CHANNEL_ROOM_ROOTS[ch]
  return roots ? [...roots] : null
}

/** LIKE 前缀里的通配符转义（房间名可能带 `_`，例如 `私聊_123`，不转义会被当单字符通配） */
function escapeLike(s) {
  return String(s).replace(/[\\%_]/g, (c) => `\\${c}`)
}

/**
 * cwd 根清单 → SQL 片段（契约 §12.4-6：过滤**必须**下沉到 SQL，禁止先取 N 行再在 JS 里筛）。
 *
 * 匹配按 `/` 目录边界（`cwd = root OR cwd LIKE 'root/%'`），所以 `/渠道/qq-群foo` 不会被
 * `/渠道/qq-群` 吞掉。
 *
 * @param {string[]|null} roots `null` = 不过滤（owner 全库）；`[]` = 不匹配任何行（fail-closed）
 * @param {object} [opts]
 * @param {string} [opts.alias] 表别名（如 `'m'`）
 * @param {string[]} [opts.exclude] 反向排除的目录（owner 级房间：家 / 主人私聊房）
 * @returns {{sql:string, params:any[]}}
 */
export function cwdRootsWhere(roots, { alias = '', exclude = [] } = {}) {
  if (roots === null) return { sql: '1=1', params: [] }
  const a = alias ? `${String(alias)}.` : ''
  const inc = normalizeRoots(roots)
  if (!inc.length) return { sql: '0=1', params: [] }
  const clauses = []
  const params = []
  const addClause = (list, negate) => {
    if (!list.length) return
    const sub = []
    for (const root of list) {
      sub.push(`${a}cwd = ?`, `${a}cwd LIKE ? ESCAPE '\\'`)
      params.push(root, `${escapeLike(root)}/%`)
    }
    clauses.push(`${negate ? 'NOT ' : ''}(${sub.join(' OR ')})`)
  }
  addClause(inc, false)
  addClause(normalizeRoots(exclude), true)
  return { sql: `(${clauses.join(' AND ')})`, params }
}

/**
 * 两段 WHERE 用 AND 合并（params 按顺序拼接）。
 *
 * `extra` 为空 ⇒ **原样返回**第一段：owner / global / channel 档生成的 SQL 与改前逐字节相同
 * （public 档是唯一会多拼一段的路径），这条是「owner 输出 diff=0」的机械保证。
 *
 * @param {{sql:string, params:any[]}} where 基础边界（cwd 根清单 / 1=1）
 * @param {{sql:string, params:any[]}|null|undefined} extra 行级白名单
 * @returns {{sql:string, params:any[]}}
 */
export function andWhere(where, extra) {
  if (!extra || !extra.sql) return where
  return { sql: `(${where.sql}) AND ${extra.sql}`, params: [...(where.params ?? []), ...(extra.params ?? [])] }
}

/**
 * 检索层门禁（契约 §12.1 / §12.3 / §12.3a / §12.3a-5）：
 *
 * - `owner`（home / 主人私聊）→ 允许，跨房全量（`roots=null`：不做任何 cwd 过滤）；
 *   **不产生任何行级谓词**（逐字节保持老行为，反向控制会钉住这条）；
 * - `group`（群房）/ `external`（他人私聊）→ 允许；
 *   - `mode='public'`（**生产默认**，D-E3-1=1b，主人 2026-11-29 19:05）→ `roots=null` 但带
 *     **行级白名单谓词** `rowFilter` / `rowFilterM`（见 `publicRowWhere`）：只看她自己的话 +
 *     群聊 + 本房间。`exclude` 保持 `[]`（那条路在 `roots=null` 时被短路成 `1=1`，不能用）；
 *   - `mode='global'`（回退档，D22=B，契约 §12.3a-1）→ **严格全局**：`roots=null`（不过滤）+
 *     `exclude=[]`，区分只靠来源前缀；可疑内容由读取侧遮盖（§12.3a-2）与出站闸门（§12.3a-4）兜；
 *   - `mode='channel'`（回退档，D19c-2 口径）→ 本频道内跨房，且排除 owner 级房间；
 * - 其它（`unknown` / 工具会话 / 没有房间 cwd）→ 不读原话，整条拦（三种 mode 都一样）。
 *
 * 回退是**一处开关**：`share.mode: 'global'` 一行即回到全域可读（D22=B 行为），`'channel'` 更严。
 * 注意 `mode` 的**函数默认值仍是 `'global'`**：生产默认档由 `config.js` 的 `SHARE_DEFAULTS.mode`
 * 提供，三个工具调用点一律显式传 `mode: SHARE.mode`（`tests/e3-public-scope.test.mjs` 有静态断言钉住）。
 *
 * @param {object|null} scope
 * @param {object} [opts]
 * @param {string[]} [opts.ownerDirs] owner 级房间目录（channel 档用于排除；public 档用于判"本房间不是 owner 房"）
 * @param {'global'|'public'|'channel'} [opts.mode] 共享档位（默认 global；生产默认值是 public）
 * @returns {{allowed:boolean, reason:string, roots:string[]|null, exclude:string[], mode:string,
 *   rowFilter?:{sql:string,params:any[]}, rowFilterM?:{sql:string,params:any[]}}}
 */
export function retrievalGate(scope, { ownerDirs = [], mode = 'global' } = {}) {
  const level = String(scope?.level ?? 'unknown')
  const rawMode = String(mode ?? '').trim().toLowerCase()
  const share = rawMode === 'channel' ? 'channel' : (rawMode === 'public' ? 'public' : 'global')
  if (level === 'owner') return { allowed: true, reason: '', roots: null, exclude: [], mode: share }
  const allowed = level === 'group' || level === 'external'
  if (!allowed) return { allowed: false, reason: 'E_SCOPE_RAW', roots: [], exclude: [], mode: share }
  if (share === 'public') {
    // 行级白名单（契约 §12.3a-5）：两个 alias 变体都从这里生成，调用点不许各拼一套。
    // roots 仍是 null —— 跨房"可查"保留（她的 7,513 行 + 群聊 3,508 行还在），收的是行不是房。
    return {
      allowed: true, reason: '', roots: null, exclude: [], mode: share,
      rowFilter: publicRowWhere(scope, { ownerDirs }),
      rowFilterM: publicRowWhere(scope, { alias: 'm', ownerDirs }),
    }
  }
  if (share === 'channel') {
    // 群房在 scopeForSession 里 channel 恒为 'qq'；external 才是真正的渠道名（qq / douyin / email）
    const channel = level === 'group' ? 'qq' : String(scope?.channel ?? '')
    // 未知频道：fail-closed 到「自己房间」（检索层放开之前外部房就是只读自己，不要放开成全库）
    const roots = channelRoomRoots(channel) ?? normalizeRoots([scope?.cwd])
    const exclude = normalizeRoots([OWNER_HOME_ROOT, ...ownerDirs])
    return { allowed: true, reason: '', roots, exclude, mode: share }
  }
  // 严格全局：不按房间过滤、不排除任何房间（家 / 主人私聊房也在内，D22-5 已核实 QQ 私聊本就落在 home）
  return { allowed: true, reason: '', roots: null, exclude: [], mode: share }
}

/**
 * scope 审计落盘：只写一行 JSON，失败不抛。
 * **deny / allow 共用同一个 logs/scope-audit.log**，方便事后按 `decision` 字段筛。
 * @param {string} dataDir 记忆数据目录
 * @param {object} record  已经成型的一行（键顺序 = 落盘顺序）
 */
function writeScopeAudit(dataDir, record) {
  try {
    if (!dataDir) return
    const dir = join(dataDir, 'logs')
    mkdirSync(dir, { recursive: true })
    appendFileSync(join(dir, 'scope-audit.log'), `${JSON.stringify(record)}\n`)
  } catch {}
}

/**
 * 越权/拒绝审计：只写一行 JSON，失败不抛。
 * @param {object} opts
 * @param {string} opts.dataDir 记忆数据目录（写 logs/scope-audit.log）
 */
export function auditScopeDenied({ dataDir = '', scope = null, tool = '', request = '', result = 'denied', extra = {} } = {}) {
  writeScopeAudit(dataDir, {
    at: new Date().toISOString(),
    level: scope?.level ?? 'unknown',
    sessionId: String(scope?.sessionId ?? '').slice(0, 80),
    cwd: String(scope?.cwd ?? '').slice(0, 200),
    tool: String(tool ?? '').slice(0, 80),
    request: String(request ?? '').slice(0, 120),
    result: String(result ?? '').slice(0, 80),
    ...extra,
  })
}

/**
 * 放行审计（D19 候选）：raw 被收窄后**允许读本房间**时留痕，与 denied 同一个文件。
 * 比 denied 多一个 `decision:'allow'` 字段，其余键顺序保持一致，便于同一套 grep/解析。
 */
export function auditScopeAllowed({ dataDir = '', scope = null, tool = '', request = '', result = 'E_SCOPE_RAW_ALLOWED_ROOM', extra = {} } = {}) {
  writeScopeAudit(dataDir, {
    at: new Date().toISOString(),
    level: scope?.level ?? 'unknown',
    sessionId: String(scope?.sessionId ?? '').slice(0, 80),
    cwd: String(scope?.cwd ?? '').slice(0, 200),
    tool: String(tool ?? '').slice(0, 80),
    request: String(request ?? '').slice(0, 120),
    result: String(result ?? '').slice(0, 80),
    decision: 'allow',
    ...extra,
  })
}
