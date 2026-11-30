/**
 * 跨房发送镜像：纯函数与常量（契约 §16，主人 2026-11-29 20:45 裁定 D-X1=Y）。
 *
 * 背景（决策单 §0 实测）：她在 A 房间用 `dy_say` 给 B 房间的人发了一句话，
 * 这句话只留在 A 房间的原话档案里；B 房间**既看不到、也检索不到** ⇒ 主人说的「断层」。
 * 本模块只负责**判定**，真正写库在 `lib/ingest/archive.js:mirrorSelfLine()`，
 * 服务入口在 `lib/service.js:mirrorCrossRoomSend()`（桥只经服务调用，不碰记忆库，§15）。
 *
 * 口径（写死，不要再发散）：
 * - **只写目标房间**（D-X5）：不"也写一份到所有房间"；
 * - **同房间不算跨房**（在目标房间里回话本来就有自己的记录，再镜像一条就是重复噪音）；
 * - **fail-closed**：房间认不出来 / 来源与目标有一边空 ⇒ 不写（宁可不写，绝不猜房间）；
 * - **幂等键** `messageId`（同一条 QQ 消息只镜像一次），由写库侧用 SQL 去重。
 *
 * 房间名与检索侧 `lib/archive/tools.js:roomSourceLabel()` **同一套口径**（`[家]` / `[群·<号>]` /
 * `[私聊·<号>]`），这里只是去掉方括号当正文里的"来源房间名"用；两边不同步
 * ⇒ `tests/xroom-mirror.test.mjs` 会红（它拿两个函数的输出对拍）。
 */
import { OWNER_HOME_ROOT } from '../scope.js'

/** 镜像正文的前缀（主人原话：「正文前加【异地发出·来自<来源房间名>】」） */
export const XROOM_PREFIX = '【异地发出·来自'
/** `raw_meta.extra` 里的标记键：`{crossRoom:true, messageId, fromCwd}` */
export const XROOM_FLAG = 'crossRoom'
/** 唯一被允许调用镜像服务的插件名（记忆侧 `servicePluginWriteAllowlist` 里显式列出） */
export const XROOM_PLUGIN = 'dsh-channel-bridge'
/** 正文上限：`dy_say` 的 maxTextChars 默认 2000，这里留一倍余量；超了直接拒（不截断她的话） */
export const XROOM_MAX_CHARS = 4000

const PRIVATE_RE = /(?:^|\/)渠道\/qq-私聊\/(\d{5,})\/?$/
const PRIVATE_LEGACY_RE = /(?:^|\/)私聊_(\d{5,})\/?$/
const GROUP_RE = /(?:^|\/)渠道\/qq-群\/(\d{5,})\/?$/
const GROUP_LEGACY_RE = /(?:^|\/)(?:群_(\d{5,})|QQ群\/(\d{5,}))\/?$/
const EMAIL_RE = /(?:^|\/)渠道\/email(?:\/.*)?$/

const trim = (v) => String(v ?? '').trim().replace(/[/\\]+$/, '')

/**
 * 房间识别（**唯一判定点**：认不出就返回 null，调用方一律 fail-closed）。
 *
 * @param {string} cwd
 * @param {object} [opts]
 * @param {string[]} [opts.ownerRooms] owner 级房间目录（家 / 主人私聊目录）；默认还认 `OWNER_HOME_ROOT`
 * @returns {{key:'home'|'group'|'private'|'email', id:string}|null}
 */
export function roomKeyOf(cwd, { ownerRooms = [] } = {}) {
  const c = trim(cwd)
  if (!c || !c.startsWith('/')) return null
  const owners = [...(Array.isArray(ownerRooms) ? ownerRooms : []), OWNER_HOME_ROOT].map(trim).filter(Boolean)
  for (const root of owners) {
    if (c === root || c.startsWith(`${root}/`)) return { key: 'home', id: '' }
  }
  const g = c.match(GROUP_RE) ?? c.match(GROUP_LEGACY_RE)
  if (g) return { key: 'group', id: String(g[1] ?? g[2] ?? '') }
  const p = c.match(PRIVATE_RE) ?? c.match(PRIVATE_LEGACY_RE)
  if (p) return { key: 'private', id: String(p[1] ?? '') }
  if (EMAIL_RE.test(c)) return { key: 'email', id: '' }
  return null
}

/**
 * 房间的「来源房间名」：`家` / `群·<群号>` / `私聊·<号>` / `邮件房`。
 * 与 `roomSourceLabel()` 同口径但**不带方括号**（前缀里已有一对【】）。
 * @returns {string} 认不出 → ''（调用方 fail-closed）
 */
export function roomNameOf(cwd, opts = {}) {
  const r = roomKeyOf(cwd, opts)
  if (!r) return ''
  if (r.key === 'home') return '家'
  if (r.key === 'group') return `群·${r.id}`
  if (r.key === 'private') return `私聊·${r.id}`
  return '邮件房'
}

/**
 * 该不该镜像（**跨房判定**，摘掉它 ⇒ 「跨房必须镜像」那条测试必红）。
 *
 * @returns {{ok:boolean, reason:string, from?:object, to?:object}}
 *   `reason`: `ok` / `no-from` / `no-to` / `unknown-from` / `unknown-to` / `same-room`
 */
export function shouldMirror({ fromCwd = '', toCwd = '', ownerRooms = [] } = {}) {
  const from = trim(fromCwd)
  const to = trim(toCwd)
  if (!from) return { ok: false, reason: 'no-from' }
  if (!to) return { ok: false, reason: 'no-to' }
  const fr = roomKeyOf(from, { ownerRooms })
  if (!fr) return { ok: false, reason: 'unknown-from' }
  const tr = roomKeyOf(to, { ownerRooms })
  if (!tr) return { ok: false, reason: 'unknown-to' }
  // 同一个房间：她就在那儿说话，房间自己的原话档案已经有这条（再镜像＝与她自己的记录重复）
  if (from === to) return { ok: false, reason: 'same-room' }
  return { ok: true, reason: 'ok', from: fr, to: tr }
}

/**
 * **是不是 owner 级房间**（校验用；契约 §16.3，lead 三审 C1 裁定）。
 *
 * ⚠ 这里**只做校验，不猜**：主人私聊在 unified 下落在**家**、在 legacy 下落在那个私聊目录，
 * 两个都可能是对的 —— 由**桥**（它自己决定投到哪）把 `toCwd` 传进来，记忆层只回答
 * "这个 cwd 是不是 owner 级房间"。旧版 `resolveOwnerRoom()`（记忆层自己挑一个候选）已删除：
 * 实测它会把镜像写进 `ownerPrivateDir`（`/root/qq-agent/QQ会话/私聊_<号>`，11-02 之后 0 行）这个
 * **死房**，主人看不到、返回却是成功。
 *
 * 判据：`OWNER_HOME_ROOT`（家，定义上就是主人房）或 `cfg.ownerPrivateDir` / `cfg.trustedDirs` 里的
 * 任一目录及其子路径。
 *
 * @param {string} cwd
 * @param {object} [opts]
 * @param {string[]} [opts.ownerRooms] `cfg.ownerPrivateDir` + `cfg.trustedDirs`
 * @returns {boolean}
 */
export function isOwnerRoom(cwd, { ownerRooms = [] } = {}) {
  const c = trim(cwd)
  if (!c.startsWith('/')) return false
  const dirs = [...new Set([OWNER_HOME_ROOT, ...(Array.isArray(ownerRooms) ? ownerRooms : [])].map(trim).filter(Boolean))]
  return dirs.some((d) => c === d || c.startsWith(`${d}/`))
}

/**
 * 镜像正文：`【异地发出·来自<来源房间名>】<她发出去的那句>`。
 *
 * 只装**她发出去的那句**（不装主人原话、不装上下文），`extra.crossRoom` 供审计与回滚。
 * @returns {string} 房间认不出 → ''
 */
export function mirrorLineText({ fromCwd = '', text = '', ownerRooms = [] } = {}) {
  const name = roomNameOf(fromCwd, { ownerRooms })
  const body = String(text ?? '').trim()
  if (!name || !body) return ''
  return `${XROOM_PREFIX}${name}】${body}`
}
