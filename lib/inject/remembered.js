/** P5.2：常驻「记得的事」——只取 preference/relation，fact 与 skill 不进 */
import { overlaps } from './hits.js'
import { scopeWhere } from '../scope.js'
import { touchAccess } from './access.js'

const HEAD = '【记得的事】'
const TAIL = '【记得的事结束】'
export const BUDGET = 400
export const MAX_ITEMS = 8
export const MAX_ITEM_CHARS = 50
const CONNECTORS = ['但', '但是', '和', '或', '而且', '然后', '所以', '因为', '以及', '不过', '并且']

export function pickRemembered(db, { stableText = '', scope = null, now = Date.now(), log = null } = {}) {
  const stableLines = String(stableText ?? '').split('\n').map((x) => x.trim()).filter(Boolean)
  let rows = []
  try {
    const w = scopeWhere(scope)
    rows = db.prepare(`SELECT id,kind,text,importance,access_count FROM memories
      WHERE status='active' AND ${w.sql} AND kind IN ('preference','relation','skill')
        AND (valid_to IS NULL OR valid_to>?)
      ORDER BY pinned DESC, importance DESC, COALESCE(last_access_epoch,created_at_epoch) DESC LIMIT 80`).all(...w.params, Date.now())
  } catch { return { block: '', count: 0, injectedIds: [], skipped: [] } }
  const picked = []
  const pickedIds = []
  const skipped = []
  let used = HEAD.length + TAIL.length + 2
  for (const r of rows) {
    // M1：所有 preference 均由独立生命周期管理；长期项进入 dy-preference，非长期项不作常驻注入。
    if (r.kind === 'preference') { skipped.push({ id: r.id, reason: 'preference-managed-separately' }); continue }
    // skill 走独立通道（按 id 去重、按触发条件注入），不做常驻，也不占常驻输出名额。
    // SQL 仍把 skill 扫进来（LIMIT 80）是为了给出与 preference 同形的 skipped 原因、便于审计；
    // 生产 11 条 skill vs 80 名额影响可忽略；若 skill 数量级变大，下一单可把 IN 改成
    // ('preference','relation') 直接从 SQL 排掉（F6）。
    if (r.kind === 'skill') { skipped.push({ id: r.id, reason: 'skill-not-resident' }); continue }
    if (picked.length >= MAX_ITEMS) break
    let text = String(r.text ?? '').trim()
    if (!text) continue
    if (text.length > MAX_ITEM_CHARS) {
      const cut = text.slice(0, MAX_ITEM_CHARS)
      if (CONNECTORS.some((c) => cut.endsWith(c))) { skipped.push({ id: r.id, reason: 'truncated-connector' }); continue }
      text = cut + '…'
    }
    if (stableLines.some((line) => overlaps(text, line))) { skipped.push({ id: r.id, reason: 'dup-stable' }); continue }
    const line = `- [${r.kind}] ${text}`
    if (used + line.length + 1 > BUDGET) break
    picked.push(line); pickedIds.push(String(r.id)); used += line.length + 1
  }
  // S5c W5：实际进了常驻块的行的访问回写（锚点，喂给读路径衰减）
  if (pickedIds.length) touchAccess(db, pickedIds, { now, log })
  if (!picked.length) return { block: '', count: 0, injectedIds: pickedIds, skipped }
  return { block: [HEAD, ...picked, TAIL].join('\n'), count: picked.length, injectedIds: pickedIds, skipped }
}
