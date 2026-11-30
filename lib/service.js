/**
 * dyMemory 服务（契约 v1.1，阶段 2 骨架）
 *
 * 只暴露契约 §3 的五个方法：
 *   recall(query, {limit, allowCrossChannel, header})   → Hit[]
 *   episodeRecent(days, limit, header)                  → Episode[]
 *   addEpisode({text, at, source, actionId, ..., header})→ {id, duplicate?}
 *   contactOf(channel, externalId, {header})            → Contact | null
 *   lastUserMessageAt()                                 → number | null
 *
 * 硬约束（契约 v1.1 §3/§4）：
 * 1. **服务调用必须带 header**：`opts.header` 或 `opts.session.header`；无 header 一律 `E_PERMISSION`，
 *    不得当「本机受信调用」（子智能体/其他插件都可能无 header 调服务）。
 * 2. 子智能体 header（parentSession / origin=subagent / delegationDepth>0）一律 `E_PERMISSION`。
 * 3. 超时降级不抛到聊天：recall 3s→[]、episodeRecent 1s→[]、contactOf 200ms→null。
 * 4. persona 不在时 `addEpisode` 抛 `E_PERSONA_UNAVAILABLE`，其余方法照常返回。
 * 5. `lastUserMessageAt` 不敏感：不要求 header（契约 §3 明确「无；不敏感」）。
 *
 * 本文件不直接 import 插件内部状态，全部依赖由 index.js 注入，方便单测。
 */
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { lookupContact } from './store/contacts.js'
import { saveDiary as saveDiaryFile, DiaryError, MAX_DIARY_CHARS } from './diary/store.js'
import { listDiaryEntries } from './diary/read.js'
import { createHash } from 'node:crypto'
import { carryoverFor } from './inject/carryover.js'
import { handoffBrief as buildHandoffBrief } from './handoff/brief.js'
import { resolveConflictRow } from './conflict/resolve.js'
import { buildGroupDigest, digestMsgId, GROUP_CWD } from './group/digest.js'
import { buildGroupTurn, isGroupId } from './group/turn.js'
import { groupMemoryConfig } from './config.js'
import { scopeWhere, OWNER_HOME_ROOT } from './scope.js'
import { bindPerson, resolvePerson } from './store/people.js'
import { anchorRelativeTime } from './time/anchor.js'
import { shouldMirror, mirrorLineText, isOwnerRoom, XROOM_MAX_CHARS } from './xroom/mirror.js'

/** 契约 §5 的错误码 */
export const ERR = Object.freeze({
  PERSONA_UNAVAILABLE: 'E_PERSONA_UNAVAILABLE',
  PERMISSION: 'E_PERMISSION',
  DUPLICATE: 'E_DUPLICATE',
  BUSY: 'E_BUSY',
  TIMEOUT: 'E_TIMEOUT',
  INVALID_ARG: 'E_INVALID_ARG',
})

export class ServiceError extends Error {
  constructor(code, message, extra = {}) {
    super(message)
    this.name = 'ServiceError'
    this.code = code
    Object.assign(this, extra)
  }
}

/**
 * `channelEvents` 可读的渠道（契约 §18.9）。**白名单，不是参数透传**：
 * 传进来的 channel 不在这张表里 ⇒ `E_INVALID_ARG` + 空集，绝不当成「读全部渠道」。
 * 目前只有 `douyin`（Step2b 的调用方是人格层的抖音观看链）；要加渠道必须同改本表与契约。
 */
export const CHANNEL_READ_CHANNELS = Object.freeze(['douyin'])

/**
 * 每个渠道**允许被按来源细分**的白名单（`memories.meta.source`）。契约 §18.9。
 *
 * 为什么要这一层：同一渠道下「观看」与「评论」都是 `source_channel='douyin'` 的 episode，
 * 只按渠道读会把评论当成观看记忆去评分（S3 的前置）。来源**不许透传**：不在本表里的值一律 `E_INVALID_ARG`。
 */
export const CHANNEL_SOURCES = Object.freeze({
  douyin: Object.freeze(['douyin_watch', 'douyin_download', 'douyin_comment']),
})

/** 子智能体判定（契约 §4 的三个条件，任一命中即拒绝） */
export function isSubagentHeader(header) {
  if (!header || typeof header !== 'object') return false
  const parent = header.parentSession
  if (parent !== undefined && parent !== null && parent !== '') return true
  if (String(header.origin ?? '') === 'subagent') return true
  if (Number(header.delegationDepth ?? 0) > 0) return true
  return false
}

const HEADER_KEYS = ['cwd', 'id', 'origin', 'parentSession', 'delegationDepth', 'sessionId']

/** 判断一个对象本身是不是 header（而不是包着 header 的 opts） */
export function looksLikeHeader(v) {
  if (!v || typeof v !== 'object') return false
  return HEADER_KEYS.some((k) => k in v)
}

/**
 * 从各种调用形态里取 header：
 *   recall(q, {header}) / recall(q, {session:{header}}) / episodeRecent(d, n, header) / episodeRecent(d, n, {header})
 *   addEpisode({...header}) / contactOf(ch, ext, {header})
 * 返回 null 表示调用方没给。
 */
export function resolveHeader(...candidates) {
  for (const c of candidates) {
    if (!c || typeof c !== 'object') continue
    if (looksLikeHeader(c)) return c
    const nested = c.header ?? c.session?.header ?? c.actor?.session?.header
    if (nested && typeof nested === 'object') return nested
  }
  return null
}

/** 后台插件写身份（契约 v1.2 §5.1）：{ origin:'plugin', plugin:<name> } */
export function isPluginHeader(header) {
  return Boolean(header) && typeof header === 'object' && String(header.origin ?? '') === 'plugin'
}

/**
 * 方法入口守卫（契约 v1.2 §4/§5.1）。
 * - 无 header → E_PERMISSION
 * - 子智能体 header → E_PERMISSION（不返回任何 owner 数据）
 * - 后台插件身份：只有 `addEpisode` 放行（且 plugin 在 allowlist 内），其余方法一律拒绝
 */
export function guard(method, header, { allowPluginWrite = false, pluginAllowlist = [] } = {}) {
  if (!header || typeof header !== 'object') {
    throw new ServiceError(ERR.PERMISSION, `${method}：服务调用必须带 header`, { method })
  }
  if (isSubagentHeader(header)) {
    throw new ServiceError(ERR.PERMISSION, `${method}：子智能体不可调用记忆服务`, { method })
  }
  if (isPluginHeader(header)) {
    const plugin = String(header.plugin ?? '')
    // 精确匹配：allowlist 由代码/配置控制，不做 trim，避免拼写变体被放过
    const allowed = allowPluginWrite && Boolean(plugin) && pluginAllowlist.includes(plugin)
    if (!allowed) {
      throw new ServiceError(ERR.PERMISSION, `${method}：后台插件 ${plugin || '(未命名)'} 无该权限`, { method, plugin })
    }
  }
  return header
}

const TIMEOUT = Symbol('timeout')
const DEFAULTS = Object.freeze({
  recallTimeoutMs: 3000,
  episodeTimeoutMs: 1000,
  contactTimeoutMs: 200,
  maxEpisodeChars: 2000,
  defaultRecallLimit: 5,
  maxRecallLimit: 20,
  defaultEpisodeDays: 7,
  defaultEpisodeLimit: 20,
  maxEpisodeLimit: 100,
})

/** 超时即降级为 fallback，失败也不抛给调用方 */
async function withTimeout(label, fn, ms, fallback, onError) {
  let timer
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(TIMEOUT), Math.max(1, Number(ms) || 1))
    // 不要 unref：等待期间没有任何其它句柄时，进程会在超时前退出（test/CLI 场景）
    
  })
  try {
    const value = await Promise.race([
      Promise.resolve().then(fn).catch((e) => {
        onError?.(e)
        return fallback
      }),
      timeout,
    ])
    return value === TIMEOUT ? fallback : value
  } finally {
    clearTimeout(timer)
  }
}

function clampInt(v, def, min, max) {
  const n = Number(v)
  if (!Number.isFinite(n)) return def
  return Math.max(min, Math.min(Math.trunc(n), max))
}

function isBusyError(e) {
  return /locked|busy/i.test(String(e?.message ?? e))
}

/**
 * @param {object} deps
 * @param {object} deps.db                 node:sqlite 连接
 * @param {Function} deps.recallFn         (db, query, opts) => rows（index.js 注入现有 recall）
 * @param {Function} deps.getVectors       () => Map<id, Float32Array>
 * @param {Function} deps.getMonitor       () => armMonitor（可能尚未初始化）
 * @param {Function} deps.getPersona       () => dyPersona 服务 | undefined
 * @param {Function} deps.isOwnerHeader    (header) => boolean
 * @param {Function} deps.lastUserMessageAt () => number | null
 * @param {Function} deps.now              () => epoch ms
 * @param {Function} deps.hasColumn        (table, col) => boolean（阶段 2 表结构未迁移时降级）
 * @param {Function} deps.insertMemory     (db, rec) => id
 * @param {object} deps.cfg                插件配置
 * @param {object} deps.log                日志器
 */
export function createMemoryService(deps) {
  const { db, recallFn, getVectors, getMonitor, getPersona, isOwnerHeader, scopeForHeader = null, lastUserMessageAt, now, hasColumn, insertMemory, archiveEmail = null, rawArchive = null, cfg = {}, log, dataDir = '' } = deps
  // 兜底值与 `lib/config.js:DEFAULTS.servicePluginWriteAllowlist` 同一份（cfg 没给时的默认）：
  // 2026-11-29 起含 `dsh-channel-bridge`（契约 §16.4，跨房发送镜像走服务），理由见 config.js 的注释。
  const pluginAllowlist = Array.isArray(cfg.servicePluginWriteAllowlist) && cfg.servicePluginWriteAllowlist.length
    ? cfg.servicePluginWriteAllowlist.map((x) => String(x))
    : ['dsh-autonomy', 'dsh-channel-bridge']
  // E4：**读**白名单与写白名单分开；默认只放 autonomy。合成一份的话，放宽写权限会顺带放宽日记读。
  const readAllowlist = Array.isArray(cfg.servicePluginReadAllowlist) && cfg.servicePluginReadAllowlist.length
    ? cfg.servicePluginReadAllowlist.map((x) => String(x))
    : ['dsh-autonomy']
  // Step2b：渠道记忆的**读**白名单，**再单独立一份**。理由与 E4 同源、方向相反：
  // 收口 §15.5 #2 的调用方是人格层（`dsh-persona-core`）。若把它塞进 `servicePluginReadAllowlist`，
  // 就等于**顺带**把「读日记」也授权给它 —— 那正是 E4 拆两份名单要防的事。所以渠道读只认这份。
  const channelReadAllowlist = Array.isArray(cfg.servicePluginChannelReadAllowlist) && cfg.servicePluginChannelReadAllowlist.length
    ? cfg.servicePluginChannelReadAllowlist.map((x) => String(x))
    : ['dsh-persona-core']
  const T = { ...DEFAULTS, ...(cfg.serviceTimeouts ?? {}) }
  const warn = (m) => { try { log?.warn?.(m) } catch {} }
  const info = (m) => { try { log?.info?.(m) } catch {} }

  const memHas = (col) => {
    try { return typeof hasColumn === 'function' ? Boolean(hasColumn('memories', col)) : false } catch { return false }
  }

  /** persona 判空：契约要求 selfId() 可用，否则视为不可用 */
  const personaSelfId = () => {
    let persona
    try { persona = getPersona?.() } catch { persona = undefined }
    if (!persona || typeof persona.selfId !== 'function') return null
    let id = ''
    try { id = String(persona.selfId() ?? '') } catch { id = '' }
    if (!id) return null
    return id.startsWith('self:') ? id : `self:${id}`
  }

  const mapHit = (r) => ({
    id: Number(r.id),
    kind: String(r.kind ?? ''),
    text: String(r.text ?? ''),
    score: Number(Number(r?.scores?.rrf ?? r?.scores?.semantic ?? 0).toFixed(4)),
    sourceChannel: memHas('source_channel') ? String(r.source_channel ?? '') : '',
    sourceRef: memHas('source_ref') ? String(r.source_ref ?? '') : '',
  })

  const mapEpisode = (r) => ({
    id: Number(r.id),
    text: String(r.text ?? ''),
    at: Number(r.created_at_epoch ?? 0),
    source: String(r.extractor_version ?? ''),
    channel: (memHas('source_channel') ? String(r.source_channel ?? '') : '') || 'qq',
    ref: String(r.source_msg_id ?? ''),
  })

  /** recall：缺 header → E_PERMISSION；超时 3s → []；非 owner 只给 public fact/skill */
  async function recall(query, opts = {}) {
    const header = guard('recall', resolveHeader(opts))
    const q = String(query ?? '').trim()
    if (!q) return []
    const limit = clampInt(opts?.limit, T.defaultRecallLimit, 1, T.maxRecallLimit)
    const owner = Boolean(isOwnerHeader?.(header))
    let scope = null
    try { scope = typeof scopeForHeader === 'function' ? scopeForHeader(header) : null } catch { scope = null }
    return withTimeout(
      'recall',
      async () => {
        const rows = await recallFn(db, q, {
          vectors: getVectors?.(),
          gate: { semantic: cfg.semanticGate ?? 0.55, keyword: cfg.keywordGate ?? 0.35 },
          limit,
          monitor: getMonitor?.(),
          scope,
        })
        let visible = Array.isArray(rows) ? rows : []
        // 有 scope 时以 scope 为权威；旧 privacy 过滤只在没有 scope 的兼容路径生效
        if (!scope && !owner) {
          visible = visible.filter((r) => r.privacy === 'public' && (r.kind === 'fact' || r.kind === 'skill'))
        }
        if (opts?.allowCrossChannel !== true && memHas('source_channel')) {
          const channel = String(opts?.channel ?? header?.channel ?? 'qq')
          visible = visible.filter((r) => {
            const c = String(r.source_channel ?? '')
            return c === '' || c === channel
          })
        }
        return visible.map(mapHit)
      },
      T.recallTimeoutMs,
      [],
      (e) => warn(`dyMemory.recall 失败：${e?.message ?? e}`),
    )
  }

  /** episodeRecent：缺 header → E_PERMISSION；超时 1s → [] */
  async function episodeRecent(days = T.defaultEpisodeDays, limit = T.defaultEpisodeLimit, headerArg = null) {
    const header = guard('episodeRecent', resolveHeader(headerArg))
    const d = clampInt(days, T.defaultEpisodeDays, 1, 90)
    const n = clampInt(limit, T.defaultEpisodeLimit, 1, T.maxEpisodeLimit)
    let scope = null
    try { scope = typeof scopeForHeader === 'function' ? scopeForHeader(header) : null } catch { scope = null }
    const sw = scopeWhere(scope)
    return withTimeout(
      'episodeRecent',
      async () => {
        const since = now() - d * 86400000
        const rows = db.prepare(`SELECT id,text,created_at_epoch,source_msg_id,extractor_version,status
            FROM memories WHERE kind='episode' AND status='active' AND ${sw.sql} AND created_at_epoch>=?
            ORDER BY created_at_epoch DESC, id DESC LIMIT ?`).all(...sw.params, since, n)
        return rows.map(mapEpisode)
      },
      T.episodeTimeoutMs,
      [],
      (e) => warn(`dyMemory.episodeRecent 失败：${e?.message ?? e}`),
    )
  }

  /** addEpisode：缺 header → E_PERMISSION；无 persona → E_PERSONA_UNAVAILABLE；同 dedupeKey 返回已有 id */
  async function addEpisode(input = {}, opts = {}) {
    const header = guard('addEpisode', resolveHeader(input, opts), { allowPluginWrite: true, pluginAllowlist })
    let scope = null
    try { scope = typeof scopeForHeader === 'function' ? scopeForHeader(header) : null } catch { scope = null }
    const text = String(input?.text ?? '').trim()
    if (!text) throw new ServiceError(ERR.INVALID_ARG, 'addEpisode：text 不能为空', { method: 'addEpisode' })
    if (text.length > T.maxEpisodeChars) {
      throw new ServiceError(ERR.INVALID_ARG, `addEpisode：text 超过 ${T.maxEpisodeChars} 字`, { method: 'addEpisode', length: text.length })
    }
    const selfId = personaSelfId()
    if (!selfId) {
      throw new ServiceError(ERR.PERSONA_UNAVAILABLE, 'addEpisode：dyPersona 服务不可用，拒绝写入真实记忆', { method: 'addEpisode' })
    }

    const dedupeKey = String(input?.dedupeKey ?? '').trim()
    const sourceMsgId = dedupeKey ? `episode:${dedupeKey}` : ''
    if (sourceMsgId) {
      try {
        const exist = db.prepare("SELECT id FROM memories WHERE source_msg_id=? AND status='active' ORDER BY id DESC LIMIT 1").get(sourceMsgId)
        if (exist) return { id: Number(exist.id), duplicate: true }
      } catch (e) { warn(`addEpisode 幂等查询失败：${e?.message ?? e}`) }
    }

    const at = Number(input?.at ?? 0) || now()
    const channel = String(input?.channel ?? 'qq')
    const ref = String(input?.ref ?? '')
    const source = String(input?.source ?? 'manual')
    const actionId = input?.actionId == null ? '' : String(input.actionId)
    const subjectId = String(input?.subjectId ?? '')
    const meta = { source, actionId, channel, ref, dedupeKey, pendingIdentity: false, serviceVersion: 'v1.1', ingestedAt: now() }

    try {
      const id = await insertMemory(db, {
        kind: 'episode',
        text,
        detail: ref,
        clarity: 'clear',
        importance: 0.5,
        subject: subjectId,
        speakerId: selfId,
        conversationScope: '',
        scopeType: scope?.write?.scopeType ?? 'owner',
        scopeId: scope?.write?.scopeId ?? '',
        ownerScope: 'owner',
        privacy: 'owner',
        visibility: 'owner',
        sourceMsgId,
        sourceTs: at,
        extractorVersion: 'service-v1',
        confidence: 0.7,
        layer: 'auto',
        // 2026-11-28 D2=C：来源会话 id 取 guard 后 header 对应的 scope.sessionId（scopeForHeader 的 sessionId）
        sourceSessionId: String(scope?.sessionId ?? header?.id ?? ''),
        meta,
        // episode 的 created_at_epoch 取「事件发生时间」，episodeRecent(days) 才按发生时间筛
        createdAt: at,
      })
      // 阶段 3 表结构就位后自动补写；现在列不存在则跳过（不报错）
      if (memHas('subject_id') && subjectId) {
        try { db.prepare('UPDATE memories SET subject_id=? WHERE id=?').run(subjectId, id) } catch {}
      }
      if (memHas('source_channel')) {
        try { db.prepare('UPDATE memories SET source_channel=?, source_ref=? WHERE id=?').run(channel, ref, id) } catch {}
      }
      if (isPluginHeader(header)) info(`plugin-write ${String(header.plugin ?? '')} addEpisode #${id} dedupe=${dedupeKey || '(none)'}`)
      else info(`dyMemory.addEpisode #${id} source=${source} dedupe=${dedupeKey || '(none)'}`)
      return { id: Number(id), duplicate: false }
    } catch (e) {
      if (isBusyError(e)) throw new ServiceError(ERR.BUSY, 'addEpisode：SQLite busy，已重试仍失败', { method: 'addEpisode' })
      throw e
    }
  }

  /** contactOf：缺 header → E_PERMISSION；阶段 2 无 contacts 表 → null（契约允许） */
  async function contactOf(channel, externalId, opts = {}) {
    guard('contactOf', resolveHeader(opts))
    const ch = String(channel ?? '').trim()
    const ext = String(externalId ?? '').trim()
    if (!ch || !ext) return null
    return withTimeout(
      'contactOf',
      async () => {
        // 表不存在时 lookupContact 返回 null（阶段 2 行为，不报错）
        const row = lookupContact(db, ch, ext)
        return row ? { id: row.id, displayName: row.displayName, relationship: row.relationship } : null
      },
      T.contactTimeoutMs,
      null,
      (e) => warn(`dyMemory.contactOf 失败：${e?.message ?? e}`),
    )
  }

  /**
   * listDiary：**只读**列日记（E4 / 契约 §17）。
   *
   * 权限（**单独立**，不继承写白名单）：
   * - 必须带 header，否则 `E_PERMISSION`；
   * - 子智能体一律拒；
   * - 插件身份必须在 `servicePluginReadAllowlist`（默认 `['dsh-autonomy']`）里；
   * - 用户会话身份只认 owner（`isOwnerHeader`）。**判不出 ⇒ 拒**（fail-closed）。
   *
   * 边界：不接受任何路径参数 —— root 固定 `${dataDir}/diary`；只调 `listDiaryEntries`（只读）。
   * 返回形状 = 旧 autonomy 实现的投影（`{ok,count,date,limit,maxChars,entries}` 或错误码）。
   */
  async function listDiary(input = {}, opts = {}) {
    const header = resolveHeader(input, opts)
    if (!header || typeof header !== 'object') {
      throw new ServiceError(ERR.PERMISSION, 'listDiary：必须带 header', { method: 'listDiary' })
    }
    if (isSubagentHeader(header)) {
      throw new ServiceError(ERR.PERMISSION, 'listDiary：子智能体不可调用', { method: 'listDiary' })
    }
    const plugin = String(header.plugin ?? '')
    const byPlugin = isPluginHeader(header)
    const allowed = byPlugin
      ? Boolean(plugin) && readAllowlist.includes(plugin)
      : Boolean(isOwnerHeader?.(header))
    if (!allowed) {
      warn(`dyMemory.listDiary 被拒绝：plugin=${plugin || '(空)'} readAllowlist=[${readAllowlist.join(',')}]`)
      throw new ServiceError(
        ERR.PERMISSION,
        byPlugin ? `listDiary：后台插件 ${plugin || '(未命名)'} 不在读白名单` : 'listDiary：只有主人会话可用',
        { method: 'listDiary', plugin },
      )
    }
    const base = String(dataDir ?? '').trim()
    if (!base) throw new ServiceError(ERR.INVALID_ARG, 'listDiary：缺少 dataDir（服务未配数据目录）', { method: 'listDiary' })
    return listDiaryEntries({ root: join(base, 'diary'), date: input?.date ?? null, limit: input?.limit, maxChars: input?.maxChars })
  }

  /**
   * channelEvents：**只读**列某个渠道她自己的 episode 记忆（契约 §18.9）。
   *
   * 起因：人格层原来自己开只读句柄直读本库的这张表
   * （§15.5 #2 越界；§15.2 禁止清单第 2 条「即使只读也不行」）。本方法是那条读的**唯一**替代，
   * 也是 §18.5 第 2 条残留（watch 半边直读生产库）的收口点。
   *
   * 权限（**单独立一份** `servicePluginChannelReadAllowlist`，不继承写白名单、也不继承 `listDiary` 的读白名单）：
   * - 必须带 header；无 header / 判不出身份 ⇒ `{ok:false,code:'E_PERMISSION'}` + warn（**fail-closed**，绝不返回全库）；
   * - 子智能体一律拒；
   * - 插件身份必须在 `servicePluginChannelReadAllowlist`（默认 `['dsh-persona-core']`）里；
   * - 用户会话身份只认 owner（`isOwnerHeader`）；非 owner（群 / 他人私聊 / 未知 cwd）一律拒；
   * - 用户会话的 scope 解析**抛错** ⇒ `E_SCOPE`（**不许**退化成无谓词全表读）。
   *
   * 数据面三道收窄（**永不 `1=1`**）：
   *   1) `channel` 必须在 `CHANNEL_READ_CHANNELS`（当前只有 `douyin`）里；缺省/未知 ⇒ `E_INVALID_ARG`；
   *   2) `kind='episode' AND status='active'` —— 只给她「看过什么」，不夹带事实/规则/已归档行；
   *   3) scope 守卫 `scope_type='owner' OR (scope_type='contact' AND scope_id LIKE '<channel>:%')` ——
   *      她自己的记忆与抖音房范围；群 scope / 别的联系人 / public 一律不返回。
   *
   * 边界：**不接受任何路径参数**（与 `listDiary` 同规矩）；超时 / 查询异常 / 权限拒绝都**不抛**到调用方，
   * 只回 `{ok:false, code}` + 空集 + 一条 warn —— 人格层因此可以「降级为无抖音影响」而不是炸 tick。
   *
   * @param {object} input `{channel, afterId=0, limit=5}`
   * @returns {{ok:boolean, code:string, items:Array<{id:number,text:string,at:number|null}>, maxId:number}}
   *   `maxId` 是该渠道数据集的最大 id（首轮建基线用；无行 ⇒ 0），`items` 只含 `id > afterId` 的前 `limit` 条。
   */
  function channelEvents(input = {}, opts = {}) {
    const deny = (code, why) => {
      warn(`dyMemory.channelEvents 拒绝/降级：${why}`)
      return { ok: false, code, items: [], maxId: 0 }
    }
    const header = resolveHeader(input, opts)
    if (!header || typeof header !== 'object') return deny(ERR.PERMISSION, '缺少 header')
    if (isSubagentHeader(header)) return deny(ERR.PERMISSION, '子智能体不可调用')
    if (isPluginHeader(header)) {
      const plugin = String(header.plugin ?? '')
      if (!plugin || !channelReadAllowlist.includes(plugin)) {
        return deny(ERR.PERMISSION, `后台插件 ${plugin || '(未命名)'} 不在渠道读白名单 [${channelReadAllowlist.join(',')}]`)
      }
    } else {
      // 用户会话：先解析 scope（这一步抛错就回 E_SCOPE，绝不「忽略 scope 继续读」），再只认 owner。
      let scope = null
      try {
        scope = typeof scopeForHeader === 'function' ? scopeForHeader(header) : null
      } catch (e) {
        return deny('E_SCOPE', `scope 解析失败：${e?.message ?? e}`)
      }
      let owner = false
      try { owner = Boolean(isOwnerHeader?.(header)) } catch (e) { return deny('E_SCOPE', `身份判定失败：${e?.message ?? e}`) }
      if (!owner || scope?.level !== 'owner') {
        return deny(ERR.PERMISSION, `非主人会话（level=${String(scope?.level ?? 'unknown')}，cwd=${String(header?.cwd ?? '') || '(空)'}）`)
      }
    }
    const channel = String(input?.channel ?? '').trim()
    if (!CHANNEL_READ_CHANNELS.includes(channel)) {
      return deny(ERR.INVALID_ARG, `channel=${channel || '(空)'} 不在可读渠道 [${CHANNEL_READ_CHANNELS.join(',')}]`)
    }
    // afterId：**只接受** 缺省（undefined / null）或 ≥0 的有限「数字」；别的类型一律 E_INVALID_ARG。
    // 两层都不能松：
    //   ① 非法值不许静默归 0 —— 那等于「从第一条开始读」，会把存量重放一遍（情绪重复计入）；
    //   ② 不许做「聪明」转换 —— `''` / `'   '` / `[]` / `false` 经 `Number()` 都是 0、`true` 变 1、
    //      数字字符串 `'83'` 变 83。水位线是**类型化的状态**：它变成字符串/布尔说明上游已经写坏了，
    //      这时按某个猜出来的值去读就是替上游掩饰，所以一律 fail-closed 拒绝（口径统一，不挑类型）。
    const rawAfter = input?.afterId
    let afterId = 0
    if (rawAfter !== undefined && rawAfter !== null) {
      if (typeof rawAfter !== 'number' || !Number.isFinite(rawAfter) || rawAfter < 0) {
        const shown = typeof rawAfter === 'string' ? JSON.stringify(rawAfter) : String(rawAfter)
        return deny(ERR.INVALID_ARG, `afterId=${shown} 非法（只接受 ≥0 的有限数字；字符串 / 布尔 / 数组一律拒）`)
      }
      afterId = Math.trunc(rawAfter)
    }
    const limit = clampInt(input?.limit, 5, 1, 50)
    // sources：可选的来源白名单（`memories.meta.source`）。同一渠道下的「观看 / 评论」是同渠道不同来源，
    // 不给白名单就会把它们混在一起算进同一条情绪链（S3 的前置）。给了就必须是**该渠道允许的来源子集**。
    let sources = []
    if (input?.sources !== undefined && input?.sources !== null) {
      if (!Array.isArray(input.sources) || input.sources.length === 0) {
        return deny(ERR.INVALID_ARG, 'sources 必须是非空数组（不给表示不按来源过滤）')
      }
      const allowed = CHANNEL_SOURCES[channel] ?? []
      const bad = input.sources.map((x) => String(x)).filter((x) => !allowed.includes(x))
      if (bad.length) return deny(ERR.INVALID_ARG, `sources=[${bad.join(',')}] 不属于渠道 ${channel} 的允许来源 [${allowed.join(',')}]`)
      sources = input.sources.map((x) => String(x))
    }
    // 四道收窄写死在这里：调用方只能给 channel / afterId / limit / sources，传不了 scope 也传不了路径
    const WHERE = "kind='episode' AND status='active' AND source_channel=? AND (scope_type='owner' OR (scope_type='contact' AND scope_id LIKE ?))"
    const scopePrefix = `${channel}:%`
    const srcWhere = sources.length
      ? ` AND CASE WHEN json_valid(meta) THEN json_extract(meta,'$.source') END IN (${sources.map(() => '?').join(',')})`
      : ''
    const srcParams = sources.length ? sources : []
    return withTimeout(
      'channelEvents',
      async () => {
        try {
          const maxRow = db.prepare(`SELECT max(id) m FROM memories WHERE ${WHERE}${srcWhere}`).get(channel, scopePrefix, ...srcParams)
          const maxId = Number(maxRow?.m ?? 0) || 0
          const rows = db
            .prepare(`SELECT id,text,source_ts FROM memories WHERE ${WHERE}${srcWhere} AND id>? ORDER BY id LIMIT ?`)
            .all(channel, scopePrefix, ...srcParams, afterId, limit)
          return {
            ok: true,
            code: 'OK',
            maxId,
            items: rows.map((r) => ({ id: Number(r.id), text: String(r.text ?? ''), at: r.source_ts == null ? null : Number(r.source_ts) })),
          }
        } catch (e) {
          warn(`dyMemory.channelEvents 查询失败：${e?.message ?? e}`)
          return { ok: false, code: 'E_QUERY', items: [], maxId: 0 }
        }
      },
      T.episodeTimeoutMs,
      { ok: false, code: ERR.TIMEOUT, items: [], maxId: 0 },
      (e) => warn(`dyMemory.channelEvents 失败：${e?.message ?? e}`),
    )
  }

  /**
   * saveDiary：只写日记文件（契约 v1.3 §3）。
   * 权限：主人会话（isOwnerHeader）或 `{origin:'plugin', plugin:<白名单>}`；子智能体一律拒。
   * 不写 memories / raw_meta、不读、不检索、不摘要、不注入；无幂等键。
   */
  async function saveDiary(input = {}, opts = {}) {
    const header = resolveHeader(input, opts)
    if (!header || typeof header !== 'object') {
      throw new ServiceError(ERR.PERMISSION, 'saveDiary：必须带 header', { method: 'saveDiary' })
    }
    if (isSubagentHeader(header)) {
      throw new ServiceError(ERR.PERMISSION, 'saveDiary：子智能体不可调用', { method: 'saveDiary' })
    }
    const plugin = String(header.plugin ?? '')
    const byPlugin = isPluginHeader(header)
    const allowed = byPlugin
      ? Boolean(plugin) && pluginAllowlist.includes(plugin)
      : Boolean(isOwnerHeader?.(header))
    if (!allowed) {
      throw new ServiceError(
        ERR.PERMISSION,
        byPlugin ? `saveDiary：后台插件 ${plugin || '(未命名)'} 无该权限` : 'saveDiary：只有主人会话可用',
        { method: 'saveDiary', plugin },
      )
    }
    const text = String(input?.text ?? '').trim()
    if (!text) throw new ServiceError(ERR.INVALID_ARG, 'saveDiary：text 不能为空', { method: 'saveDiary' })
    if (text.length > MAX_DIARY_CHARS) {
      throw new ServiceError(ERR.INVALID_ARG, `saveDiary：text 超过 ${MAX_DIARY_CHARS} 字`, { method: 'saveDiary', length: text.length })
    }
    if (!String(dataDir ?? '').trim()) {
      throw new ServiceError(ERR.INVALID_ARG, 'saveDiary：缺少 dataDir', { method: 'saveDiary' })
    }
    try {
      const r = saveDiaryFile({ text, at: input?.at, title: input?.title, mood: input?.mood, tags: input?.tags, dataDir })
      info(`dyMemory.saveDiary #${r.id} (${r.bytes}B${byPlugin ? `, plugin ${plugin}` : ''})`)
      return r
    } catch (e) {
      if (e?.name === 'DiaryError' && e.code === 'E_INVALID_ARG') {
        throw new ServiceError(ERR.INVALID_ARG, e.message, { method: 'saveDiary' })
      }
      throw new ServiceError(ERR.BUSY, `saveDiary：写入失败 ${e?.message ?? e}`, { method: 'saveDiary' })
    }
  }

  /**
   * saveEmail：邮件进记忆（2026-11-07）。
   * 权限：主人会话或白名单插件；失败不抛，返回 {ok:false,error}。
   * 写原话档案（邮箱房间）+ 一条 episode（owner scope，source_channel=email），按 messageId 去重。
   */
  async function saveEmail(input = {}, opts = {}) {
    try {
      const header = resolveHeader(input, opts)
      if (!header || typeof header !== 'object') return { ok: false, error: 'E_PERMISSION', message: 'saveEmail：必须带 header' }
      if (isSubagentHeader(header)) return { ok: false, error: 'E_PERMISSION', message: 'saveEmail：子智能体不可调用' }
      const byPlugin = isPluginHeader(header)
      const allowed = byPlugin ? pluginAllowlist.includes(String(header.plugin ?? '')) : Boolean(isOwnerHeader?.(header))
      if (!allowed) return { ok: false, error: 'E_PERMISSION', message: 'saveEmail：无权限' }
      const from = String(input?.from ?? '').trim()
      const to = String(input?.to ?? '').trim()
      const subject = String(input?.subject ?? '').trim()
      const body = String(input?.text ?? '').trim()
      if (!from || !body) return { ok: false, error: 'E_INVALID_ARG', message: 'saveEmail：from/text 不能为空' }
      const at = Number(input?.at) || now()
      const messageId = String(input?.messageId ?? '').trim() || `email:${from}:${at}`
      const exist = db.prepare('SELECT id FROM memories WHERE source_msg_id=? ORDER BY id DESC LIMIT 1').get(messageId)
      if (exist) return { ok: true, id: Number(exist.id), archived: false, duplicate: true }

      let archived = false
      let archiveError = ''
      if (typeof archiveEmail === 'function') {
        try {
          const a = await archiveEmail({ from, to, subject, text: body, at, messageId })
          archived = Boolean(a?.ok && a?.archived)
          if (!a?.ok) archiveError = String(a?.error ?? 'archive-failed').slice(0, 120)
        } catch (e) { archiveError = String(e?.message ?? e).slice(0, 120) }
      }
      const text = `[邮件] 主题：${subject || '(无主题)'} 正文：${body}`.slice(0, 800)
      const id = await insertMemory(db, {
        kind: 'episode',
        text,
        detail: subject,
        clarity: 'clear',
        importance: 0.5,
        speakerId: 'contact:owner',
        conversationScope: '',
        ownerScope: 'owner',
        privacy: 'owner',
        visibility: 'owner',
        sourceMsgId: messageId,
        sourceTs: at,
        extractorVersion: 'email-v1',
        sourceChannel: 'email',
        sourceRef: messageId,
        confidence: 0.8,
        layer: 'auto',
        scopeType: 'owner',
        scopeId: '',
        meta: { source: 'email', from, to, subject, messageId },
      })
      if (memHas('source_channel')) {
        try { db.prepare('UPDATE memories SET source_channel=?, source_ref=? WHERE id=?').run('email', messageId, id) } catch {}
      }
      info(`dyMemory.saveEmail #${id} from=${from.slice(0, 40)} archived=${archived}`)
      return { ok: true, id: Number(id), archived, ...(archiveError ? { archiveError } : {}) }
    } catch (e) {
      warn(`dyMemory.saveEmail 失败：${e?.message ?? e}`)
      return { ok: false, error: 'E_WRITE', message: String(e?.message ?? e).slice(0, 160) }
    }
  }

  /** 绑定/查询主体只给 owner 或白名单插件，避免外部会话探测联系人映射 */
  function ownerOrPlugin(header, method) {
    const byPlugin = isPluginHeader(header)
    const allowed = byPlugin
      ? pluginAllowlist.includes(String(header.plugin ?? ''))
      : Boolean(isOwnerHeader?.(header))
    if (!allowed) throw new ServiceError(ERR.PERMISSION, `${method}：只有主人或白名单插件可用`, { method })
    return byPlugin
  }

  /** bindContact：渠道地址 → personId（owner/白名单插件） */
  async function bindContact(input = {}, opts = {}) {
    const header = guard('bindContact', resolveHeader(input, opts), { allowPluginWrite: true, pluginAllowlist })
    ownerOrPlugin(header, 'bindContact')
    const r = bindPerson(db, { channel: input?.channel, contactId: input?.contactId, personId: input?.personId, name: input?.name })
    info(`dyMemory.bindContact ${String(input?.channel ?? '')}:${String(input?.contactId ?? '')} → ${r.personId}${r.created ? '' : '（已存在）'}`)
    return { ok: true, ...r }
  }

  /** resolveContact：渠道地址 → personId；无绑定返回 null */
  async function resolveContact(input = {}, opts = {}) {
    const header = guard('resolveContact', resolveHeader(input, opts))
    ownerOrPlugin(header, 'resolveContact')
    return resolvePerson(db, { channel: input?.channel, contactId: input?.contactId })
  }

  /** publishPublic：家/主人可公开的近况（scope=public，群聊可读）；去重 + ttl */
  async function publishPublic(input = {}, opts = {}) {
    const header = resolveHeader(input, opts)
    if (!header.id) throw new ServiceError(ERR.PERMISSION, 'publishPublic：必须带 header', { method: 'publishPublic' })
    if (!isOwnerHeader(header)) throw new ServiceError(ERR.PERMISSION, 'publishPublic：只有家/主人可以发近况', { method: 'publishPublic' })
    const body = String(input?.text ?? '').replace(/\s+/g, ' ').trim()
    if (!body) return { ok: false, reason: 'empty' }
    const text = `[汐的近况] ${body.slice(0, 295)}`
    const ttlDays = Number(input?.ttlDays) > 0 ? Number(input.ttlDays) : 7
    const h = createHash('sha1').update(text).digest('hex').slice(0, 16)
    const msgId = `public:${h}`
    const dup = db.prepare('SELECT id FROM memories WHERE source_msg_id=?').get(msgId)
    if (dup) return { ok: true, id: dup.id, duplicate: true, ttlDays }
    try {
      const id = await insertMemory(db, { kind: 'episode', text, layer: 'auto', scopeType: 'public', scopeId: '', sourceChannel: 'self-brief', sourceMsgId: msgId, extractorVersion: 'public', sourceTs: Date.now(), importance: 0.3, confidence: 1 })
      try { db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES(?,?)").run(`public_ttl_${id}`, String(ttlDays)) } catch {}
      return { ok: true, id, ttlDays }
    } catch (e) { return { ok: false, error: String(e?.message ?? e) } }
  }

  /** publicBrief：最近 N 条 public 近况（只含 public scope；过期不返回） */
  function publicBrief(input = {}) {
    const n = Math.max(1, Math.min(Number(input?.limit) || 3, 20))
    const rows = db.prepare("SELECT id,text,created_at_epoch,source_channel FROM memories WHERE scope_type='public' ORDER BY id DESC LIMIT 50").all()
    const out = []
    for (const r of rows) {
      let ttl = 7
      try { ttl = Number(db.prepare('SELECT v FROM meta WHERE k=?').get(`public_ttl_${r.id}`)?.v ?? 7) } catch {}
      const rawAt = r.created_at_epoch
      let at = 0
      if (typeof rawAt === 'number' || /^\d+(\.\d+)?$/.test(String(rawAt ?? ''))) {
        const n = Number(rawAt)
        at = n > 1e12 ? n : n * 1000
      } else if (rawAt) at = Date.parse(String(rawAt)) || 0
      if (at > 0 && Date.now() - at > ttl * 86400 * 1000) continue
      out.push({ id: r.id, text: r.text, at, source: r.source_channel })
      if (out.length >= n) break
    }
    return out
  }

  /** saveGroupTranscript：群聊全文 → 原话归档（不写 memories，不自动注入；失败不抛） */
  async function saveGroupTranscript(input = {}, opts = {}) {
    const header = resolveHeader(input, opts)
    if (!header.id) return { ok: false, reason: 'no-header' }
    const gid = String(input?.groupId ?? '').trim()
    const msgs = (Array.isArray(input?.messages) ? input.messages : []).filter((m) => m && String(m.text ?? '').trim()).slice(0, 20)
    if (!gid || !msgs.length) return { ok: false, reason: 'empty' }
    if (!rawArchive || typeof rawArchive.onEvent !== 'function') return { ok: false, reason: 'no-archive' }
    let archived = 0
    for (const m of msgs) {
      const at = Number(m.at) || Date.now()
      const speaker = String(m.speaker ?? '群友').slice(0, 40)
      const text = String(m.text).replace(/\s+/g, ' ').trim().slice(0, 500)
      const dup = db.prepare('SELECT 1 FROM raw_meta WHERE cwd=? AND at=? AND raw_text LIKE ?').get(GROUP_CWD, at, `%${text.slice(0, 60)}%`)
      if (dup) continue
      try {
        const roleText = /汐|自己/.test(speaker) ? 'self' : 'user'
        rawArchive.onEvent({ header: { id: `group-${gid}-${at}`, cwd: GROUP_CWD } }, {
          type: 'user/message', seq: 0, time: at,
          // groupId 必须随事件带上：personOfUser 靠它归成 person:contact:qq:group:<gid>；
          // 群根 cwd 本身推不出群号，不带就会掉到「渠道/qq → owner」兜底把群友记成主人。
          data: { message: { source: { kind: 'user', speakerName: speaker, role: roleText, groupId: gid } }, content: [{ type: 'text', text: `${speaker}：${text}` }] },
        })
        archived += 1
      } catch {}
    }
    return { ok: true, archived }
  }

  /**
   * mirrorCrossRoomSend（契约 §16，D-X1=Y，主人 2026-11-29 20:45）：**跨房发送镜像**。
   *
   * 场景：她在 A 房间（家 / 另一个私聊 / 群）用 `dy_say` 给 B 房间的人发了消息。
   * 这句只留在 A 的原话档案里，B 房间看不到也查不到 ⇒ 本方法往 **B 房间**补一条她自己的行。
   *
   * 归属（§15）：**桥不写记忆库**，只投递 + 调本方法；raw 档案的唯一写入方仍是记忆层。
   *
   * 权限：主人会话（`isOwnerHeader`）**或** `{origin:'plugin', plugin:<servicePluginWriteAllowlist>}`，
   * 白名单里显式列了 `dsh-channel-bridge`（默认值见 `lib/config.js` 的注释，写清了理由）；
   * **子智能体一律拒**；缺 header 一律拒。
   *
   * 口径：
   * - **fail-closed**：`fromCwd` / `toCwd` 任一为空或认不出房间 ⇒ 不写（返回 `E_XROOM_ROOM`，不猜）；
   * - **同房间不镜像**（她自己在那儿的记录本来就有，再补一条是重复噪音）⇒ `skipped:true`；
   * - **幂等**：同 `(messageId, toCwd)` 只写一行（判据在 `RawArchive.mirrorSelfLine`）；
   * - **只写目标房间**：不做"也写一份到所有房间"；
   * - 正文前缀 `【异地发出·来自<来源房间名>】`，`extra.crossRoom=true`（一次 SQL 可审计/可回滚）。
   *
   * @param {{messageId:string, fromCwd:string, toCwd:string, text:string, at?:number}} input
   * @returns {{ok:boolean, written:boolean, duplicate?:boolean, skipped?:boolean, id?:number, code?:string, reason?:string}}
   */
  async function mirrorCrossRoomSend(input = {}, opts = {}) {
    const header = resolveHeader(input, opts)
    if (!header || typeof header !== 'object') {
      throw new ServiceError(ERR.PERMISSION, 'mirrorCrossRoomSend：服务调用必须带 header', { method: 'mirrorCrossRoomSend' })
    }
    if (isSubagentHeader(header)) {
      throw new ServiceError(ERR.PERMISSION, 'mirrorCrossRoomSend：子智能体不可调用', { method: 'mirrorCrossRoomSend' })
    }
    const plugin = String(header.plugin ?? '')
    const byPlugin = isPluginHeader(header)
    // 精确匹配白名单（不 trim、不做前缀）：拼写变体不许放过
    const allowed = byPlugin ? Boolean(plugin) && pluginAllowlist.includes(plugin) : Boolean(isOwnerHeader?.(header))
    if (!allowed) {
      throw new ServiceError(
        ERR.PERMISSION,
        byPlugin ? `mirrorCrossRoomSend：后台插件 ${plugin || '(未命名)'} 无该权限` : 'mirrorCrossRoomSend：只有主人会话可用',
        { method: 'mirrorCrossRoomSend', plugin },
      )
    }

    const messageId = String(input?.messageId ?? '').trim()
    const text = String(input?.text ?? '').trim()
    const fromCwd = String(input?.fromCwd ?? '').trim()
    const chars = [...text].length
    if (!messageId) throw new ServiceError(ERR.INVALID_ARG, 'mirrorCrossRoomSend：缺 messageId（幂等键，不许省）', { method: 'mirrorCrossRoomSend' })
    if (!text) throw new ServiceError(ERR.INVALID_ARG, 'mirrorCrossRoomSend：text 不能为空', { method: 'mirrorCrossRoomSend' })
    if (chars > XROOM_MAX_CHARS) {
      throw new ServiceError(ERR.INVALID_ARG, `mirrorCrossRoomSend：text 超过 ${XROOM_MAX_CHARS} 字`, { method: 'mirrorCrossRoomSend', length: chars })
    }

    // owner 级房间：家的真实目录可能不叫默认名（配置化），所以判据与 RawArchive 的 ownerDirs 同一份来源
    const ownerRooms = [cfg.ownerPrivateDir, ...(Array.isArray(cfg.trustedDirs) ? cfg.trustedDirs : [])]
      .map((d) => String(d ?? '').trim().replace(/[/\\]+$/, ''))
      .filter(Boolean)
    // 目标房间**由桥传进来**（lead 三审 C1 裁定）：记忆层不猜"主人房在哪"。
    // `toOwner:true` 只是"这是发给主人的"这个标记，必须同时带 `toCwd`，本方法只做**校验**：
    // ① 非空 ② 是 owner 级房间（家 / ownerPrivateDir / trustedDirs）⇒ 通过才写。
    const wantsOwnerRoom = input?.toOwner === true
    const toCwd = String(input?.toCwd ?? '').trim().replace(/[/\\]+$/, '')
    // 候选列表进 warn 用（C3：解析/校验失败必须留痕，不许静默）
    const candidates = [...new Set([...ownerRooms, OWNER_HOME_ROOT])].filter(Boolean)
    if (wantsOwnerRoom) {
      if (!toCwd) {
        warn(`dyMemory.mirrorCrossRoomSend 未写（owner-room-missing）：messageId=${messageId} toCwd 为空，候选=${JSON.stringify(candidates)}`)
        return { ok: false, written: false, code: 'E_XROOM_ROOM', reason: 'owner-room-missing' }
      }
      if (!isOwnerRoom(toCwd, { ownerRooms })) {
        warn(`dyMemory.mirrorCrossRoomSend 未写（owner-room-invalid）：messageId=${messageId} to=${toCwd} 不是 owner 级房间，候选=${JSON.stringify(candidates)}`)
        return { ok: false, written: false, code: 'E_XROOM_ROOM', reason: 'owner-room-invalid' }
      }
    }

    const gate = shouldMirror({ fromCwd, toCwd, ownerRooms })
    if (!gate.ok) {
      if (gate.reason === 'same-room') {
        // 不写也不算失败：她就站在目标房间里说话，房间自己的档案已经有这条
        return { ok: true, written: false, skipped: true, reason: gate.reason }
      }
      // fail-closed：房间判不出 ⇒ 一行都不写（桥不重试；这是数据条件，不是异常）——
      // 但要**留痕**（C3）：带 messageId 与候选列表，否则"解析失败"和"不跨房"在日志上分不出来。
      warn(`dyMemory.mirrorCrossRoomSend 未写（${gate.reason}）：messageId=${messageId} from=${fromCwd || '(空)'} to=${toCwd || '(空)'} 候选=${JSON.stringify(candidates)}`)
      return { ok: false, written: false, code: 'E_XROOM_ROOM', reason: gate.reason }
    }

    const line = mirrorLineText({ fromCwd, text, ownerRooms })
    if (!line) return { ok: false, written: false, code: 'E_XROOM_ROOM', reason: 'empty-line' }
    if (!rawArchive || typeof rawArchive.mirrorSelfLine !== 'function') {
      warn('dyMemory.mirrorCrossRoomSend：原话档案不可用')
      return { ok: false, written: false, code: 'E_NO_ARCHIVE' }
    }

    const at = Number(input?.at) || Number(now?.()) || Date.now()
    const r = rawArchive.mirrorSelfLine({ toCwd, text: line, at, messageId, fromCwd })
    if (r?.written) info(`dyMemory.mirrorCrossRoomSend #${r.id} ${fromCwd} → ${toCwd}（${byPlugin ? `plugin ${plugin}` : 'owner'}）`)
    else if (r?.duplicate) info(`dyMemory.mirrorCrossRoomSend 幂等跳过 #${r.id}（${messageId}）`)
    else warn(`dyMemory.mirrorCrossRoomSend 未写：${r?.reason ?? r?.error ?? 'unknown'}`)
    return {
      ok: Boolean(r?.ok),
      written: Boolean(r?.written),
      duplicate: Boolean(r?.duplicate),
      ...(r?.id ? { id: Number(r.id) } : {}),
      ...(r?.reason ? { reason: String(r.reason) } : {}),
      ...(r?.error ? { error: String(r.error) } : {}),
    }
  }

  /** saveGroupDigest：群聊摘要 → 家（写 memories + 原话归档；失败不抛） */
  async function saveGroupDigest(input = {}, opts = {}) {
    const header = resolveHeader(input, opts)
    if (!header.id) throw new ServiceError(ERR.PERMISSION, 'saveGroupDigest：必须带 header', { method: 'saveGroupDigest' })
    const d = buildGroupDigest({ groupName: input?.groupName, groupId: input?.groupId, messages: input?.messages })
    if (!d.ok) return { ok: false, reason: 'empty' }
    const at = Number(input?.at) || Date.now()
    const msgId = String(input?.messageId ?? '') || digestMsgId(input?.groupId, at)
    let archived = false
    try {
      // 原话归档：直接追加到 raw_meta（cwd=群房间），失败不影响 memory 写入
      if (rawArchive && typeof rawArchive.onEvent === 'function') {
        const before = db.prepare('SELECT count(*) c FROM raw_meta').get().c
        rawArchive.onEvent({ header: { id: `group-digest-${at}`, cwd: GROUP_CWD } }, {
          type: 'user/message', seq: 0, time: at,
          data: { message: { source: { kind: 'user' } }, content: [{ type: 'text', text: d.text }] },
        })
        archived = db.prepare('SELECT count(*) c FROM raw_meta').get().c > before
      }
    } catch {}
    try {
      const dup = db.prepare('SELECT id FROM memories WHERE source_msg_id=?').get(msgId)
      if (dup) return { ok: true, id: dup.id, archived, duplicate: true }
      const id = await insertMemory(db, { kind: 'episode', text: d.text, layer: 'auto', scopeType: 'public', scopeId: '', sourceChannel: 'qq-group', sourceMsgId: msgId, extractorVersion: 'group-digest', sourceTs: at, importance: 0.4, confidence: 1 })
      return { ok: true, id, archived }
    } catch (e) { warn(`saveGroupDigest 写记忆失败：${e?.message ?? e}`); return { ok: false, error: String(e?.message ?? e), archived } }
  }

  /**
   * saveGroupTurn：群聊一轮（群友说的 + 汐回的）→ 一条 group scope 的 episode。
   *
   * 2026-11-09 新增。调用方是渠道桥：**不要求 header、不走 guard**（桥没有 agent header），
   * 但也不改 lib/index.js 的写入门禁——群写入只从这条服务入口进。
   * 去重键 `group-turn:<群号>:<at>`；限额按 1h/1d 窗口 SQL 实时计数（不建表）。
   * 任何异常都返回 {ok:false,...}，不抛：桥的聊天轮次不能被记忆写入打断。
   */
  async function saveGroupTurn(input = {}) {
    try {
      const gid = String(input?.groupId ?? '').trim()
      if (!isGroupId(gid)) return { ok: false, reason: 'bad-group' }

      const gm = groupMemoryConfig(cfg)
      const turn = buildGroupTurn({
        groupId: gid,
        groupName: input?.groupName,
        incoming: input?.incoming,
        reply: input?.reply,
        at: input?.at,
        maxChars: gm.maxChars,
      })
      if (!turn.ok) return { ok: false, reason: turn.reason }

      const scopeId = `qq:${gid}`
      const dup = db.prepare('SELECT id, text FROM memories WHERE source_msg_id=?').get(turn.sourceMsgId)
      if (dup) return { ok: true, id: Number(dup.id), duplicate: true, chars: String(dup.text ?? '').length }

      // 限额：只数同群、最近窗口内的行（status 不过滤，过期行仍在窗口外时无影响）
      const nowMs = Number(now?.()) || Date.now()
      const countSince = (since) => Number(
        db.prepare("SELECT count(*) c FROM memories WHERE scope_type='group' AND scope_id=? AND created_at_epoch>?").get(scopeId, since)?.c ?? 0,
      )
      if (countSince(nowMs - 60 * 60 * 1000) >= gm.maxPerHour) return { ok: false, reason: 'rate-limited' }
      if (countSince(nowMs - 24 * 60 * 60 * 1000) >= gm.maxPerDay) return { ok: false, reason: 'rate-limited' }

      const id = await insertMemory(db, {
        kind: 'episode',
        text: turn.text,
        layer: 'auto',
        scopeType: 'group',
        scopeId,
        sourceChannel: 'qq-group',
        sourceMsgId: turn.sourceMsgId,
        extractorVersion: 'group-turn-v1',
        sourceTs: turn.at,
        importance: 0.35,
        confidence: 0.6,
      })
      // TTL：每条群记忆单独记 group_ttl_<id>；清理见 lib/group/ttl.js
      try { db.prepare('INSERT OR REPLACE INTO meta(k,v) VALUES(?,?)').run(`group_ttl_${id}`, String(gm.ttlDays)) } catch {}
      info(`dyMemory.saveGroupTurn group=${gid} #${id} chars=${turn.chars}`)
      return { ok: true, id: Number(id), chars: turn.chars }
    } catch (e) {
      warn(`dyMemory.saveGroupTurn 失败：${e?.message ?? e}`)
      return { ok: false, error: String(e?.message ?? e) }
    }
  }

  /** resolveConflict：HUD 红点解冲突（owner/home；幂等；写审计） */
  function resolveConflict(input = {}, opts = {}) {
    if (!opts?.header && !opts?.session?.header && !input?.header) throw new ServiceError(ERR.PERMISSION, 'resolveConflict：必须带 header', { method: 'resolveConflict' })
    const header = resolveHeader(opts?.header ?? opts?.session?.header ?? input?.header, opts?.session)
    if (!header?.id) throw new ServiceError(ERR.PERMISSION, 'resolveConflict：必须带 header', { method: 'resolveConflict' })
    if (!isOwnerHeader(header)) throw new ServiceError(ERR.PERMISSION, 'resolveConflict：只有主人/家可用', { method: 'resolveConflict' })
    return resolveConflictRow(db, { id: input?.id, action: input?.action, side: input?.side, deleteMemory: input?.deleteMemory ?? null, vectors: getVectors?.(), actor: 'owner' })
  }

  /** handoffBrief：交接简报（只读、纯确定、不写表） */
  function handoffBrief(input = {}, opts = {}) {
    const header = resolveHeader(input, opts)
    let isOwner = false
    try { isOwner = Boolean(header && isOwnerHeader(header)) } catch {}
    return buildHandoffBrief(db, {
      cwd: String(input?.cwd ?? header?.cwd ?? ''),
      recent: input?.recent ?? [],
      kind: input?.kind ?? '',
      contactId: input?.contactId ?? '',
      maxChars: Number(input?.maxChars) || 1200,
      isOwner,
    })
  }

  /** carryover：只读，返回这个房间的「上次聊到」块（供别的插件/GUI 用） */
  async function carryover(input = {}, opts = {}) {
    const header = guard('carryover', resolveHeader(input, opts))
    let scope = null
    try { scope = typeof scopeForHeader === 'function' ? scopeForHeader(header) : null } catch { scope = null }
    if (scope && scope.level !== 'owner') return ''
    const cwd = String(input?.cwd ?? '').trim()
    if (!cwd) return ''
    return withTimeout('carryover', async () => carryoverFor(db, cwd, { limit: input?.limit }), T.episodeTimeoutMs, '', (e) => warn(`dyMemory.carryover 失败：${e?.message ?? e}`))
  }

  /** 短期记忆（2026-11-12 P0）：最近 N 天还要用的约定/待办/状态；owner 可见全部，其他 scope 只看自己 */
  function shorttermRecent(days = 3, limit = 5, headerArg = null) {
    const header = guard('shorttermRecent', resolveHeader(headerArg))
    let scope = null
    try { scope = typeof scopeForHeader === 'function' ? scopeForHeader(header) : null } catch { scope = null }
    const d = clampInt(days, 3, 1, 30)
    const n = clampInt(limit, 5, 1, 20)
    const since = Date.now() - d * 86400000
    let where = 'expires_at > ? AND at >= ?'
    const args = [Date.now(), since]
    if (scope && scope.level !== 'owner') {
      where += ' AND scope_type=? AND scope_id=?'
      args.push(String(scope.write?.scopeType ?? scope.scopeType ?? 'owner'), String(scope.write?.scopeId ?? scope.scopeId ?? ''))
    }
    try {
      return db.prepare(`SELECT id,kind,content,context,importance,at,expires_at FROM shortterm WHERE ${where} ORDER BY importance DESC, at DESC LIMIT ?`).all(...args, n)
        .map((r) => ({ id: Number(r.id), kind: String(r.kind), content: String(r.content), context: String(r.context ?? ''), importance: Number(r.importance), at: Number(r.at), expiresAt: Number(r.expires_at) }))
    } catch (e) { warn(`dyMemory.shorttermRecent 失败：${e?.message ?? e}`); return [] }
  }

  /** 写短期记忆（owner/home 或插件写身份；daily 直接写库不走这里） */
  async function shorttermAdd(input = {}, opts = {}) {
    const header = guard('shorttermAdd', resolveHeader(input, opts), { allowPluginWrite: true })
    let scope = null
    try { scope = typeof scopeForHeader === 'function' ? scopeForHeader(header) : null } catch { scope = null }
    if (scope && scope.level !== 'owner' && !isPluginHeader?.(header)) throw new ServiceError(ERR.PERMISSION, 'shorttermAdd：只有主人/家可用', { method: 'shorttermAdd' })
    const items = Array.isArray(input?.items) ? input.items : []
    const ttlMs = clampInt(input?.ttlHours, 72, 1, 24 * 30) * 3600000
    const now = Date.now()
    let inserted = 0
    try {
      db.prepare('DELETE FROM shortterm WHERE expires_at <= ?').run(now)
      const ins = db.prepare(`INSERT INTO shortterm(self_id,scope_type,scope_id,kind,content,context,importance,at,expires_at,created_at,source_msg_id)
        VALUES('',?,?,?,?,?,?,?,?,?,?)`)
      for (const x of items.slice(0, 12)) {
        const content = String(x?.content ?? '').trim()
        if (!content) continue
        ins.run(String(scope?.write?.scopeType ?? 'owner'), String(scope?.write?.scopeId ?? ''), String(x?.kind ?? 'event'), anchorRelativeTime(content, now).slice(0, 200), anchorRelativeTime(String(x?.context ?? ''), now).slice(0, 100), Number(x?.importance) || 0.5, now, now + ttlMs, now, String(x?.sourceMsgId ?? ''))
        inserted++
      }
      return { ok: true, inserted }
    } catch (e) { warn(`dyMemory.shorttermAdd 失败：${e?.message ?? e}`); return { ok: false, error: String(e?.message ?? e) } }
  }

  /**
   * listByPerson：**按人取记忆（只读）**。
   *
   * 用途：给「关系轴 / 后续功能」这类**内部消费方**按稳定身份读一批记忆；不是面向模型的工具，
   * 也**不许**接进摘要 / 画像 / 注入（契约 §14.4/§14.9 的可见性禁令仍然有效）。
   *
   * 口径：
   * - `person_id` **精确相等**（不做前缀/模糊匹配；NULL 行永远不命中 —— 那是"没有身份"的老行）
   * - 只要 `status='active'`
   * - `sinceDays` 给了就按 `created_at_epoch >= now - sinceDays*86400e3` 收窄
   * - **必须给 `scope`**（fail-closed，2026-11-29 RT-60 P2）：走同一条 `scopeWhere()` 闸门；
   *   缺省 / 非对象 / `level` 为空 / `level==='unknown'` ⇒ **返回空 + 一条 warn**，
   *   **绝不「默认全库」** —— 它是「按人跨房取原文」的口子，没 scope 就等于绕过 §12/§14 的可见性。
   * - 非法/空 personId ⇒ 空数组，不抛错；limit 夹在 1..500（默认 50）
   *
   * @param {{personId?:string, scope?:object, limit?:number, sinceDays?:number}} [opts]
   * @returns {Array<{id:number, subject:string, text:string, created_at:number, kind:string}>}
   */
  function listByPerson({ personId = '', scope = null, limit = 50, sinceDays = 0 } = {}) {
    // ① scope 闸门（fail-closed）：没有可判定的会话范围就不给数据
    const sc = scope && typeof scope === 'object' ? scope : null
    if (!sc || !sc.level || sc.level === 'unknown') {
      warn(`dyMemory.listByPerson 缺少可用 scope（level=${sc && sc.level ? String(sc.level) : '空'}），已拒绝（fail-closed）`)
      return []
    }
    const pid = String(personId ?? '').trim()
    if (!pid) return []
    // 非法身份（含控制字符 / 超长）一律空返回：宁可没有，也不拿脏值去糊匹配
    if (pid.length > 128 || /[\u0000-\u001f\u007f-\u009f]/.test(pid)) return []
    const cap = Math.max(1, Math.min(Number(limit) || 50, 500))
    const days = Number(sinceDays)
    const since = Number.isFinite(days) && days > 0 ? now() - days * 86400000 : 0
    const hasSubject = memHas('subject')
    const hasKind = memHas('kind')
    // ② 可见范围闸门：与 recall 同一条 scopeWhere（owner 之外只放行自己那档 scope_type/scope_id）
    const sw = scopeWhere(sc)
    try {
      const sql = `SELECT id, text, created_at_epoch${hasSubject ? ', subject' : ''}${hasKind ? ', kind' : ''}
        FROM memories
        WHERE person_id=? AND status='active' AND ${sw.sql}${since ? ' AND created_at_epoch>=?' : ''}
        ORDER BY created_at_epoch DESC, id DESC LIMIT ?`
      const args = since ? [pid, ...sw.params, since, cap] : [pid, ...sw.params, cap]
      return db.prepare(sql).all(...args).map((r) => ({
        id: Number(r.id),
        subject: hasSubject ? String(r.subject ?? '') : '',
        kind: hasKind ? String(r.kind ?? '') : '',
        text: String(r.text ?? ''),
        created_at: Number(r.created_at_epoch ?? 0),
      }))
    } catch (e) {
      warn(`dyMemory.listByPerson 失败：${e?.message ?? e}`)
      return []
    }
  }


  /** lastUserMessageAt：不敏感、不要求 header（契约 §3） */
  function lastUserMessageAtFn() {
    try {
      const v = Number(lastUserMessageAt?.() ?? 0)
      return Number.isFinite(v) && v > 0 ? v : null
    } catch (e) {
      warn(`dyMemory.lastUserMessageAt 失败：${e?.message ?? e}`)
      return null
    }
  }

  const api = {
    recall,
    episodeRecent,
    addEpisode,
    saveDiary,
    listDiary,
    channelEvents,
    saveEmail,
    bindContact,
    resolveContact,
    contactOf,
    carryover,
    handoffBrief,
    resolveConflict,
    saveGroupDigest,
    saveGroupTurn,
    saveGroupTranscript,
    mirrorCrossRoomSend,
    publishPublic,
    publicBrief,
    shorttermRecent,
    shorttermAdd,
    listByPerson,
    lastUserMessageAt: lastUserMessageAtFn,
  }
  return Object.freeze(api)
}

/** 预留：给 pending 记录生成 trace id（阶段 2 未使用） */
export function newServiceTraceId() {
  return randomUUID()
}
