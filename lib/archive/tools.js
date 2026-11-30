/** P5.4a：档案分层读取 + 本地抽取（子智能体接通前的安全回退） */
import { bigrams } from '../store/fts.js'

import { roleDisplay, roleSqlValues, normalizeRole, ROLE, selfShortLabel, selfFirstPersonLabel } from '../roles.js'
import { dayOf, clockOf } from '../adapter/timefmt.js'
import { cleanChannelEnvelope } from '../ingest/archive.js'
import { isSilentUtterance } from '../ingest/utterance.js'
import { decodeVector } from '../store/vector-codec.js'
import { groupIdFromCwd, channelRoomRoots, cwdRootsWhere, andWhere } from '../scope.js'
import { isGroupCwd } from '../owner.js'
import { groupIdOfPerson, personSourceLabel, OWNER_PERSON_ID } from '../owner-person.js'

// 2026-11-06：对话只含 user+self（含旧显示名别名），排除 self-thought（思考走 reasoning）
const DIALOG_ROLES = roleSqlValues().filter((r) => ['user', 'self', '主人', '你', '汐', '她'].includes(String(r)))
const TOOL_ROLES = ['具', '果', '错', '图', '文', '步']

const HOME_ROOT = '/sdcard/DSHA/生活/数据/home'
const QQ_ROOT = '/sdcard/DSHA/渠道/qq'

/**
 * 列探测（缓存）：老库 / 手工建的测试表可能没有 `person_id` / `speaker` / `thread_id`。
 * 有就取，没有就补一个空串，别让 `SELECT` 直接炸。
 */
const COL_CACHE = new WeakMap()
function tableCols(db, table = 'raw_meta') {
  let byTable = COL_CACHE.get(db)
  if (!byTable) { byTable = new Map(); COL_CACHE.set(db, byTable) }
  if (!byTable.has(table)) {
    let set = new Set()
    try { set = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => String(c.name))) } catch {}
    byTable.set(table, set)
  }
  return byTable.get(table)
}
const colOr = (db, name, fallback = "''") => (tableCols(db).has(name) ? name : `${fallback} AS ${name}`)

/** 群友名兜底：生产里 `speaker` 列存的是 'user'（不是名字），偶尔能从正文信封 `主人：<名字>：` 里取到 */
function memberNameOf(row) {
  const sp = String(row?.speaker ?? '').trim()
  if (sp && sp !== 'user' && sp !== 'self') return sp.slice(0, 12)
  const body = stripPrefix(row?.raw_text).replace(/^主人：/, '')
  const m = body.match(/^([^：:\[\]【\n]{1,16})[：:]/)
  if (!m) return ''
  const nm = m[1].trim()
  return nm && nm !== '主人' ? nm.slice(0, 12) : ''
}

/**
 * 房间来源前缀（契约 §12.2-3）：`[家]` / `[群·<群号>]` / `[私聊·<号>]` / `[qq根房]` / `[渠道·<渠道>·<id>]`。
 * 群号优先取 `person_id`（`person:contact:qq:group:<群号>`）—— 生产里群行 cwd 有时是群根
 * `/渠道/qq-群`（不带群号），只按 cwd 判会丢掉群号。
 */
export function roomSourceLabel(row = {}) {
  const cwd = String(row.cwd ?? '').replace(/\\/g, '/').replace(/\/+$/, '')
  const pid = String(row.person_id ?? '')
  // 只有真的是群 cwd 才用 groupIdFromCwd（它对任意「纯数字末段」都会返回 qq:<号>，
  // 直接用在 `/渠道/douyin/123` 上会把抖音房误判成群）
  const gid = groupIdOfPerson(pid) || (isGroupCwd(cwd) ? groupIdFromCwd(cwd) : '')
  // 群号统一成**纯数字**：`groupIdOfPerson` 给纯号，`groupIdFromCwd` 给 `qq:<号>`，
  // 不归一就会出现 `[群·qq:10000000101]` 与 `[群·10000000101]` 两种写法（同一个群两个来源）。
  // 生产里 person_id 为空的群行是主流形态，所以这条不许回退。
  if (gid) return `[群·${String(gid).replace(/^qq:/, '')}]`
  if (cwd === HOME_ROOT || cwd.startsWith(`${HOME_ROOT}/`)) return '[家]'
  if (cwd === QQ_ROOT) return '[qq根房]'
  const pri = cwd.match(/渠道\/qq-私聊\/([^/]+)/) || cwd.match(/私聊_([0-9]{5,})/)
  if (pri) return `[私聊·${pri[1]}]`
  const ch = cwd.match(/渠道\/([^/]+)\/([^/]+)/)
  if (ch) return `[渠道·${ch[1]}·${ch[2].slice(0, 24)}]`
  const ch2 = cwd.match(/渠道\/([^/]+)$/)
  if (ch2) return `[渠道·${ch2[1]}]`
  if (pid) return `[${personSourceLabel(pid)}]`
  return '[未知来源]'
}

/** 信封里的主人标记（bridge `lib/prompt.js` 给群里主人的消息打的 `【主人】<昵称>：…`） */
const OWNER_MARK = '【主人】'
/** ⏎ 是归档侧的多行占位（`lib/ingest/archive.js`），块行要按行看，不能整块判主人 */
function splitBlockLines(body) {
  return String(body ?? '').split(/⏎|\r?\n/).map((x) => x.trim()).filter(Boolean)
}

/**
 * 群行信封里是否带**平台打的主人标记**（B-4）。
 *
 * 只认单行消息开头的 `【主人】…：`：这是 bridge 依据 `parsed.isOwner`（QQ 服务端给的发送者身份）
 * 打的标记，不是群友自己能写出来的。
 * `[群聊上下文·最近 N 条]` 这类**多行块**里每行一个说话人，整块判主人会误判 → 一律保守（不算主人）。
 */
export function ownerEnvelopeMarked(rawText) {
  // 除了 `HH:MM:SS [seq] 角色：` 之外，老行可能只留 `主人：` 角色信封 —— 一并剥掉
  const body = stripPrefix(rawText).replace(/^(?:主人|汐|你|她|user|self)：/, '')
  if (!body) return false
  const lines = splitBlockLines(body)
  if (lines.length !== 1) return false          // 多行块：整块不判主人
  return lines[0].startsWith(OWNER_MARK)
}

/**
 * 说话人标签（契约 §12.2-3 / RT-07 P0-2）：**群友绝不许标成「主人」**，但主人本人的群消息
 * 必须认出来（B-4：以前把渠道给的 `【主人】` 标记也当成不可信，她在群里认不出主人）。
 *
 * 群行判定顺序：`person_id='person:owner'` → 平台 `【主人】` 标记 → `[群友·<名字>]`。
 * 其它房间沿用原口径（self→汐 / 第三方私聊→对方标识 / `person:owner`→主人）。
 *
 * 她自己那两行（`self` / `self-thought`）与摘要同口径：给了 `selfId` → `我(self:xxxxxxxx)` /
 * `我·想(self:xxxxxxxx)`；拿不到 → 退化回 `roleDisplay()`（`汐` / `汐·想`），**不出半句 `我(`**。
 *
 * @param {object} row raw_meta 行
 * @param {{selfId?: string}} [opts] 她的人格标识（由调用方从人格层取）
 */
export function speakerLabel(row = {}, { selfId = '' } = {}) {
  const role = normalizeRole(row.role)
  const selfLabel = selfShortLabel(selfId)
  if (role === ROLE.SELF_THOUGHT || role === ROLE.SELF) return selfFirstPersonLabel(row.role, selfLabel)
  if (role !== ROLE.USER) return String(row.role ?? '')
  const pid = String(row.person_id ?? '')
  const cwd = String(row.cwd ?? '')
  const gid = groupIdOfPerson(pid) || (isGroupCwd(cwd) ? groupIdFromCwd(cwd) : '')
  if (gid) {
    if (pid === OWNER_PERSON_ID) return '主人'
    // B-4：渠道打的 `【主人】` 标记可信（QQ 服务端身份），单行消息才算；多行块保守按群友
    if (ownerEnvelopeMarked(row?.raw_text)) return '主人'
    const nm = memberNameOf(row)
    return nm ? `群友·${nm}` : '群友'
  }
  if (pid && pid !== OWNER_PERSON_ID) return personSourceLabel(pid)
  return roleDisplay(row.role)
}

/** 一条结果行：`时刻 [来源] [说话人] 正文`（契约 §12.4-1：每条结果必须带来源前缀） */
function formatRow(row, text, selfId = '') {
  return `${clockOf(row.at)} ${roomSourceLabel(row)} [${speakerLabel(row, { selfId })}] ${text}`
}


function stripPrefix(line) {
  return String(line ?? '').replace(/^\d{2}:\d{2}:\d{2} \[\d*\] [^：]+：/, '')
}
/** 读取兜底：user/self 的旧行也可能带渠道信封，输出前再洗一次 */
function cleanOut(role, rawText) {
  const n = normalizeRole(role)
  const t = stripPrefix(rawText)
  return (n === ROLE.USER || n === ROLE.SELF) ? cleanChannelEnvelope(t) : t
}

/**
 * 读原话（`dy_archive_read` 的实现）。
 *
 * 范围过滤**在 SQL 里**（契约 §12.4-6）：`cwd` 根清单 + 反向排除 owner 级房间。
 * 旧实现是「先 `LIMIT n` 再在 JS 里按房间筛」——生产 85% 的行在家（60052/70248），
 * 群房先取 40 行全是 home 行、筛完直接 0 条（她"失忆"）。所以这里不接受任何 JS 侧过滤。
 *
 * @param {object} opts
 * @param {string} [opts.channel] 兼容参数：`''`=不过滤（owner），已知频道=该频道房间根，未知频道=fail-closed
 * @param {string[]|null} [opts.roots] 房间根清单（优先于 channel）：`null`=不过滤（owner 全库），`[]`=一条都不给
 * @param {string[]} [opts.exclude] 反向排除目录（owner 级房间：家 / 主人私聊房）
 * @param {{sql:string,params:any[]}|null} [opts.rowFilter] 行级白名单（public 档，`retrievalGate().rowFilter`）；
 *   没有就不拼 —— owner / global / channel 档的 SQL 与改前逐字节相同
 * @param {string} [opts.selfId] 她的人格标识：给了 → 她自己的行用 `我(self:xxxxxxxx)`（与摘要同口径）；
 *   没给/取不到 → 退化回 `汐`，不丢行、不输出半句 `我(`
 */
export function readArchive(db, { kind = 'dialog', days = 1, limit = 40, channel = '', cwd = '', roots, exclude = [], rowFilter = null, selfId = '' } = {}) {
  if (Number(days) !== 1) return { ok: false, error: 'days 只接受 1；更早的内容用 dy_archive_research' }
  const n = Math.max(1, Math.min(Number(limit) || 40, 200))
  const roles = kind === 'reasoning' ? ['self-thought', '汐·想', '想'] : DIALOG_ROLES
  const ph = roles.map(() => '?').join(',')
  const day = dayOf(Date.now())
  // 房间根清单：显式传入优先；否则按 channel 兼容推导。空 channel = owner 视图（不过滤）；
  // 未知 channel 必须 fail-closed 成"空清单"——旧写法 `ROOM[ch] ?? []` 里空清单等于不过滤，
  // 于是 `channel='douyin'`（白名单没有这个键）直接读到全库，与 owner 逐字节相同。
  const useRoots = roots !== undefined
    ? roots
    : (String(channel ?? '') === '' ? null : (channelRoomRoots(channel) ?? []))
  // 契约 §12.3a-5：public 档的行级白名单与 cwd 边界一起下沉到 SQL（先取 N 行再筛会"失忆"）
  const where = andWhere(cwdRootsWhere(useRoots, { exclude }), rowFilter)
  const c = String(cwd ?? '')
  // person_id / speaker 用来判来源与说话人（契约 §12.2-3）；老库没有这两列时补空串
  const rows = db.prepare(`SELECT role,at,raw_text,cwd,${colOr(db, 'person_id')},${colOr(db, 'speaker')} FROM raw_meta
    WHERE day=? AND role IN (${ph}) AND tombstone=0 AND (?='' OR cwd=?) AND ${where.sql} ORDER BY at DESC, id DESC LIMIT ?`)
    .all(day, ...roles, c, c, ...where.params, n)
    .filter((r) => !isSilentUtterance(r.raw_text))
    .reverse()
  const lines = rows.map((r) => formatRow(r, cleanOut(r.role, r.raw_text), selfId))
  return { ok: true, count: lines.length, text: lines.join('\n') }
}

export function toolsOverview(db, { days = 1, cwd = '' } = {}) {
  if (Number(days) !== 1) return { ok: false, error: 'days 只接受 1' }
  const day = dayOf(Date.now())
  const c = String(cwd ?? '')
  const counts = db.prepare(`SELECT role,count(*) c FROM raw_meta WHERE day=? AND role IN ('具','果','错','图','文','步') AND tombstone=0 AND (?='' OR cwd=?) GROUP BY role`).all(day, c, c)
  const calls = db.prepare(`SELECT raw_text FROM raw_meta WHERE day=? AND role='具' AND tombstone=0 AND (?='' OR cwd=?) ORDER BY at DESC LIMIT 5`).all(day, c, c).map((r) => stripPrefix(r.raw_text))
  const errs = db.prepare(`SELECT raw_text FROM raw_meta WHERE day=? AND role='错' AND tombstone=0 AND (?='' OR cwd=?) ORDER BY at DESC LIMIT 2`).all(day, c, c).map((r) => stripPrefix(r.raw_text))
  const m = new Map(counts.map((r) => [r.role, r.c]))
  const parts = []
  const callN = m.get('具') ?? 0, resN = m.get('果') ?? 0
  if (callN) parts.push(`调了 ${callN} 次工具`, ...calls.slice(0, 3))
  if (resN) parts.push(`返回 ${resN} 条`)
  if (m.get('错')) parts.push(`报错 ${m.get('错')} 次`, ...errs)
  if (m.get('图') || m.get('文')) parts.push(`图片 ${m.get('图') ?? 0} / 文件 ${m.get('文') ?? 0}`)
  if (!parts.length) return { ok: true, text: '', count: 0 }
  let text = parts.join('；')
  if (text.length > 300) text = text.slice(0, 299) + '…'
  return { ok: true, text, count: callN + resN }
}


/**
 * 一条命中：取前后各 2 条对白，并带出最近思考、情绪（2026-11-08）
 *
 * `where` 是调用方已经算好的 cwd 根清单片段（**同一次检索的同一份边界**）：命中行在哪个房间，
 * 它取出来的上下文与思考也必须落在同一个可读范围里，否则会出现「命中是本群、上下文里夹着家里的原话」。
 */
function hitWindow(db, hit, { persona = null, budget = 1200, where = { sql: '1=1', params: [] }, selfId = '' } = {}) {
  const a = db.prepare('SELECT * FROM raw_meta WHERE id=?').get(hit.id)
  if (!a) return ''
  const c = String(a.cwd ?? '')
  let rows = []
  try {
    rows = db.prepare(`SELECT * FROM raw_meta WHERE file=? AND (?='' OR cwd=?) AND ${where.sql} ORDER BY line_no`).all(a.file, c, c, ...where.params)
  } catch { return '' }
  const idx = rows.findIndex((r) => Number(r.id) === Number(a.id))
  if (idx < 0) return ''
  const dialog = (r) => {
    const n = normalizeRole(r.role)
    return n === ROLE.USER || n === ROLE.SELF
  }
  const picked = [rows[idx]]
  let left = idx - 1, right = idx + 1
  while (picked.length < 5 && (left >= 0 || right < rows.length)) {
    if (left >= 0) { if (dialog(rows[left])) picked.push(rows[left]); left -= 1 }
    if (picked.length >= 5) break
    if (right < rows.length) { if (dialog(rows[right])) picked.push(rows[right]); right += 1 }
  }
  picked.sort((x, y) => Number(x.line_no) - Number(y.line_no))
  const out = [`【命中 ${hit.index}】`]
  let used = 0
  for (const r of picked) {
    const text = cleanOut(r.role, r.raw_text)
    const line = `- ${clockOf(r.at)} ${roomSourceLabel(r)} [${speakerLabel(r, { selfId })}] ${text.slice(0, 160)}`
    if (used + line.length > budget) break
    out.push(line); used += line.length + 1
    let th = null
    try {
      th = db.prepare(`SELECT raw_text FROM raw_meta WHERE file=? AND (?='' OR cwd=?) AND role IN ('self-thought','汐·想','想') AND line_no BETWEEN ? AND ? AND ${where.sql} ORDER BY ABS(line_no-?) LIMIT 1`)
        .get(r.file, c, c, Number(r.line_no) - 8, Number(r.line_no) + 8, ...where.params, Number(r.line_no))
    } catch {}
    if (th) {
      const tx = String(th.raw_text ?? '').replace(/^\d{2}:\d{2}:\d{2} \[\d*\] [^：]+：/, '').replace(/\s+/g, ' ').trim()
      if (tx) out.push(`  想：${tx.slice(0, 100)}`)
    }
    let emo = null
    try { emo = db.prepare('SELECT label,intensity,at FROM raw_emotion_archive WHERE raw_id=?').get(r.id) } catch {}
    if (!emo && persona?.emotionAt) {
      try { emo = persona.emotionAt(Number(r.at), { windowMs: 600000 }) } catch {}
    }
    if (emo && Number(emo.intensity ?? 0) >= 0.35) out.push(`  心情：${emo.label ?? ''}（${Number(emo.intensity).toFixed(2)}）`)
  }
  return out.join('\n')
}

/**
 * 按问题查旧事（`dy_archive_research` 的实现）。
 *
 * 与 `readArchive` 共用同一份 cwd 根清单（`roots` / `exclude`），且过滤**在 SQL 里**：
 * 关键词通路、语义补选通路、以及「命中前后各 2 条对白 + 最近思考」的取上下文 SQL 走同一个边界。
 * 旧实现没有任何频道边界，群房/抖音房能直接读到 home 的原话。
 *
 * @param {object} opts
 * @param {{sql:string,params:any[]}|null} [opts.rowFilter] public 档行级白名单（裸列形态：主查询 / `hitWindow`）
 * @param {{sql:string,params:any[]}|null} [opts.rowFilterM] 同一份白名单的 `m.` 别名形态（`raw_fts JOIN raw_meta m`）
 * @param {string} [opts.selfId] 她的人格标识：命中行 / 上下文窗口里她自己的行都用 `我(self:xxxxxxxx)`
 */
export function searchArchive(db, { question = '', limit = 400, cwd = '', roots = null, exclude = [], rowFilter = null, rowFilterM = null, queryEmbed = null, withContext = false, persona = null, selfId = '' } = {}) {
  const q = String(question ?? '').trim()
  const grams = bigrams(q).split(' ').filter(Boolean)
  if (!grams.length) return { ok: true, text: '', count: 0 }
  const expr = grams.map((g) => `"${g.replaceAll('"', '""')}"`).join(' OR ')
  // 同一份边界算两次：带表别名（`raw_fts JOIN raw_meta m` 用）与裸列（`hitWindow` 的 FROM raw_meta 用）。
  // 契约 §12.3a-5：行级白名单要跟 cwd 边界**粘在一起**下发 —— 只接主查询不接 hitWindow 就是
  // 「命中在群、上下文夹带家里原话」那个经典漏法（`tests/e3-public-scope.test.mjs` 有反向控制）。
  const whereM = andWhere(cwdRootsWhere(roots, { alias: 'm', exclude }), rowFilterM)
  const wherePlain = andWhere(cwdRootsWhere(roots, { exclude }), rowFilter)
  let rows = []
  try {
    const c = String(cwd ?? '')
    rows = db.prepare(`SELECT m.id,m.day,m.at,m.role,m.raw_text,m.cwd,${colOr(db, 'person_id')},${colOr(db, 'speaker')} FROM raw_fts f JOIN raw_meta m ON m.id=f.rowid
      WHERE raw_fts MATCH ? AND m.tombstone=0 AND (?='' OR m.cwd=?) AND ${whereM.sql} LIMIT 20`).all(expr, c, c, ...whereM.params)
  } catch { return { ok: true, text: '', count: 0 } }
  const seen = new Set()
  const out = []
  const selected = []
  let used = 0
  rows = rows.filter((r) => !isSilentUtterance(r.raw_text))
  for (const r of rows) {
    if (seen.has(r.id)) continue
    seen.add(r.id)
    const line = cleanOut(r.role, r.raw_text)
    const idx = q ? line.indexOf(q.slice(0, 4)) : -1
    const start = idx > 200 ? idx - 200 : 0
    const snippet = line.slice(start, start + 400)
    const item = `${r.day.slice(5)} ${clockOf(r.at)} ${roomSourceLabel(r)} [${speakerLabel(r, { selfId })}] ${snippet}`
    if (used + item.length + 1 > limit) break
    out.push(item); used += item.length + 1
    selected.push({ id: Number(r.id), index: selected.length + 1 })
  }
  // 2026-11-08：语义通路（有 raw_vectors + queryEmbed 时），与关键词结果按 id 并集
  // 2026-11-17 优化（实测）：生产库 raw_vectors 51,072 行 / 99.8MB，`SELECT ... .all()`
  // 一次要 **2.66 s 且 RSS 冲到 208MB**；而下面 for 循环的第一句就是
  // `if (used + item.length + 1 > limit) break` —— 关键词结果一旦占满预算（默认 limit=400 字，
  // 一条命中 400 字就到顶），语义结果必然被原样丢掉，这 2.66 秒纯属白烧。
  // 因此剩余预算连「最短可能的一段」都放不下时直接短路：行为完全不变（本来也加不进去）。
  // 最短一段 = "MM-DD HH:MM [role] " ≈ 19 字，这里取 16 作保守下界（只会少跳、不会错跳）。
  const MIN_ITEM_CHARS = 16
  if (queryEmbed && queryEmbed.length && limit - used >= MIN_ITEM_CHARS) {
    try {
      const qv = queryEmbed instanceof Float32Array ? queryEmbed : Float32Array.from(queryEmbed)
      const have = new Set(rows.map((r) => Number(r.id)))
      const vecRows = db.prepare('SELECT raw_id,dim,vec FROM raw_vectors').all()
      const cand = []
      for (const v of vecRows) {
        if (have.has(Number(v.raw_id))) continue
        // 2026-11-17：int8 量化后统一走 decodeVector（float32 旧行与 int8 新行都认）
        const arr = decodeVector(Number(v.dim), v.vec)
        if (!arr || arr.length !== qv.length) continue
        let dot = 0
        for (let i = 0; i < qv.length; i++) dot += qv[i] * arr[i]
        if (dot >= 0.5) cand.push({ id: Number(v.raw_id), score: dot })
      }
      cand.sort((a, b) => b.score - a.score)
      for (const c of cand.slice(0, 5)) {
        const m = db.prepare(`SELECT id,day,at,role,raw_text,cwd,${colOr(db, 'person_id')},${colOr(db, 'speaker')} FROM raw_meta m WHERE m.id=? AND m.tombstone=0 AND ${whereM.sql}`).get(c.id, ...whereM.params)
        if (!m) continue
        const item = `${String(m.day).slice(5)} ${clockOf(m.at)} ${roomSourceLabel(m)} [${speakerLabel(m, { selfId })}] ${cleanOut(m.role, m.raw_text).slice(0, 400)}`
        if (used + item.length + 1 > limit) break
        out.push(item); used += item.length + 1; seen.add(c.id)
        selected.push({ id: Number(m.id), index: selected.length + 1 })
      }
    } catch {}
  }
  if (withContext && selected.length) {
    const windows = selected.map((h) => hitWindow(db, h, { persona, where: wherePlain, selfId })).filter(Boolean)
    return { ok: true, text: windows.join('\n\n'), count: selected.length, semantic: Boolean(queryEmbed), withContext: true }
  }
  return { ok: true, text: out.join('\n'), count: out.length, semantic: Boolean(queryEmbed) }
}
