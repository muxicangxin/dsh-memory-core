/**
 * 语义角色（阶段 3）
 *
 * 存储角色：user / self / self-thought；其余角色（具/果/错/图/文/步/量/境/压/题/待/系/撤/事）保持原样。
 * 显示名不落库：读取时按 persona.display_name / contacts.display_name 渲染；
 * 旧档案（主人/汐/汐·想，更早的 你/她/想）只做读取归一，不再写入。
 */

export const ROLE = Object.freeze({
  USER: 'user',
  SELF: 'self',
  SELF_THOUGHT: 'self-thought',
})

/** 旧标签 → 语义角色（兼容期双读；不落表，只是代码常量） */
export const ROLE_ALIASES = Object.freeze({
  主人: ROLE.USER,
  你: ROLE.USER,
  汐: ROLE.SELF,
  她: ROLE.SELF,
  '汐·想': ROLE.SELF_THOUGHT,
  想: ROLE.SELF_THOUGHT,
})

/** 语义角色 → 默认显示名（取不到 persona/contacts 时兜底；与 md 历史前缀一致） */
export const ROLE_DISPLAY_FALLBACK = Object.freeze({
  [ROLE.USER]: '主人',
  [ROLE.SELF]: '汐',
  [ROLE.SELF_THOUGHT]: '汐·想',
})

const DIALOG = new Set([ROLE.USER, ROLE.SELF, ROLE.SELF_THOUGHT])

/** 归一：旧/新/未知都能安全返回（未知原样返回，不猜测） */
export function normalizeRole(role) {
  const r = String(role ?? '')
  return ROLE_ALIASES[r] ?? r
}

/** 是否对话角色（主人/汐/汐·想 三种） */
export function isDialogRole(role) {
  return DIALOG.has(normalizeRole(role))
}

/**
 * 渲染显示名。优先级：显式传入 → 兜底常量 → 原值。
 * 改名不影响 id：这里只影响显示，不改任何存储。
 */
export function roleDisplay(role, { displayName = '', ownerName = '' } = {}) {
  const r = normalizeRole(role)
  if (r === ROLE.SELF_THOUGHT) {
    const name = String(displayName ?? '').trim() || ROLE_DISPLAY_FALLBACK[ROLE.SELF]
    return `${name}·想`
  }
  if (r === ROLE.SELF) return String(displayName ?? '').trim() || ROLE_DISPLAY_FALLBACK[ROLE.SELF]
  if (r === ROLE.USER) return String(ownerName ?? '').trim() || ROLE_DISPLAY_FALLBACK[ROLE.USER]
  return String(role ?? '')
}

/**
 * 她自己的短标识（唯一真源）：`self:<uuid>` → `self:` + uuid 前 8 位。
 *
 * **不写死任何 uuid**：一律由调用方从人格层（`dyPersona.selfId()`）传入。
 * 拿不到（空串 / `self:unknown` / 只有前缀）→ 返回 `''`，调用方必须退化回 `roleDisplay()`：
 * **宁可显示旧的第三人称，也绝不丢行、不输出半句。**
 *
 * @param {string} selfId persona 的 selfId（带不带 `self:` 前缀都行）
 * @returns {string} 短标识（`self:xxxxxxxx`）或 `''`
 */
export function selfShortLabel(selfId) {
  const v = String(selfId ?? '').trim()
  if (!v) return ''
  const bare = (v.startsWith('self:') ? v.slice('self:'.length) : v).trim()
  if (!bare || bare === 'unknown' || bare.startsWith('unknown-')) return ''
  const head = bare.split('-')[0].trim()
  if (!head) return ''
  return `self:${head.slice(0, 8)}`
}

/**
 * 她自己那一行的人称：`self` → `我(self:xxxxxxxx)`、`self-thought` → `我·想(self:xxxxxxxx)`。
 *
 * 所有「她读到自己的话」的渲染点都走这里，保证与摘要同一口径。
 * 没给 `selfLabel`（= 拿不到 selfId）⇒ 原样交给 `roleDisplay()`（`汐` / `汐·想`）：
 * **绝不输出半句 `我(`**（拿不到标识却硬说第一人称，比第三人称更糟）。
 */
export function selfFirstPersonLabel(role, selfLabel = '', opts = {}) {
  const r = normalizeRole(role)
  const label = String(selfLabel ?? '').trim()
  if (label && r === ROLE.SELF) return `我(${label})`
  if (label && r === ROLE.SELF_THOUGHT) return `我·想(${label})`
  return roleDisplay(role, opts)
}

/** 写 md 行前缀时用的稳定显示标签（档案保持人可读，不随改名变） */
export function archiveLabel(role) {
  const r = normalizeRole(role)
  return ROLE_DISPLAY_FALLBACK[r] ?? String(role ?? '?')
}

/** SQL 里要匹配的取值集合（兼容新旧，读路径用） */
export function roleSqlValues() {
  return [ROLE.USER, ROLE.SELF, ROLE.SELF_THOUGHT, '主人', '汐', '汐·想', '你', '她', '想']
}
