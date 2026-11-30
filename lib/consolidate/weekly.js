/**
 * 周结（2026-11-12）：把一周内 auto 层的事实/偏好/关系做相似聚类，
 * 默认 dryRun：只出报告；正式模式才把重复条目标 superseded（保留信息最强的 keeper）。
 * 不删除任何正文；日记不在这里写（她有日记工具）。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { similarity } from './similarity.js'

export const WEEKLY_DEFAULTS = Object.freeze({
  enabled: false,
  dryRun: true,
  // 2026-11-26 S5a：weekday/hour/minute 只留给「人手动指定偏好」，**触发不再看墙钟**
  // （周日 03:30–03:40 那个十分钟窗口在手机上从来没被等到过：两个周日均无挂载日志 ⇒ 周结 0 次）
  weekday: 0, // 0=周日
  hour: 3,
  minute: 30,
  lookbackDays: 7,
  threshold: 0.6,
  maxClusters: 20,
  // elapsed 触发：距上次跑完 ≥ minIntervalDays 天就跑（6.5 天 = 一周多半天，容错一天）
  minIntervalDays: 6.5,
  // 启动后是否先补跑一次（对齐日结的 runOnStart；默认关，正常 5 分钟 tick 也会跑）
  runOnStart: false,
})

const clampNum = (v, d, min, max) => {
  const n = Number(v)
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d
}

export function normalizeWeeklyConfig(raw = {}) {
  return {
    ...WEEKLY_DEFAULTS,
    ...raw,
    enabled: raw.enabled === true,
    dryRun: raw.dryRun !== false,
    weekday: Math.floor(clampNum(raw.weekday, 0, 0, 6)),
    hour: Math.floor(clampNum(raw.hour, 3, 0, 23)),
    minute: Math.floor(clampNum(raw.minute, 30, 0, 59)),
    lookbackDays: Math.floor(clampNum(raw.lookbackDays, 7, 1, 60)),
    threshold: clampNum(raw.threshold, 0.6, 0.3, 0.95),
    maxClusters: Math.floor(clampNum(raw.maxClusters, 20, 1, 200)),
    minIntervalDays: clampNum(raw.minIntervalDays, 6.5, 1, 60),
    runOnStart: raw.runOnStart === true,
  }
}

/** 贪心聚类：任何成员与候选文本相似度 ≥ 阈值就并入同一簇。 */
export function clusterMemories(rows, threshold = 0.6) {
  const clusters = []
  for (const row of Array.isArray(rows) ? rows : []) {
    let target = null
    for (const c of clusters) {
      if (c.members.some((m) => similarity(m.text, row.text) >= threshold)) { target = c; break }
    }
    if (target) target.members.push(row)
    else clusters.push({ members: [row] })
  }
  return clusters
    .filter((c) => c.members.length >= 2)
    .map((c) => {
      const keeper = [...c.members].sort((a, b) => {
        const byImp = (Number(b.importance) || 0) - (Number(a.importance) || 0)
        return byImp !== 0 ? byImp : Number(a.id) - Number(b.id)
      })[0]
      return { keeper, members: c.members }
    })
}

const dayKey = (ms) => new Date(ms).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' })
const DAY_MS = 86400000

/**
 * 周结该不该跑：**elapsed 触发**，不再要求「周日 03:30–03:40」这个十分钟墙钟窗口。
 *
 * 判据：`meta.consolidate.weeklyLastAt` 存在且 `now - last >= minIntervalDays（默认 6.5）天`；
 * 从来没有这个键 ⇒ 视为 due（正是「周结一次没跑过」要修的那条）。
 * `runOnStart` 不在这里判断（它是「启动后先补一次」，由 index.js 的启动 tick 控制）。
 */
export function shouldRunWeekly({ db, cfg: rawCfg, now = Date.now() } = {}) {
  const cfg = normalizeWeeklyConfig(rawCfg)
  let last = 0
  try { last = Number(db.prepare("SELECT v FROM meta WHERE k='consolidate.weeklyLastAt'").get()?.v ?? 0) || 0 } catch { last = 0 }
  const elapsedDays = last > 0 ? (Number(now) - last) / DAY_MS : Infinity
  if (elapsedDays >= cfg.minIntervalDays) return { run: true, reason: last > 0 ? 'elapsed' : 'never-run', last, elapsedDays }
  return { run: false, reason: 'not-due', last, elapsedDays }
}

/**
 * 记一笔「跑过」。dry-run 也记：否则 5 分钟 tick 会每轮重跑（dryRun 只表示不降级 memories 行，
 * 触发簿记仍要落 meta）。只写 meta，不动任何记忆。
 */
export function recordWeeklyRun(db, { now = Date.now() } = {}) {
  db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('consolidate.weeklyLastAt',?)").run(String(Number(now)))
  return Number(now)
}

/**
 * 跑一次周结并记账（RT-28 低优先 L2）：**只有 ok 才推进 `weeklyLastAt`**。
 *
 * 反例（v1）：失败也推进 ⇒ 一次失败把重试推迟 6.5 天，等于周结又「消失」一周。
 * 失败统一转成 `{ok:false,error}`（不向上抛），交给 index 记账/日志。
 */
export function runWeeklyAndRecord({ db, cfg: rawCfg, now = Date.now(), dataDir = '', log = null } = {}) {
  let r = null
  try {
    r = weeklyConsolidate({ db, cfg: rawCfg, now, dataDir })
  } catch (e) {
    r = { ok: false, error: String(e?.message ?? e).slice(0, 200) }
  }
  if (r?.ok) {
    try { recordWeeklyRun(db, { now }) } catch (e) { try { log?.warn?.(`周结记账失败：${e?.message ?? e}`) } catch {} }
  } else {
    try { log?.warn?.(`周结失败：ok=false ${r?.error ?? ''}（未推进 weeklyLastAt，下次 tick 会重试）`) } catch {}
  }
  return r
}

/** 跑一次周结（默认 dry-run）。 */
export function weeklyConsolidate({ db, cfg: rawCfg, now = Date.now(), dataDir = '' } = {}) {
  const cfg = normalizeWeeklyConfig(rawCfg)
  const since = Number(now) - cfg.lookbackDays * 86400000
  const rows = db.prepare(`
    SELECT id, kind, text, importance, created_at_epoch, status
    FROM memories
    WHERE status='active' AND layer='auto' AND created_at_epoch >= ?
      AND kind IN ('fact','preference','relation')
    ORDER BY id ASC
  `).all(since)
  const clusters = clusterMemories(rows, cfg.threshold).slice(0, cfg.maxClusters)
  const result = {
    ok: true,
    at: Number(now),
    day: dayKey(now),
    dryRun: cfg.dryRun,
    scanned: rows.length,
    clusters: clusters.map((c) => ({
      keeper: { id: c.keeper.id, kind: c.keeper.kind, text: c.keeper.text, importance: c.keeper.importance },
      members: c.members.map((m) => ({ id: m.id, kind: m.kind, text: m.text, importance: m.importance })),
    })),
    applied: { superseded: 0 },
  }

  if (cfg.dryRun) {
    if (dataDir) {
      const dir = join(dataDir, 'consolidate')
      mkdirSync(dir, { recursive: true })
      const p = join(dir, `weekly-${result.day}.json`)
      writeFileSync(p, JSON.stringify(result, null, 2), 'utf8')
      result.reportPath = p
    }
    return result
  }

  let superseded = 0
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const c of clusters) {
      for (const m of c.members) {
        if (m.id === c.keeper.id) continue
        // 2026-11-16 P0-3 补：superseded 原先只改 status，不 bump revision、不写快照、不设 valid_to
        // → dy_memory_asof 看不到「这条以前是真的」这条历史。这里补齐：先快照旧行，再迁移状态。
        try {
          const row = db.prepare('SELECT * FROM memories WHERE id=?').get(Number(m.id))
          if (row) {
            const cur = Number(row.revision ?? 1)
            db.prepare('INSERT OR REPLACE INTO memory_revisions(memory_id,revision,previous_json,changed_at,invalidation) VALUES(?,?,?,?,?)')
              .run(Number(m.id), cur, JSON.stringify(row), Number(now), 'weekly-merge')
            const n = Number(db.prepare(
              "UPDATE memories SET status='superseded', superseded_by=?, revision=?, updated_at=?, valid_to=COALESCE(valid_to, ?), temporal_kind='historical' WHERE id=? AND status='active'",
            ).run(c.keeper.id, cur + 1, Number(now), Number(now), Number(m.id)).changes)
            if (n > 0) superseded += 1
          } else {
            db.prepare("UPDATE memories SET status='superseded', superseded_by=? WHERE id=? AND status='active'").run(c.keeper.id, m.id)
            superseded += 1
          }
        } catch {
          // 老库没有新列/新表时退回旧行为，不让周结整体失败
          db.prepare("UPDATE memories SET status='superseded', superseded_by=? WHERE id=? AND status='active'").run(c.keeper.id, m.id)
          superseded += 1
        }
      }
      db.prepare('UPDATE memories SET importance=MIN(0.95, importance+0.03) WHERE id=?').run(c.keeper.id)
    }
    recordWeeklyRun(db, { now })
    db.exec('COMMIT')
  } catch (e) {
    try { db.exec('ROLLBACK') } catch {}
    return { ...result, ok: false, error: String(e?.message ?? e).slice(0, 200) }
  }
  result.applied = { superseded }
  return result
}
