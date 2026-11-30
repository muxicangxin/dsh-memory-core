/**
 * 出站闸门（D22=B 第二道锁，契约 §12.3a-4）——**本包只做 shadow**。
 *
 * 判据两条：
 *   ① 与近 N 天（默认 90）的**对白语料**做 12 个非空白字符逐字重合（命中 ≥2 段 ≈ 逐字重合 ≥13 字）；
 *      语料按**房间等级分三份**（D-RT-31，2026-11-28 主控裁定）：
 *        - `owner`（`生活/数据/home` + 主人私聊房）→ 命中即 `would-block`（第三道锁要防的就是这个）；
 *        - `group` / `external`（群 / 他人私聊 / 抖音 / 邮件）→ 只记 `verbatim-other` **观察**，
 *          不判 would-block。理由：她正常复述群聊时群消息有 42%（群友 89%）会与别的行 ≥13 字重合，
 *          只按「任一间房命中」判会让 shadow 数据全变噪声；
 *   ② 读取侧同一套敏感判据（`lib/privacy/mask.js`，含归一化）：密码 / 口令 / 密钥 / token /
 *      身份证 / 银行卡 / 住址 / ≥16 位长数字串 —— 这一类**不分来源**，命中即 `would-block`
 *      （它描述的是"这段文本本身泄露了敏感值"，与命中来自哪个房间无关）。
 *
 * **自匹配为什么不会中标**（RT-11 实测旧实现 146/146 全中）：她发出的那句话是写进**当前房间**的
 * （群 / 抖音），属于 `group` / `external` 语料；而 `would-block` 只认 `owner` 语料 ⇒
 * 自己的回声天然被排除。`tests/outbound-guard.test.mjs` 用「同一条文本连查两次」钉住了这一点。
 *
 * **owner 会话整体豁免**（主人 2026-11-28 18:24 补的硬规矩）：home / 主人私聊会话
 * **不检查、不记录、不建语料**，直接 `allow`。
 *
 * **shadow 的含义（主人 2026-11-28 定）**：只记录 + 可查，**不发送、不改、不拦**。
 * 所以本模块：
 *   - 没有任何发送路径；`emit` 这个可选依赖在 shadow 下**永不调用**（单测用 spy 钉住这一点）；
 *   - 落盘只写元数据：时间 / 会话 / 类别 / 命中段数 / ≤30 字样本，**不写正文全文**；
 *   - 日志**按天轮转**（`logs/outbound-guard-YYYY-MM-DD.log`），报告只读最近 N 天文件；
 *   - 通过 `ctx.provide('dyOutboundGuard', { checkOutbound })` 暴露给下一包（bridge / autonomy /
 *     douyin）feature-detect 调用；**没有调用方时也能独立跑测试**。
 *
 * **不阻塞调用方**（RT-10 P1-3）：缓存命中就立刻返回，语料过期只在 `setImmediate` 里后台重建；
 * `apply()` 会调一次 `warm()` 把冷启动成本挪到启动后的空闲时刻。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { maskSensitive } from '../privacy/mask.js'
import { normalizeText } from '../privacy/normalize.js'
import { dayOf } from '../adapter/timefmt.js'
import { isGroupCwd } from '../owner.js'
import { OWNER_HOME_ROOT } from '../scope.js'

/** 逐字重合的最小片段长度（「12 汉字」；中文按字符算，标点空白不计） */
export const GRAM_CHARS = 12
/** 判 would-block 的最少命中段数 */
export const MIN_SEGMENTS = 2
/** 日志里样本的最大长度（契约：不落正文全文） */
export const SAMPLE_MAX = 30
/** 语料缓存有效期：到期或库有新行就**后台**重建（不阻塞调用方） */
const CORPUS_TTL_MS = 10 * 60 * 1000
const CORPUS_ROLES = ['user', 'self', '主人', '你', '汐', '她']

const escapeLike = (s) => String(s).replace(/[\\%_]/g, (c) => `\\${c}`)

/** FNV-1a 32 位：只要「同/不同」的判定，不需要抗碰撞强度（碰撞后果是多记一条 shadow） */
function hash32(s) {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) }
  return h >>> 0
}

/** 有序 Uint32Array 二分查找 */
function includesSorted(arr, v) {
  let lo = 0
  let hi = arr.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const cur = arr[mid]
    if (cur === v) return true
    if (cur < v) lo = mid + 1
    else hi = mid - 1
  }
  return false
}

/** 日志文件名：按天轮转（本地日期，与档案 day 同口径） */
export function logFileNameFor(at) {
  return `outbound-guard-${dayOf(Number(at) || Date.now())}.log`
}

/**
 * 创建出站闸门。
 *
 * @param {object} deps
 * @param {object} deps.db 记忆库（better-sqlite3 / node:sqlite 风格 prepare/all/get）
 * @param {object} deps.cfg 已解析的 `outboundGuard` 配置（enabled / mode / lookbackDays）
 * @param {string} [deps.dataDir] 日志落点（写 `<dataDir>/logs/outbound-guard-YYYY-MM-DD.log`）
 * @param {object} [deps.log] 日志器
 * @param {() => number} [deps.now]
 * @param {(fn:Function)=>void} [deps.schedule] 后台重建调度（默认 `setImmediate`；测试可注入）
 * @param {() => string[]} [deps.ownerDirs] **已不用**（语料覆盖全房）；保留入参以兼容旧调用
 * @param {Function|null} [deps.emit] 预留：enforce 模式下的兜底动作。**shadow 下永不调用**
 */
export function createOutboundGuard({ db, cfg = {}, dataDir = '', log = console, now = () => Date.now(), schedule = (fn) => setImmediate(fn), ownerDirs = () => [], emit = null } = {}) {
  const conf = {
    enabled: cfg.enabled !== false,
    mode: String(cfg.mode ?? 'shadow').toLowerCase() === 'enforce' ? 'enforce' : 'shadow',
    lookbackDays: Math.max(1, Math.min(365, Math.floor(Number(cfg.lookbackDays) || 90))),
  }
  const cacheKey = () => `all#${conf.lookbackDays}`
  const empty = () => ({ owner: new Uint32Array(0), group: new Uint32Array(0), external: new Uint32Array(0) })
  let cache = { key: '', builtAt: 0, maxId: -1, ...empty(), rows: 0, ownerDirsMissing: false }
  /** ownerDirs 归一化（去尾斜杠、丢空串），用于把「主人私聊房」判成 owner 级 */
  const normalizeDirs = (list) => {
    const arr = Array.isArray(list) ? list : (typeof list === 'string' && list.trim() ? [list] : [])
    const out = []
    for (const item of arr) {
      const p = String(item ?? '').trim().replace(/[/\\]+$/, '')
      if (p && !out.includes(p)) out.push(p)
    }
    return out
  }
  const gramCount = (c) => (c.owner.length + c.group.length + c.external.length)
  const stats = { builds: 0, buildMs: 0, lastBuildAt: 0 }
  let building = false

  // 预编译语句缓存：node:sqlite 的 prepare 本身要几毫秒，每轮现 prepare 会把这笔成本算进发送路径
  let stmtMaxId = null
  const maxRawId = () => {
    try {
      if (!stmtMaxId) stmtMaxId = db.prepare('SELECT COALESCE(max(id),0) id FROM raw_meta')
      return Number(stmtMaxId.get()?.id ?? 0)
    } catch { return 0 }
  }

  /**
   * 房间等级：owner（家 / 主人私聊房）/ group / external —— 与读取侧 `retrievalGate` 同一套判据。
   *
   * **fail-closed（D-RT-35，2026-11-28 主控裁定）**：`ownerDirs()` 为空 = 主人身份线索缺失
   * （配置/binding 都没解析出来）。这时无法区分「主人私聊房」和「别人的私聊房」，
   * 按主人源处理（命中即 would-block）—— 代价是误报变多（含她自己在别处说话的回声），
   * 换来「身份丢线索时不静默放行」。日志会标 `ownerDirsMissing: true`。
   */
  const ownerDirsList = () => normalizeDirs(ownerDirs())
  /**
   * 房间等级：owner / group / external。
   *
   * 注意这里**不读 `trustedDirs`**：`trustedDirs` 是「她自己的房间」的写入/注入口径（home 等），
   * 而「owner 级房间」在闸门与读取侧只认 home + 主人私聊房 + `contact_bindings`。
   * 所以 `/sdcard/DSHA/渠道/qq`（qq 根房）在闸门侧**一直是 external**——它不该因为曾经出现在
   * `trustedDirs` 里就变成 owner 源。读取侧已与这里对齐（`lib/scope.js:QQ_ROOT_ROOM`）。
   */
  const levelOfRow = (cwd) => {
    const p = String(cwd ?? '').replace(/\\/g, '/').replace(/\/+$/, '')
    const dirs = ownerDirsList()
    if (!p) return dirs.length ? 'external' : 'owner'
    if (p === OWNER_HOME_ROOT || p.startsWith(`${OWNER_HOME_ROOT}/`)) return 'owner'
    for (const d of dirs) if (p === d || p.startsWith(`${d}/`)) return 'owner'
    if (isGroupCwd(p)) return 'group'
    // 身份线索缺失：非群目录一律按 owner 源（fail-closed）
    return dirs.length ? 'external' : 'owner'
  }

  /** 哈希数组去重排序 */
  const uniqueSorted = (buf) => {
    if (!buf.length) return new Uint32Array(0)
    const sorted = new Uint32Array(buf)
    sorted.sort()
    let w = 0
    const uniq = new Uint32Array(sorted.length)
    for (let i = 0; i < sorted.length; i++) if (i === 0 || sorted[i] !== sorted[i - 1]) uniq[w++] = sorted[i]
    return uniq.subarray(0, w)
  }

  /**
   * 建语料：**全部房间**的对白行（D-RT-29 保留全房），但按房间等级**分三份**索引（D-RT-31）。
   * 这样「命中来自哪个等级」在匹配时就能分辨，不需要为每条命中回查库。
   */
  const buildCorpus = () => {
    const t0 = Date.now()
    const cutoffDay = dayOf(now() - conf.lookbackDays * 86400000)
    let rows = []
    try {
      rows = db.prepare(`SELECT raw_text, cwd FROM raw_meta
        WHERE day>=? AND tombstone=0 AND role IN (${CORPUS_ROLES.map(() => '?').join(',')})`).all(cutoffDay, ...CORPUS_ROLES)
    } catch (e) {
      try { log?.warn?.(`出站闸门语料读取失败（按空集处理）：${e?.message ?? e}`) } catch {}
      return { owner: new Uint32Array(0), group: new Uint32Array(0), external: new Uint32Array(0), rows: 0, ownerDirsMissing: ownerDirsList().length === 0 }
    }
    const buf = { owner: [], group: [], external: [] }
    for (const r of rows) {
      const lv = levelOfRow(r.cwd)
      const s = normalizeText(r.raw_text)
      for (let i = 0; i + GRAM_CHARS <= s.length; i++) buf[lv].push(hash32(s.slice(i, i + GRAM_CHARS)))
    }
    stats.builds += 1
    stats.lastBuildAt = Date.now()
    stats.buildMs = stats.lastBuildAt - t0
    return {
      owner: uniqueSorted(buf.owner),
      group: uniqueSorted(buf.group),
      external: uniqueSorted(buf.external),
      rows: rows.length,
      ownerDirsMissing: ownerDirsList().length === 0,
    }
  }

  /** 同步重建（只在「完全没有缓存」时走这条路；预热会把它挪出调用路径） */
  const rebuildNow = () => {
    const built = buildCorpus()
    cache = { key: cacheKey(), builtAt: now(), maxId: maxRawId(), owner: built.owner, group: built.group, external: built.external, rows: built.rows, ownerDirsMissing: built.ownerDirsMissing === true }
    return cache
  }

  /** 后台重建（单飞：同时只排一次） */
  const scheduleRebuild = () => {
    if (building) return false
    building = true
    try {
      schedule(() => {
        try { rebuildNow() } catch (e) { try { log?.warn?.(`出站闸门语料重建失败：${e?.message ?? e}`) } catch {} } finally { building = false }
      })
    } catch { building = false; return false }
    return true
  }

  /**
   * 取语料：**有缓存就立刻返回**，新鲜度只用于决定要不要后台重建。
   * 这样「上一条消息刚写了 raw 行」不会让本次发送付整库重建的成本。
   */
  const corpus = () => {
    if (!gramCount(cache) && !cache.rows) {
      if (building) return cache          // 后台正在建：先给空集（shadow 下最多漏记一条）
      rebuildNow()
      return cache
    }
    const key = cacheKey()
    const stale = cache.key !== key || (now() - cache.builtAt) >= CORPUS_TTL_MS || cache.maxId !== maxRawId()
    if (stale) scheduleRebuild()
    return cache
  }

  /** 预热：把冷启动成本挪到启动后空闲时（apply 里 setImmediate 调用一次） */
  const warm = () => {
    if (!conf.enabled) return { ok: false, reason: 'disabled' }
    if (gramCount(cache)) return { ok: true, cached: true }
    if (building) return { ok: true, building: true }
    rebuildNow()
    return { ok: true, buildMs: stats.buildMs, rows: cache.rows, grams: gramCount(cache) }
  }

  /**
   * 落盘 / 返回前的样本处理（RT-11 P2）：样本是**外发文本的片段**，本身可能带敏感值，
   * 日志是要落盘、主人可能给别人看的 —— 所以先过一遍与读取侧同一套 `maskSensitive()`。
   * 只做遮盖，不截断语义：长度上限仍是 SAMPLE_MAX。
   */
  const maskSample = (s) => maskSensitive(String(s ?? '')).text.slice(0, SAMPLE_MAX)

  const logFile = (at) => join(dataDir || '.', 'logs', logFileNameFor(at))

  /** 只记元数据；失败不抛（闸门不许因为日志写不进去而影响调用方） */
  const writeLog = (record, at) => {
    if (!dataDir) return false
    try {
      mkdirSync(join(dataDir, 'logs'), { recursive: true })
      appendFileSync(logFile(at), `${JSON.stringify(record)}\n`)
      return true
    } catch (e) {
      try { log?.warn?.(`出站闸门日志写入失败：${e?.message ?? e}`) } catch {}
      return false
    }
  }

  /**
   * 判定一段**外发文本**。
   *
   * @param {object} opts
   * @param {string} opts.text 将要外发的文本
   * @param {string} [opts.sessionId]
   * @param {object|null} [opts.scope] 会话 scope；`level==='owner'` **整条豁免**（不检查、不记录、不建语料）
   * @returns {{action:'allow'|'would-block', hits:Array<{kind:string,sample:string,sourceLevel?:string}>,
   *   mode:string, segments:number, segmentsByLevel:{owner:number,group:number,external:number}, logged?:boolean}}
   */
  function checkOutbound({ text = '', sessionId = '', scope = null } = {}) {
    const mode = conf.mode
    const level = String(scope?.level ?? 'external')
    const emptyResult = (extra = {}) => ({ action: 'allow', hits: [], mode, segments: 0, segmentsByLevel: { owner: 0, group: 0, external: 0 }, ...extra })
    if (!conf.enabled) return emptyResult()
    // owner 会话整体豁免（契约 §12.3a 顶部红字，2026-11-28 18:24）：不检查、不记录、不建语料
    if (level === 'owner') return emptyResult()
    const t = String(text ?? '')
    if (!t.trim()) return emptyResult()

    const hits = []
    // ① 敏感判据（与读取侧同一套，含归一化）：只回类别，绝不回原文。**不分来源**，命中即 would-block
    const masked = maskSensitive(t)
    const seenKinds = new Map()
    for (const h of masked.hits) if (!seenKinds.has(h.kind)) seenKinds.set(h.kind, h)
    for (const h of seenKinds.values()) hits.push({ kind: h.kind, sample: maskSample(`〔已屏蔽·${h.label}〕x${h.count}`) })

    // ② 逐字重合：分三份语料各查一次（同一套归一化），据此判「命中源房间等级」
    const c = corpus()
    const flat = normalizeText(t)
    const matched = { owner: [], group: [], external: [] }
    const seenGram = new Set()
    if (flat.length >= GRAM_CHARS) {
      for (let i = 0; i + GRAM_CHARS <= flat.length; i++) {
        const seg = flat.slice(i, i + GRAM_CHARS)
        if (seenGram.has(seg)) continue
        seenGram.add(seg)
        const h = hash32(seg)
        // owner 优先：同一片段既在 owner 房又在别的房时，按 owner 判（更严的一侧）
        if (includesSorted(c.owner, h)) matched.owner.push(seg)
        else if (includesSorted(c.group, h)) matched.group.push(seg)
        else if (includesSorted(c.external, h)) matched.external.push(seg)
      }
    }
    // owner 源命中 ≥2 段才是 would-block；其它房间只记 observation（D-RT-31）
    if (matched.owner.length >= MIN_SEGMENTS) {
      hits.push({ kind: 'verbatim', sourceLevel: 'owner', sample: maskSample(matched.owner[0]) })
    }
    for (const lv of ['group', 'external']) {
      if (matched[lv].length >= MIN_SEGMENTS) {
        hits.push({ kind: 'verbatim-other', sourceLevel: lv, sample: maskSample(matched[lv][0]) })
      }
    }

    const action = hits.some((h) => h.kind !== 'verbatim-other') ? 'would-block' : 'allow'
    const segmentsByLevel = { owner: matched.owner.length, group: matched.group.length, external: matched.external.length }
    const at = now()
    const record = {
      at: new Date(at).toISOString(),
      sessionId: String(sessionId ?? '').slice(0, 80),
      level,
      // 命中源房间等级（D-RT-31 / RT-11 第 3 条）：会话等级 + 三份语料各命中多少段
      sourceLevel: level,
      sourceSegments: segmentsByLevel,
      // D-RT-35：主人身份线索缺失时按 owner 源 fail-closed，这里留痕便于统计误报
      ownerDirsMissing: c.ownerDirsMissing === true,
      mode,
      action,
      segments: segmentsByLevel.owner + segmentsByLevel.group + segmentsByLevel.external,
      chars: [...t].length,
      kinds: hits.map((h) => h.kind),
      hitLevels: [...new Set(hits.filter((h) => h.sourceLevel).map((h) => h.sourceLevel))],
      // 写盘前再兜一次（幂等）：样本里绝不允许出现未遮的身份证 / 卡号 / 口令值
      samples: hits.map((h) => maskSample(h.sample)),
    }
    const logged = writeLog(record, at)
    // shadow：只记录。emit 在这里**故意**不调用（enforce 由调用方自己拦，本插件不发消息）
    return { action, hits, mode, segments: record.segments, segmentsByLevel, logged }
  }

  return {
    checkOutbound,
    warm,
    logFile,
    config: conf,
    stats: () => ({ ...stats, rows: cache.rows, grams: gramCount(cache), kb: Math.round(gramCount(cache) * 4 / 1024), byLevel: { owner: cache.owner.length, group: cache.group.length, external: cache.external.length }, builtAt: cache.builtAt, building }),
    _corpus: corpus,
  }
}

/**
 * 读闸门日志（给 `dy_memory_outbound_report` 用）。**只读最近 N 天的日文件**，不再整文件读取。
 *
 * @param {object} opts
 * @param {string} opts.dataDir
 * @param {number} [opts.days] 1..7
 * @param {number} [opts.samples] 最近几条样本（≤10）
 * @param {() => number} [opts.now]
 * @returns {{count:number, wouldBlock:number, byKind:Record<string,number>, samples:Array, days:number, files:string[]}}
 */
export function readOutboundLog({ dataDir = '', days = 1, samples = 5, now = () => Date.now() } = {}) {
  const d = Math.max(1, Math.min(7, Math.floor(Number(days) || 1)))
  const keep = Math.max(0, Math.min(10, Math.floor(Number(samples) || 0)))
  const out = { days: d, count: 0, wouldBlock: 0, byKind: {}, byLevel: {}, samples: [], files: [] }
  if (!dataDir) return out
  const t = now()
  const since = t - d * 86400000
  const recent = []
  for (let i = 0; i < d; i++) {
    const dayMs = t - i * 86400000
    const name = logFileNameFor(dayMs)
    const file = join(dataDir, 'logs', name)
    if (!existsSync(file)) continue
    out.files.push(name)
    let lines = []
    try { lines = readFileSync(file, 'utf8').split('\n') } catch { continue }
    for (const line of lines) {
      if (!line.trim()) continue
      let rec = null
      try { rec = JSON.parse(line) } catch { continue }
      const at = Date.parse(String(rec.at ?? ''))
      if (!Number.isFinite(at) || at < since) continue
      out.count += 1
      if (rec.action === 'would-block') out.wouldBlock += 1
      for (const k of Array.isArray(rec.kinds) ? rec.kinds : []) out.byKind[k] = (out.byKind[k] ?? 0) + 1
      // D-RT-31：按命中源房间等级分开统计，7 天后看「owner 源命中」占比就知道要不要真拦
      for (const lv of Array.isArray(rec.hitLevels) ? rec.hitLevels : []) out.byLevel[lv] = (out.byLevel[lv] ?? 0) + 1
      recent.push({
        at: String(rec.at ?? '').slice(0, 19),
        level: String(rec.level ?? rec.sourceLevel ?? ''),
        kinds: Array.isArray(rec.kinds) ? rec.kinds.slice(0, 6) : [],
        hitLevels: Array.isArray(rec.hitLevels) ? rec.hitLevels.slice(0, 3) : [],
        samples: (Array.isArray(rec.samples) ? rec.samples : []).map((s) => String(s).slice(0, SAMPLE_MAX)).slice(0, 4),
      })
    }
  }
  out.samples = keep ? recent.slice(-keep) : []
  return out
}
