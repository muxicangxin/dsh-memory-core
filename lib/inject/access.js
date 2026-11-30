/**
 * 注入路径的「访问回写」（2026-11-26 S5c W5）
 *
 * 为什么需要：S5c 的读路径衰减（W4）用 `last_access_epoch` 当锚点，但生产里
 * `access_count>0` 只有 53/269 行（73% 没有锚点）—— `recall()` 会回写，但**常驻注入路径**
 * （跨会话索引 / 记得的事 / 做法索引 / 做法提示）从来不动它，于是「被注入 ≠ 被使用」，
 * 天天出现在她眼前的记忆照样按创建时间变淡。
 *
 * 约束：每轮最多 `max`（默认 20）行；单条 UPDATE；失败静默但 debug 一次，**不抛**。
 */

export const ACCESS_TOUCH_MAX = 20

/**
 * @param {object} db
 * @param {Iterable<number|string>} ids 实际被注入的 memories id
 * @param {{now?:number, log?:object, max?:number}} [opts]
 * @returns {{touched:number, acceptedIds:number[], error?:boolean}}（acceptedIds = 本次提交的候选，不等于「已确认更新」）
 */
export function touchAccess(db, ids, { now = Date.now(), log = null, max = ACCESS_TOUCH_MAX } = {}) {
  const list = [...new Set((ids instanceof Set ? [...ids] : Array.isArray(ids) ? ids : [])
    .map(Number)
    .filter((n) => Number.isInteger(n) && n > 0))]
    .slice(0, Math.max(0, Number(max) || 0))
  if (!list.length) return { touched: 0, acceptedIds: [] }
  try {
    const ph = list.map(() => '?').join(',')
    const info = db.prepare(`UPDATE memories SET access_count=access_count+1, last_access_epoch=? WHERE id IN (${ph})`).run(Number(now), ...list)
    // acceptedIds = **本次提交更新的候选**（不是「已确认更新」：changes 才代表真实行数）。
    // 刻意不叫 ids，避免调用方误把它当「这些行一定被写过」。
    return { touched: Number(info?.changes) || 0, acceptedIds: list }
  } catch (e) {
    try { log?.debug?.(`访问回写失败（${list.length} 行）：${e?.message ?? e}`) } catch {}
    return { touched: 0, acceptedIds: list, error: true }
  }
}
