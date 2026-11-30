/**
 * 新会话首步跨会话经历索引。
 * 仅执行 SELECT；不触碰 access_count、revision 或任何状态字段。
 *
 * 首屏去噪：episode 查询带三道闸，且**过滤先于 LIMIT**（被挡的行不能占槽）：
 *   ① 可注入类型白名单常量（`INJECTABLE_EPISODE_KINDS`）；
 *   ② 零信息占位文案族（`PLACEHOLDER_TEXT_PATTERNS`，多模态 OCR/转写为空的兜底文案）；
 *   ③ `meta.multimodal` 标记：**多模态行一律不进首屏，不论 OCR/转写是否有字**——它们是附件描述，
 *      不是「跨会话经历」；有字的多模态行仍可被 recall / hits 检索到（不丢数据，只是不占首屏）。
 *      新写入侧对「空 OCR/转写」已不再落 episode；本闸同时挡住历史上已有 meta.multimodal 的行。
 * 不用 importance 下限：占位 0.45/0.5 与正常 0.35/0.4/0.5 没有可切阈值（实测）。
 *
 * 来源: claude-mem@11b47f9f4b8dc3614fab7452647f578886468849（只借思路，未拷贝代码）
 *       路径: src/services/context/ServerContextRows.ts:matchesModeFilters
 *       许可: Apache-2.0（LICENSE 11358B / sha256 前16 cfc7749b96f63bd3）——type 白名单行过滤、过滤先于截断。
 */
const HEAD = '【跨会话经历】'
const TAIL = '【跨会话经历结束】'

/** 可注入首屏的类型白名单：只有经历型记忆进入「跨会话经历」。 */
export const INJECTABLE_EPISODE_KINDS = Object.freeze(['episode'])

/** 零信息占位文案族（与 lib/multimodal.js 的兜底文案逐字对应；老库里已有的行仍要挡）。 */
export const PLACEHOLDER_TEXT_PATTERNS = Object.freeze([
  '图片附件（无文字）',
  '视频附件（无可读文字）',
  '语音附件（未转写',
])

/**
 * 多模态标记（meta 是 JSON 文本；用 LIKE 避免 JSON1 不可用或脏 JSON 抛错）。
 * 语义：只排除 `multimodal: true` 的行——附件不是经历，OCR 有字也不进首屏（recall 仍可召回）；
 * `"multimodal":false` 不排除（不是多模态附件标记，F4）。
 * 覆盖面：`JSON.stringify` 产出的紧凑格式 `"multimodal":true`，以及历史/手写带一个空格的
 * `"multimodal": true`；其它空白形式（制表/换行）当前无写入方，未覆盖。
 */
const MULTIMODAL_META_LIKES = Object.freeze(['%"multimodal":true%', '%"multimodal": true%'])

const shortDate = (value) => {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return ''
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit' }).formatToParts(new Date(n))
    const month = parts.find((x) => x.type === 'month')?.value ?? ''
    const day = parts.find((x) => x.type === 'day')?.value ?? ''
    return month && day ? `${month}-${day}` : ''
  } catch { return '' }
}

export function shouldInjectSessionIndex({ owner = false, enabled = true, turn, step, sid = '', injected = new Set() } = {}) {
  return Boolean(owner && enabled && sid && Number(turn) === 1 && Number(step) === 1 && !injected.has(sid))
}

const tableExists = (db, name) => {
  try { return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)) } catch { return false }
}

/**
 * @param {object} db DatabaseSync
 * @param {{now?:number,episodes?:number,agreements?:number,maxChars?:number}} opts
 */
import { touchAccess } from './access.js'

export function buildSessionIndex(db, {
  now = Date.now(), episodes = 3, agreements = 2, maxChars = 300, log = null,
} = {}) {
  const lines = []
  const injectedIds = []
  const episodeLimit = Math.max(0, Math.min(10, Number(episodes) || 0))
  const agreementLimit = Math.max(0, Math.min(10, Number(agreements) || 0))
  try {
    if (episodeLimit) {
      const kinds = INJECTABLE_EPISODE_KINDS.map(() => '?').join(',')
      const notPlaceholders = PLACEHOLDER_TEXT_PATTERNS.map(() => 'AND text NOT LIKE ?').join(' ')
      const notMultimodal = MULTIMODAL_META_LIKES.map(() => "AND COALESCE(meta,'') NOT LIKE ?").join(' ')
      const rows = db.prepare(`SELECT id,text,created_at_epoch FROM memories
        WHERE kind IN (${kinds}) AND status='active' AND scope_type='owner'
          AND (valid_to IS NULL OR valid_to>?)
          ${notPlaceholders}
          ${notMultimodal}
        ORDER BY created_at_epoch DESC LIMIT ?`).all(
        ...INJECTABLE_EPISODE_KINDS,
        Number(now),
        ...PLACEHOLDER_TEXT_PATTERNS.map((p) => `%${p}%`),
        ...MULTIMODAL_META_LIKES,
        episodeLimit,
      )
      for (const row of rows) {
        const date = shortDate(row.created_at_epoch)
        const body = String(row.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 36)
        if (body) { lines.push(`- ${date ? date + ' ' : ''}${body}`); injectedIds.push(Number(row.id)) }
      }
    }
  } catch {}
  if (agreementLimit) {
    const seen = new Set()
    if (tableExists(db, 'decisions')) {
      try {
        const rows = db.prepare(`SELECT title,choice FROM decisions
          WHERE status='decided' ORDER BY decided_at DESC LIMIT ?`).all(agreementLimit)
        for (const row of rows) {
          const title = String(row.title ?? '').trim()
          const choice = String(row.choice ?? '').trim()
          const body = [title, choice].filter(Boolean).join(' → ').slice(0, 40)
          if (body && !seen.has(body)) { seen.add(body); lines.push(`- 约定：${body}`) }
        }
      } catch {}
    }
    try {
      const rows = db.prepare(`SELECT id,text FROM memories
        WHERE kind='todo' AND status IN ('active','') AND scope_type='owner'
          AND (valid_to IS NULL OR valid_to>?)
        ORDER BY id DESC LIMIT ?`).all(Number(now), agreementLimit)
      for (const row of rows) {
        const body = String(row.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 40)
        if (body && !seen.has(body)) { seen.add(body); lines.push(`- 约定：${body}`); injectedIds.push(Number(row.id)) }
      }
    } catch {}
  }
  if (!lines.length) return ''
  const budget = Math.max(0, Math.floor(Number(maxChars) || 0))
  if (budget < HEAD.length + TAIL.length + 1) return ''
  const out = [HEAD]
  let used = HEAD.length + TAIL.length + 1
  for (const line of lines) {
    const cost = line.length + 1
    const remaining = budget - used
    if (remaining <= 0) break
    if (cost <= remaining) {
      out.push(line)
      used += cost
      continue
    }
    const clipped = line.slice(0, Math.max(0, remaining - 1)).trimEnd()
    if (clipped) out.push(clipped)
    break
  }
  if (out.length === 1) return ''
  out.push(TAIL)
  // S5c W5：真正进了块的行回写访问（预算裁剪只影响尾部，注入过就算「被看见」）
  if (injectedIds.length) touchAccess(db, injectedIds, { now, log })
  return out.join('\n').slice(0, budget)
}
