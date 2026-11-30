/**
 * 日结归纳（2026-11-12）：把过去一天的原话压成「几条长期记忆 + 一段主人画像 + 一段日记草稿」。
 *
 * 安全口径：
 * - 默认 `dryRun: true`：只生成 JSON 到 `数据/consolidate/dryrun-YYYY-MM-DD.json`，不写库；
 * - 正式写入时：记忆进 memories（layer=auto, scope=owner），画像 upsert 到 profiles，
 *   日记草稿只写文件，不覆盖她的日记；
 * - 每条都带 source_msg_id，可回原话核对；原文一条不删。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { insertMemory } from '../store/memories.js'
import { consolidateByLlm } from './llm.js'
import { BLOCKS_DEFAULTS, normalizeBlocksConfig, runBlocks } from './blocks.js'
import { bestMatch } from './similarity.js'
import { writeStyleFile } from '../style.js'
import { anchorRelativeTime } from '../time/anchor.js'
import { classifyPersonRow, hasPersonIdColumn, ownerPersonSql } from '../owner-person.js'
import { selfShortLabel } from '../roles.js'

export const CONSOLIDATE_DEFAULTS = Object.freeze({
  enabled: false,
  dryRun: true,
  hour: 4,
  minute: 10,
  windowHours: 24,
  // 2026-11-26 M-004 S5a：跑挂一天后那天还能补回来（since = max(上次成功, until-backfillHours)）；
  // 上限 72h，再久远的不回补（避免一次吞掉两周，模型输入与成本失控）
  backfillHours: 72,
  maxInputChars: 12000,
  maxInputRows: 600,
  excludeGroup: true,
  // 2026-11-28 P2（D14=C 按人归纳）：取数按**人粒度**（`person_id` 命中主人身份集 OR
  // `role IN ('self','self-thought')`，判定走 lib/owner-person.js），不再依赖 ownerCwds 是否为空。
  // 配 `identityMode: 'cwd'` = 回到旧白名单/黑名单行为（回滚开关；白名单非空就只收这些目录）。
  identityMode: 'person',
  // 2026-11-26 L-25：代码默认 6（调研写 8、定稿 6，取定稿）；profile 里可覆盖，normCfg clamp 1..12
  maxFacts: 6,
  maxShortterm: 5,
  shorttermTtlHours: 72,
  minConfidence: 0.6,
  dedupeThreshold: 0.55,
  writeProfile: true,
  // L2 主题块 / L3 画像总闸（默认关：关掉即完全恢复「只有日结原子」的现状）
  blocks: BLOCKS_DEFAULTS,
})

const normCfg = (raw = {}) => {
  const num = (v, d, min, max) => {
    const n = Number(v)
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d
  }
  return {
    ...CONSOLIDATE_DEFAULTS,
    ...raw,
    enabled: raw.enabled === true,
    dryRun: raw.dryRun !== false,
    hour: Math.floor(num(raw.hour, 4, 0, 23)),
    minute: Math.floor(num(raw.minute, 10, 0, 59)),
    windowHours: Math.floor(num(raw.windowHours, 24, 1, 168)),
    backfillHours: Math.floor(num(raw.backfillHours, 72, 1, 168)),
    maxInputChars: Math.floor(num(raw.maxInputChars, 12000, 1000, 30000)),
    maxInputRows: Math.floor(num(raw.maxInputRows, 600, 50, 2000)),
    excludeGroup: raw.excludeGroup !== false,
    identityMode: raw.identityMode === 'cwd' ? 'cwd' : 'person',
    maxFacts: Math.floor(num(raw.maxFacts, 6, 1, 12)),
    maxShortterm: Math.floor(num(raw.maxShortterm, 5, 0, 12)),
    shorttermTtlHours: Math.floor(num(raw.shorttermTtlHours, 72, 1, 24 * 30)),
    writeProfile: raw.writeProfile !== false,
    minConfidence: num(raw.minConfidence, 0.6, 0, 1),
    dedupeThreshold: num(raw.dedupeThreshold, 0.55, 0.3, 0.95),
    blocks: normalizeBlocksConfig(raw.blocks),
  }
}

/**
 * 读窗口内的原话：收真实对话与她的思考（user/self/self-thought），取最近 N 条（按时间升序返回）。
 *
 * **2026-11-28 P2（D14=C）：默认按「人粒度」取数**——只收「她的 / 主人的」：
 *   `role IN ('self','self-thought')`（她的行 `person_id` 恒为空，不能只按 person_id 收）
 *   或 `role='user'` 且 `person_id` 命中主人身份集（`person:owner` + `config.digest.ownerPersonIds`）。
 * 判定与 SQL 片段都来自 `lib/owner-person.js`（唯一真源，摘要那边用同一份）。
 * **不再依赖 `ownerCwds` 是否为空**：白名单为空时不再退回「只排群」的黑名单（那会把别人的私聊当主人内容归纳）。
 *
 * 两条回滚/兼容路径：
 * - `identityMode: 'cwd'` → 完全回到旧行为（`ownerCwds` 非空 = 白名单；为空 = `excludeGroup` 黑名单）；
 * - 库没有 `raw_meta.person_id` 列（老库/手工建表的老测试）→ 判不出人，自动走旧行为，不丢历史数据。
 *
 * `excludeGroup` 在新旧两种模式下都是**额外的房间级**保护（群房不进画像/日记），默认开。
 */
export function gatherWindow(db, { since, until = Date.now(), limit = 600, excludeGroup = true, ownerCwds = [], identityMode = 'person', ownerPersonCfg = null } = {}) {
  const where = [
    'at >= ?', 'at <= ?',
    "COALESCE(tombstone,0)=0",
    'raw_text IS NOT NULL', 'length(raw_text)>0',
    // 2026-11-26 S5a：她的思考（self-thought）本来完全不进巩固（生产 4,434 行）；思考是她自己的一部分，
    // 但摘录里标成「汐的思考」让模型能区分「说出口」与「心里想的」
    "role IN ('user','self','self-thought')",
  ]
  const args = [Number(since) || 0, Number(until)]
  const trusted = (Array.isArray(ownerCwds) ? ownerCwds : [])
    .map((d) => String(d ?? '').trim().replace(/[/\\]+$/, ''))
    .filter(Boolean)
  const groupClause = "cwd NOT LIKE '%/qq-群/%' AND cwd NOT LIKE '/sdcard/DSHA/渠道/qq-群' AND cwd NOT LIKE '%/群\\_%' ESCAPE '\\'"
  const byPerson = identityMode !== 'cwd' && hasPersonIdColumn(db)
  let cols = 'id, at, role, cwd, raw_text'
  if (byPerson) {
    const owner = ownerPersonSql(ownerPersonCfg ?? {})
    cols = 'id, at, role, cwd, raw_text, person_id'
    where.push(owner.sql)
    args.push(...owner.args)
    if (excludeGroup) where.push(groupClause)
  } else if (trusted.length) {
    const clauses = []
    for (const d of trusted) { clauses.push("(cwd = ? OR cwd LIKE ? || '/%')"); args.push(d, d) }
    where.push(`(${clauses.join(' OR ')})`)
  } else if (excludeGroup) {
    where.push(groupClause)
  }
  const sql = `
    SELECT ${cols}
    FROM raw_meta
    WHERE ${where.join(' AND ')}
    ORDER BY at DESC
    LIMIT ?
  `
  const rows = db.prepare(sql).all(...args, Number(limit) || 600).reverse()
  return rows.map((r) => ({
    ...r,
    text: String(r.raw_text ?? '').replace(/\s+/g, ' ').trim().slice(0, 300),
    // 'legacy' = 这次没走人粒度（identityMode:'cwd' 或库没有 person_id 列），只是标注，不参与过滤
    personKind: byPerson ? classifyPersonRow(r, ownerPersonCfg ?? {}).kind : 'legacy',
  })).filter((r) => r.text)
}

/**
 * 拼给模型的对话摘录（带序号，便于 source 回填）。
 *
 * 她自己那两行与摘要同口径：给了 `selfId` → `我(self:xxxxxxxx)` / `我·想(self:xxxxxxxx)`；
 * 拿不到（没给 / `self:unknown`）→ 退化回 `汐` / `汐的思考`，**不丢行、不输出半句 `我(`**。
 *
 * @param {object[]} rows gatherWindow() 的行
 * @param {number} [maxChars] 摘录字数上限
 * @param {{selfId?: string}} [opts] 她的人格标识（由调用方从人格层取）
 */
export function buildDigestText(rows, maxChars = 12000, { selfId = '' } = {}) {
  const lines = []
  const selfLabel = selfShortLabel(selfId)
  let used = 0
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]
    const who = r.role === 'user' ? '主人'
      : r.role === 'self-thought' ? (selfLabel ? `我·想(${selfLabel})` : '汐的思考')
        : (r.role === 'self' || r.role === 'assistant') ? (selfLabel ? `我(${selfLabel})` : '汐')
          : String(r.speaker || r.role || '?')
    const line = `#${i + 1} [${who}] ${r.text}`
    if (used + line.length + 1 > maxChars) break
    lines.push(line)
    used += line.length + 1
  }
  return lines.join('\n')
}

const dayKey = (ms) => new Date(ms).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' })

/**
 * 写一次日结（dryRun 时只落 JSON 报告）。
 *
 * `ownerPersonCfg` = **插件级**配置（loadConfig() 的产物），只为取 `digest.ownerPersonIds`
 * （主人身份集与摘要共用一份，不在这里另写一套）。
 */
export async function dailyConsolidate({ db, ctx, cfg: rawCfg, log, now = Date.now(), dataDir = '', ownerCwds = [], ownerPersonCfg = null, selfId = '' } = {}) {
  const cfg = normCfg(rawCfg)
  const until = Number(now)
  const lastRaw = db.prepare("SELECT v FROM meta WHERE k='consolidate.lastAt'").get()?.v
  // 2026-11-26 S5a：since = max(上次成功时间, until - backfillHours)。旧写法 max(lastAt, until-24h)
  // 会在「昨天跑挂了」时把昨天那一段永久丢掉（实测 11-14 三次 timeout 之后那天的对话再没进过巩固）；
  // 首次跑（没有 lastAt）仍按 windowHours，避免一口气回补三天。
  const lastAt = Number(lastRaw) > 0 ? Number(lastRaw) : 0
  const since = lastAt > 0 ? Math.max(lastAt, until - cfg.backfillHours * 3600000) : until - cfg.windowHours * 3600000
  const rows = gatherWindow(db, {
    since, until, limit: cfg.maxInputRows,
    excludeGroup: cfg.excludeGroup, ownerCwds,
    identityMode: cfg.identityMode, ownerPersonCfg,
  })
  if (rows.length < 5) return { ok: false, reason: 'too-few', rows: rows.length }

  // 摘录里她自己的行用第一人称 + 人格短标识（拿不到 selfId 时 buildDigestText 自己退化，不丢行）
  const text = buildDigestText(rows, cfg.maxInputChars, { selfId })
  // 2026-11-16 P0-2：日结模型调用进 operations 账本；id 带窗口，所以「同一窗口重跑」不重复扣费，
  // 换窗口（第二天/手动补跑）是另一个操作，不会被旧结果挡住。
  const llm = await consolidateByLlm({
    ctx, text, config: cfg.llm, log,
    db,
    requestId: `daily:${dayKey(until)}:${since}-${until}`,
    now: until,
  })
  if (!llm.ok) {
    try { log?.warn?.(`日结跳过：${llm.reason}`) } catch {}
    return { ok: false, reason: llm.reason, detail: llm.detail ?? null, rows: rows.length }
  }
  const candidates = (llm.facts || []).filter((f) => Number(f.confidence ?? 0) >= cfg.minConfidence)
  const existing = db.prepare(`
    SELECT id, kind, text, importance, created_at_epoch, last_access_epoch, access_count, pinned, meta
    FROM memories
    WHERE status='active' AND created_at_epoch >= ?
    ORDER BY id DESC LIMIT 500
  `).all(until - 90 * 86400000)
  // 2026-11-26 S5a：先按 confidence 降序再截断到 maxFacts。
  // 旧写法「凑够 maxFacts 就 break」让模型给的**顺序**决定取舍（模型先给弱条目就把强条目挤出局）；
  // 去重仍跑完整的候选集，截断放在最后，maxFacts 才是真正的「上限」而不是「提前退出条件」。
  candidates.sort((a, b) => Number(b.confidence ?? 0) - Number(a.confidence ?? 0))
  const kept = []
  const duplicates = []
  for (const f of candidates) {
    const dup = bestMatch(f.text, [...existing, ...kept], { threshold: cfg.dedupeThreshold })
    if (dup) {
      duplicates.push({ text: f.text, matchId: dup.item.id ?? null, matchText: String(dup.item.text ?? '').slice(0, 60), score: Number(dup.score.toFixed(3)) })
      continue
    }
    kept.push(f)
  }
  const droppedByCap = Math.max(0, kept.length - cfg.maxFacts)
  const factsKept = kept.slice(0, cfg.maxFacts)
  const result = {
    ok: true,
    at: until,
    day: dayKey(until),
    dryRun: cfg.dryRun,
    window: {
      since, until, rows: rows.length,
      user: rows.filter((r) => r.role === 'user').length,
      self: rows.filter((r) => r.role === 'self').length,
      thought: rows.filter((r) => r.role === 'self-thought').length,
      // 2026-11-28 P2（D14=C）：本次取数走的是哪条口径 + 人粒度分布（可观测「别人的私聊真的没进来」；
      // 'legacy' = identityMode:'cwd' 或库没有 person_id 列，这次没做人粒度判定）
      identityMode: cfg.identityMode,
      person: {
        owner: rows.filter((r) => r.personKind === 'owner').length,
        self: rows.filter((r) => r.personKind === 'self').length,
        legacy: rows.filter((r) => r.personKind === 'legacy').length,
      },
      backfilled: lastAt > 0 && lastAt < until - cfg.windowHours * 3600000,
    },
    facts: factsKept,
    droppedByCap,
    duplicates,
    lessons: (llm.lessons || []).filter((x) => Number(x.confidence ?? 0) >= 0.65).slice(0, 2),
    shortterm: (llm.shortterm || []).slice(0, cfg.maxShortterm),
    profile: llm.profile || '',
    sources: rows.map((r, i) => ({ n: i + 1, id: r.id, at: r.at, role: r.role })).slice(0, 400),
  }

  // 2026-11-12 P0：顺手更新语感统计（只读 raw_meta，写 style.json；人格插件会读取）
  try { if (dataDir) result.style = writeStyleFile(db, dataDir, { now: until, cwdPrefixes: ownerCwds }) } catch {}

  if (cfg.dryRun) {
    let reportPath = ''
    if (dataDir) {
      const dir = join(dataDir, 'consolidate')
      mkdirSync(dir, { recursive: true })
      reportPath = join(dir, `dryrun-${result.day}.json`)
      writeFileSync(reportPath, JSON.stringify(result, null, 2), 'utf8')
    }
    // dry-run 不碰 meta/profiles：L2/L3 只在正式写入分支里跑（要用 dry-run 看块，就直接看真实写入的日志/报告）
    return { ...result, reportPath, blocks: { enabled: cfg.blocks.enabled, ran: false, reason: 'dry-run' }, applied: { facts: 0, profile: false } }
  }

  // 正式写入：facts 已按置信度过滤、按相似度去重
  // 2026-11-26 S5a 引文门禁：传 sourceText + provenanceMode:'session'，让 quote 走 deriveQuote
  // （能找出与原文的重叠片段就落 quote/provenance='derived'；模型转述、无重叠就 quote='' +
  // provenance='no-overlap'，**不抛不丢**）。这里刻意不传 quote：传了非空 quote 而它不在原文里
  // 会被 resolveQuote 硬拒，整条记忆静默丢失（最坏情况一行 facts 都进不来）。
  let inserted = 0
  const newL1 = []
  for (const f of factsKept) {
    const dup = db.prepare('SELECT id FROM memories WHERE text=? LIMIT 1').get(f.text)
    if (dup) continue
    const srcRow = Number(f.source) > 0 ? rows[Number(f.source) - 1] : null
    const newId = await insertMemory(db, {
      kind: f.kind,
      text: f.text,
      detail: '日结归纳',
      importance: Math.min(0.9, 0.5 + 0.3 * Number(f.confidence || 0.6)),
      speakerId: 'owner',
      sourceChannel: 'consolidate',
      sourceMsgId: f.source ? `raw:${srcRow?.id ?? ''}` : '',
      sourceTs: until,
      extractorVersion: 'consolidate-v1',
      layer: 'auto',
      scopeType: 'owner',
      scopeId: '',
      confidence: f.confidence ?? 0.6,
      quote: '',
      sourceText: srcRow ? String(srcRow.text ?? '') : '',
      provenanceMode: 'session',
      meta: { consolidated: true, day: result.day },
    })
    inserted++
    newL1.push({ id: Number(newId), kind: f.kind, text: f.text, confidence: Number(f.confidence ?? 0.6) })
  }
  // 教训/道理：从重复事件提炼，独立 kind，宁少勿多
  let lessonsInserted = 0
  for (const l of (result.lessons || [])) {
    const dup = db.prepare('SELECT id FROM memories WHERE text=? LIMIT 1').get(l.text)
    if (dup) continue
    await insertMemory(db, {
      kind: 'lesson', text: l.text, detail: '日结提炼', importance: Math.min(0.9, 0.55 + 0.3 * Number(l.confidence || 0.65)),
      speakerId: 'owner', sourceChannel: 'consolidate', sourceTs: until, layer: 'auto',
      scopeType: 'owner', scopeId: '', confidence: l.confidence ?? 0.65,
      meta: { consolidated: true, lesson: true, day: result.day },
    })
    lessonsInserted++
  }

  // 短期记忆层：最近 3 天还要用的约定/待办/状态（独立表，不进 memories）
  let shorttermInserted = 0
  if (cfg.maxShortterm > 0) {
    try {
      const ttl = cfg.shorttermTtlHours * 3600000
      db.prepare('DELETE FROM shortterm WHERE expires_at <= ?').run(until)
      const ins = db.prepare(`INSERT INTO shortterm(self_id,scope_type,scope_id,kind,content,context,importance,at,expires_at,created_at)
        VALUES('','owner','',?,?,?,?,?,?,?)`)
      for (const s of (llm.shortterm || []).slice(0, cfg.maxShortterm)) {
        ins.run(s.kind || 'event', anchorRelativeTime(s.content, until), anchorRelativeTime(s.context || '', until), Number(s.importance) || 0.5, until, until + ttl, until)
        shorttermInserted++
      }
    } catch (e) { try { log?.warn?.(`短期记忆写入失败：${e?.message ?? e}`) } catch {} }
  }

  // 画像归属：L2/L3 打开且 L3 启用时，profiles 归 L3（≤300 字、四段、每 3 天或 20 条新 L1 才重写），
  // 日结自带的 ≤200 字 profile 不再写 —— 否则「非 L3 日」的日结会把 L3 画像整段覆盖回 200 字流水版，
  // l3.history 里那一版就跟 profiles 对不上了（实测演示里踩到：重跑一次 profiles 从 70 字变回 14 字）。
  const l3Authoritative = cfg.blocks.enabled === true && cfg.blocks.l3?.enabled === true
  const profileWritten = Boolean(cfg.writeProfile && result.profile && !l3Authoritative)
  if (profileWritten) {
    db.prepare('INSERT INTO profiles(speaker_id,summary,updated_at) VALUES(?,?,?) ON CONFLICT(speaker_id) DO UPDATE SET summary=excluded.summary, updated_at=excluded.updated_at')
      .run('owner', result.profile, until)
  }
  // L2 主题块 + L3 画像：只并「本次真正入库的 L1」（newL1）。默认关，失败只 warn，不影响日结主链。
  let blocks = null
  if (cfg.blocks.enabled) {
    try {
      blocks = await runBlocks({ db, ctx, cfg: cfg.blocks, newL1, now: until, log })
    } catch (e) {
      blocks = { ok: false, reason: 'error', detail: String(e?.message ?? e).slice(0, 160) }
      try { log?.warn?.(`主题块失败：${e?.message ?? e}`) } catch {}
    }
  }
  db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('consolidate.lastAt',?)").run(String(until))
  db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('consolidate.lastResult',?)").run(JSON.stringify({ at: until, facts: inserted, skippedDuplicates: duplicates.length, profile: profileWritten, profileSkipped: l3Authoritative ? 'l3-authoritative' : null, blocks: blocks ? { ok: blocks.ok === true, changed: blocks.changed?.length ?? 0, l3: blocks.l3?.ran === true } : null }))
  return {
    ...result,
    blocks: blocks ?? { enabled: false, ran: false, reason: 'disabled' },
    applied: { facts: inserted, lessons: lessonsInserted, shortterm: shorttermInserted, profile: profileWritten, profileSkipped: l3Authoritative ? 'l3-authoritative' : null, blocks: blocks?.changed?.length ?? 0, l3: blocks?.l3?.ran === true },
  }
}
