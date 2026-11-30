/**
 * 记忆卡清晰度/遗忘（2026-11-13，参考 SurfCore memory-card）：
 * vivid → clear → fuzzy → trace → archived（不删正文，先写全量归档）。
 * 每天最多降一档；主人高重要度、pinned、「最初」保护。
 */
import { appendFileSync, mkdirSync, statSync, readFileSync, existsSync } from 'node:fs'
import { dirname } from 'node:path'

export const CLARITY_LEVELS = ['vivid', 'clear', 'fuzzy', 'trace']
/**
 * 2026-11-26 S5c W1：分档保护。
 * 关系 / 做法 / 教训 是「她是谁、怎么和主人相处」的骨架，**永不 forgotten**（最低 trace）；
 * 只有 importance < forgetImportanceBelow（默认 0.5）的行才允许进归档。
 */
export const PROTECTED_KINDS = Object.freeze(['relation', 'skill', 'lesson'])
export const DEFAULT_FORGET_IMPORTANCE_BELOW = 0.5

/**
 * S5c W6：一句话可观测摘要（index 的日志用它，测试也断言它）。
 * 形如：`清晰度维护：planned=4 changed=4 archived=0 failed=0 kinds={fact:3 episode:1}`
 */
export function formatClarityLog({ planned = 0, applied = null, dryRun = false } = {}) {
  if (dryRun || !applied) return `清晰度维护：planned=${Number(planned) || 0}（dry-run）`
  const kinds = Object.entries(applied.kinds || {}).map(([k, v]) => `${k}:${v}`).join(' ')
  return `清晰度维护：planned=${Number(planned) || 0} changed=${Number(applied.changed) || 0} archived=${Number(applied.archived) || 0} failed=${Number(applied.failed) || 0} kinds={${kinds}}`
}

/** 容量告警：80/90/100%，只给 UI/日志用。 */
export function capacityStatus(chars, limit = 200000) {
  const total = Math.max(0, Number(chars) || 0)
  const cap = Math.max(1000, Number(limit) || 200000)
  const percent = Math.min(999, (total / cap) * 100)
  return { total, limit: cap, percent: Number(percent.toFixed(1)), level: percent >= 100 ? 'full' : percent >= 90 ? 'critical' : percent >= 80 ? 'warn' : 'ok' }
}
const RANK = { vivid: 0, clear: 1, fuzzy: 2, trace: 3, forgotten: 4 }
const NEXT = { vivid: 'clear', clear: 'fuzzy', fuzzy: 'trace', trace: 'forgotten' }

export function clarityRank(c) { return RANK[String(c ?? '').toLowerCase()] ?? 1 }

const metaOf = (row) => {
  try { return typeof row?.meta === 'string' ? (JSON.parse(row.meta) || {}) : (row?.meta ?? {}) } catch { return {} }
}

/**
 * 这一行**允不允许**落到 forgotten（W1）。
 * - kind 白名单（relation/skill/lesson）永不遗忘；
 * - importance >= forgetImportanceBelow（默认 0.5，clamp 0–1）不遗忘。
 */
export function canForget(row, { forgetImportanceBelow = DEFAULT_FORGET_IMPORTANCE_BELOW } = {}) {
  const kind = String(row?.kind ?? '').toLowerCase()
  if (PROTECTED_KINDS.includes(kind)) return false
  const threshold = Math.min(1, Math.max(0, Number(forgetImportanceBelow)))
  const importance = Number(row?.importance) || 0
  return importance < threshold
}

/** 目标清晰度：只按年龄/重要度/保护规则算，不做“删除”。 */
export function targetClarity(row, { now = Date.now(), ownerImportanceMin = 0.65, forgetAfterDays = 60, forgetImportanceBelow = DEFAULT_FORGET_IMPORTANCE_BELOW } = {}) {
  const importance = Number(row?.importance) || 0
  const pinned = Number(row?.pinned) === 1 || row?.pinned === true
  const meta = metaOf(row)
  // M1：长期偏好受生命周期保护（W1：persist 或 persistence='long_term' **任一**成立即保护；
  // 旧实现要求两者同时，等于 persist 单独存在时不保护）
  if (String(row?.kind ?? '').toLowerCase() === 'preference' && (meta?.persist === true || meta?.persistence === 'long_term')) return 'vivid'
  if (pinned || meta?.firstMet || importance >= 0.9) return 'vivid'
  if (meta?.ownerProtected === true || (row?.scope_type === 'owner' && importance >= ownerImportanceMin)) return 'clear'
  const at = Number(row?.created_at_epoch) || now
  const ageDays = Math.max(0, (now - at) / 86400000)
  // W1：过了遗忘窗口也只对「非保护 kind + importance 低于阈值」的行落 forgotten，其余最低 trace
  if (ageDays > Number(forgetAfterDays)) return canForget(row, { forgetImportanceBelow }) ? 'forgotten' : 'trace'
  if (ageDays <= 7) return 'vivid'
  if (ageDays <= 30) return 'clear'
  return 'fuzzy'
}

/** 规划：每天最多降一档；返回 {id,from,to,archive}。 */
export function planClarity(rows, { now = Date.now(), days = 1, ownerImportanceMin = 0.65, forgetAfterDays = 60, forgetImportanceBelow = DEFAULT_FORGET_IMPORTANCE_BELOW } = {}) {
  const plan = []
  const steps = Math.max(1, Math.min(Number(days) || 1, 30))
  for (const row of rows) {
    const from = String(row.clarity || 'clear').toLowerCase()
    const target = targetClarity(row, { now, ownerImportanceMin, forgetAfterDays, forgetImportanceBelow })
    const curRank = clarityRank(from)
    const targetRank = RANK[target] ?? curRank
    if (targetRank <= curRank) continue
    let to = from
    for (let i = 0; i < steps; i++) to = NEXT[to] ?? 'forgotten'
    // W1 兜底：进度推进（from=trace、steps≥1）也不许把受保护的行推进 forgotten
    if (to === 'forgotten' && !canForget(row, { forgetImportanceBelow })) to = 'trace'
    // 只降一档（或补跑 steps 档），不跳档；到 forgotten 即可
    plan.push({ id: Number(row.id), from, to, target, importance: Number(row.importance) || 0, text: String(row.text ?? '').slice(0, 120) })
  }
  return plan
}

/**
 * 归档写入（W2）：**写入并校验**（文件增长字节数 + 最后一行可 JSON.parse）后才算成功。
 * 失败返回 {ok:false, error}，调用方必须跳过该行、计入 failed、不改 status（不许静默丢）。
 */
/**
 * L4（S5c-v2）：归档按 id 去重——只读**文件尾部最近 ≤200 行**（量级很小：4 个月预计 ~178 行）。
 *
 * ⚠️ **已知上限**（RT-35 实测 206 行时）：窗口（`tailLines`，默认 200）之外的旧 id **会被漏检**，
 * 于是同一个 id 有可能被再写一行（重复，不是丢数据）。当前量级可接受；归档文件超过 200 行后
 * 若要严格去重，必须改成「读全量」或「维护 id 索引/按天分文件」——那时才是真正的成本。
 * 命中已有 id 的行跳过；账本记 `duplicates`。
 */
export function archivedIdSet(file, { fs = null, tailLines = 200 } = {}) {
  const F = fs ?? { readFileSync, existsSync }
  const ids = new Set()
  try {
    if (!file || !F.existsSync(file)) return ids
    const text = F.readFileSync(file, 'utf8')
    const lines = text.split('\n').filter(Boolean).slice(-Math.max(1, Number(tailLines) || 200))
    for (const line of lines) {
      try { const rec = JSON.parse(line); const id = Number(rec?.id); if (id > 0) ids.add(id) } catch {}
    }
  } catch {}
  return ids
}

export function appendArchiveVerified(file, rows, now, { fs = null } = {}) {
  if (!file) return { ok: false, error: 'no-archive-file' }
  const payload = rows.map((r) => JSON.stringify({ ...r, archivedAt: new Date(now).toISOString() })).join('\n') + '\n'
  const F = fs ?? { appendFileSync, mkdirSync, statSync, readFileSync, existsSync }
  try {
    F.mkdirSync(dirname(file), { recursive: true })
    const before = F.existsSync(file) ? F.statSync(file).size : 0
    F.appendFileSync(file, payload, 'utf8')
    const after = F.statSync(file).size
    const expected = Buffer.byteLength(payload, 'utf8')
    if (after - before !== expected) return { ok: false, error: `size-mismatch ${after - before}/${expected}` }
    const lines = F.readFileSync(file, 'utf8').split('\n').filter(Boolean)
    if (lines.length < rows.length) return { ok: false, error: `line-count ${lines.length}` }
    try { JSON.parse(lines[lines.length - 1]) } catch { return { ok: false, error: 'bad-last-line' } }
    return { ok: true, bytes: after - before, lines: lines.length }
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e).slice(0, 160) }
  }
}

/**
 * 应用规划（W2）：遗忘前先写全量归档，**归档成功才**改 status；写失败的行保持原状。
 *
 * @returns {{planned:number,changed:number,archived:number,failed:number,kinds:object,ledgerKey:string|null}}
 */
export function applyClarityPlan(db, plan, { now = Date.now(), archiveFile = '', day = '', log = null } = {}) {
  let changed = 0, archived = 0, failed = 0, duplicates = 0
  const kinds = {}
  const list = Array.isArray(plan) ? plan : []
  const alreadyArchived = archivedIdSet(archiveFile)
  for (const p of list) {
    let row = null
    try { row = db.prepare('SELECT * FROM memories WHERE id=?').get(p.id) } catch { row = null }
    if (!row) { failed++; continue }
    const kind = String(row.kind ?? '?')
    kinds[kind] = (kinds[kind] || 0) + 1
    if (p.to === 'forgotten') {
      // L4：同一个 id 已在归档文件里 ⇒ 跳过写入（只记 duplicates），仍允许把 status 补成 archived
      if (alreadyArchived.has(Number(p.id))) duplicates++
      else {
        const w = appendArchiveVerified(archiveFile, [row], now)
        if (!w.ok) {
          failed++
          try { log?.warn?.(`归档失败 id=${p.id}（${w.error}）：保持 active，不改 status`) } catch {}
          continue
        }
      }
      // L2：只有真的改到行（changes>0）才算 archived/changed
      const info = db.prepare("UPDATE memories SET clarity='trace', status='archived' WHERE id=? AND status='active'").run(p.id)
      if (Number(info?.changes) > 0) { archived++; changed++; alreadyArchived.add(Number(p.id)) }
      continue
    }
    // L2：非遗忘分支也只改 active 行（archived/merged/pending 不许被 clarity 改写）
    const info2 = db.prepare("UPDATE memories SET clarity=? WHERE id=? AND status='active'").run(p.to, p.id)
    if (Number(info2?.changes) > 0) changed++
  }
  const ledger = { planned: list.length, changed, archived, failed, duplicates, kinds, at: Number(now) }
  const ledgerKey = day ? `clarity.archive.${day}` : null
  if (ledgerKey) {
    try { db.prepare('INSERT OR REPLACE INTO meta(k,v) VALUES(?,?)').run(ledgerKey, JSON.stringify(ledger)) } catch {}
  }
  return { ...ledger, ledgerKey }
}
