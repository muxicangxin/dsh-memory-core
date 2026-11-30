/**
 * 无感切换：给「同一个房间」的新会话一段【上次聊到】（规则抽取，不调模型，≤400 字）
 *
 * 预算口径：正文上限 `maxChars`（默认 400），历史实现允许 `maxChars + 40` 的余量，
 * 即默认 **440 字**；做总账时按 `CARRYOVER_BUDGET`（440）计，不按 400 计。
 *
 * 来源: claude-mem@11b47f9f4b8dc3614fab7452647f578886468849（只借思路，未拷贝代码）
 *       路径: src/services/context/ContextBudget.ts（预算总账口径）
 *       许可: Apache-2.0（LICENSE 11358B / sha256 前16 cfc7749b96f63bd3）
 */
const DIALOG = "('user','self','self-thought','主人','汐','汐·想')"
const PREFIX = /^\d{2}:\d{2}:\d{2} \[\d*\] [^：]+：/
import { shortSid } from '../ingest/archive.js'

export const CARRYOVER_MAX_CHARS = 400
export const CARRYOVER_OVERFLOW = 40
/** 默认配置下块长硬上限 = 440（`carryover.js:26` 的历史行为，固化为常量供预算断言）。 */
export const CARRYOVER_BUDGET = CARRYOVER_MAX_CHARS + CARRYOVER_OVERFLOW

export function carryoverFor(db, cwd, { limit = 12, maxChars = CARRYOVER_MAX_CHARS, sid = '' } = {}) {
  const path = String(cwd ?? '')
  if (!db || !path) return ''
  let rows = []
  try {
    const n = Math.max(8, Math.min(Number(limit) || 12, 12))
    // 排除「当前会话」自己的行：只看上一个会话
    const ex = sid ? `%s-${shortSid(sid)}.md` : ''
    rows = ex
      ? db.prepare(`SELECT raw_text FROM raw_meta WHERE cwd=? AND tombstone=0 AND role IN ${DIALOG} AND file NOT LIKE ? ORDER BY id DESC LIMIT ?`).all(path, ex, n)
      : db.prepare(`SELECT raw_text FROM raw_meta WHERE cwd=? AND tombstone=0 AND role IN ${DIALOG} ORDER BY id DESC LIMIT ?`).all(path, n)
  } catch { return '' }
  if (!rows.length) return ''
  const lines = rows.reverse()
    .map((r) => String(r.raw_text ?? '').replace(PREFIX, '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
  if (!lines.length) return ''
  const head = lines.slice(0, Math.max(1, lines.length - 3)).join(' / ').slice(0, 160)
  const tail = lines.slice(-3).join(' / ').slice(0, 190)
  const body = `【上次聊到】\n- 之前：${head}\n- 最后：${tail}\n【上次聊到结束】`
  const cap = Number(maxChars) + CARRYOVER_OVERFLOW
  return body.length > cap ? body.slice(0, cap) : body
}
