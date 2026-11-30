/**
 * L2 主题块 + L3 画像（2026-11-26 M-004 S5a）
 *
 * 做什么：把日结新产出的 L1 原子记忆并进最多 5 个主题块（偏好 / 经历 / 做法 / 关系 / 约定），
 * 每块一段 ≤96 字可读摘要 + 证据 id；每 3 天（或新增 L1 ≥20 条）用「上次画像以来变化的块」
 * 重写一段 ≤300 字画像。证据 id 必须真实存在，否则该块整块作废。
 *
 * 存哪（边界干净、不进召回）：
 * - L2：`meta` 表 k/v —`l2.<slug>`（一个块一个键）+ `l2.lastRun`（跑一次的记账）；
 * - L3：续用 `profiles` 表 `speaker_id='owner'` 那一行；版本历史 `meta['l3.history']`（最近 8 版）。
 *
 * **不写** `memories.meta` 列、**不建** `kind='theme'`、**不写**向量、**不走** `insertMemory`：
 * 主题块一旦变成 memories 行会被 5–7 条读路径吃到（要逐处加黑名单，漏一处就污染召回）。
 *
 * 安全：模型输出非 JSON ⇒ 本次跳过并记账、不抛；text 超长截断；含时间流水的块作废；
 * evidence 不在库里 ⇒ 整块作废。`cfg.consolidate.blocks.enabled` 默认 false，关掉即恢复现状。
 */
import { writeTx } from '../store/db.js'
import { payloadDigest } from '../store/receipts.js'
import { callModelJson } from './llm.js'

export const L2_SLUGS = Object.freeze(['preference', 'episode', 'method', 'relation', 'agreement'])
export const L2_MAX_CHARS = 96
export const L3_MAX_CHARS = 300
/**
 * L3 画像的切句正则（lookbehind：句末标点留在句子里）。
 * 写入侧 parseL3 与注入侧 inject/profile.js 必须同源，导出以免两处各写一份漂移。
 */
export const L3_SENTENCE_RE = /(?<=[。！？；])/

/** L2 的 6 条硬规则照抄自 dsh-prime-memory@0.27.8 的 scene prompt（MIT，只抄规则不抄文案），落到 meta 表。 */
export const L2_SYSTEM_PROMPT = [
  '你是「汐」的记忆整理者。输入是一份 JSON：{"new":[本次新增的原子记忆，每条带 id/kind/text/confidence],"blocks":[现有主题块，带 slug/text/evidence]}。',
  '任务：把 new 里的证据并进最多 5 个主题块（preference 偏好 / episode 经历 / method 做法 / relation 关系 / agreement 约定），只输出 JSON 操作数组：',
  '[{"op":"write","slug":"preference","text":"≤96 字的一段可读摘要","evidence":[<L1 id>, …]},',
  ' {"op":"merge","from":["relation"],"into":"agreement","text":"…","evidence":[…]},',
  ' {"op":"drop","slug":"relation","reason":"≤20字"},',
  ' {"op":"conflict","a":<旧 id>,"b":<新 id>,"why":"≤30字"}]',
  '硬规则（违反则本块作废）：',
  '1) 默认 UPDATE，不是 CREATE：优先把新证据并进已有块；只有确实装不下才新建，且一次最多 +1 块。',
  '2) 每个块 ≤96 字；写不进去就不写（宁缺勿滥），禁止把多条记忆罗列成清单。',
  '3) evidence 必须是输入里出现的 id；一条都不沾的块不许写。',
  '4) 与旧块矛盾时：块里写「（旧：…；新：…）」，并输出 {"op":"conflict","a":"<旧id>","b":"<新id>","why":"≤30字"}，不许抹平。',
  '5) 不许出现时间流水（今天/昨天/中午）与推测（大概/可能）；只写稳定内容。',
  '6) 块数超过 5 时，先合并最相似的两块（写 merge 并说明理由）。',
  '只输出 JSON，不要代码块、不要解释；没有要改的就输出 []。',
].join('\n')

/** L3 的四条硬约束来自 dsh-prime-memory@0.27.8 的 persona prompt（MIT）：≤N 字、禁过度推测、禁场景外信息、整篇替换。 */
export const L3_SYSTEM_PROMPT = [
  '你是「汐」的画像维护者。输入是一份 JSON：{"blocks":[上次画像以来变化过的主题块],"current":"上一版画像（可能为空字符串）"}。',
  '请**基于 current 整篇重写**一段「她与主人」的长期画像，≤300 字，固定四段，每段一两句：',
  '主人是谁：…；她与主人的相处方式：…；当前关系状态：…；我在学着的事：…',
  '只输出 JSON：{"summary":"这段画像"}',
  '硬规则：',
  '1) current 里没有被 blocks 推翻的内容**必须保留**：本次只变了一两个块，不等于整篇只剩这一两个块。',
  '2) 没提到的不要臆想：current 为空、blocks 又不足时保持克制，没有相关信息的那段可以不写。',
  '3) 只写稳定特征，不写时间流水（今天/昨天/中午/几点/刚刚/现在），不写手机号、地址、密码。',
  '4) 不许使用输入之外的信息；矛盾项（「（旧：…；新：…）」）不要写进画像，它只留在主题块里。',
  '5) 输入里 removed 列出的主题块**已无证据支撑**：画像里与它对应的内容要删掉，不要保留。',
  '6) 输出是完整画像整体替换，不是增量补丁。',
].join('\n')

export const BLOCKS_DEFAULTS = Object.freeze({
  enabled: false,
  maxChars: L2_MAX_CHARS,
  // 每次从库里捞多少条「游标之后的 L1」（bound 模型输入与成本）
  l1Batch: 200,
  maxInputChars: 8000,
  maxTokens: 1200,
  timeoutMs: 60000,
  l3: Object.freeze({
    enabled: true,
    maxChars: L3_MAX_CHARS,
    everyDays: 3,
    newL1Threshold: 20,
    historyLimit: 8,
    maxInputChars: 6000,
    maxTokens: 700,
    timeoutMs: 60000,
  }),
})

const DAY_MS = 86400000
// 2026-11-26 v2（RT-28 M4）：只拦规格 §3.2 规则 5 点名的「时间流水」。原来的 上午|下午|晚上|本周|上周
// 会把「主人晚上喜欢散步」这种**稳定习惯**整块作废；`现在|正在|刚刚` 那层已由 L1 抽取的 TRANSIENT_RE 拦住，
// 不在块层重复拦截。L3 的整句过滤用同一个正则（同一个口径）。
const TRANSIENT_RE = /今天|昨天|前天|中午/
// 明细最多落几条（M4：l2.lastRun 不再只有计数）
const DETAIL_CAP = 10
// 矛盾段标记：整句带「旧：/新：」的不进画像（分句后可能只剩半截，两半都要认）
const CONFLICT_MARK_RE = /（旧：|（新：|旧：|新：/
// RT-30 W4：L3 侧过滤**不能含「现在」**——四段模板本身就写「当前/现在关系状态」，含「现在」会把整段
// （甚至整篇）打成 all-filtered。保留 `刚刚|几点` 这类明确的时刻词；块层仍是 `今天|昨天|前天|中午`。
const L3_TRANSIENT_RE = /今天|昨天|前天|中午|刚刚|几点/

const clampNum = (v, d, min, max) => {
  const n = Number(v)
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d
}

export function normalizeBlocksConfig(raw = {}) {
  const d = BLOCKS_DEFAULTS
  const r = raw && typeof raw === 'object' ? raw : {}
  const l3r = r.l3 && typeof r.l3 === 'object' ? r.l3 : {}
  return {
    enabled: r.enabled === true,
    maxChars: Math.floor(clampNum(r.maxChars, d.maxChars, 40, 200)),
    l1Batch: Math.floor(clampNum(r.l1Batch, d.l1Batch, 1, 500)),
    maxInputChars: Math.floor(clampNum(r.maxInputChars, d.maxInputChars, 1000, 30000)),
    maxTokens: Math.floor(clampNum(r.maxTokens, d.maxTokens, 200, 4000)),
    timeoutMs: Math.floor(clampNum(r.timeoutMs, d.timeoutMs, 5000, 120000)),
    l3: {
      enabled: l3r.enabled !== false,
      maxChars: Math.floor(clampNum(l3r.maxChars, d.l3.maxChars, 100, 600)),
      everyDays: Math.floor(clampNum(l3r.everyDays, d.l3.everyDays, 1, 30)),
      newL1Threshold: Math.floor(clampNum(l3r.newL1Threshold, d.l3.newL1Threshold, 1, 500)),
      historyLimit: Math.floor(clampNum(l3r.historyLimit, d.l3.historyLimit, 1, 40)),
      maxInputChars: Math.floor(clampNum(l3r.maxInputChars, d.l3.maxInputChars, 1000, 30000)),
      maxTokens: Math.floor(clampNum(l3r.maxTokens, d.l3.maxTokens, 200, 4000)),
      timeoutMs: Math.floor(clampNum(l3r.timeoutMs, d.l3.timeoutMs, 5000, 120000)),
    },
  }
}

/** 按「字」计数与截断（中文安全，不切代理对） */
const charLen = (s) => [...String(s ?? '')].length
const clipChars = (s, n) => [...String(s ?? '')].slice(0, Math.max(0, Number(n) || 0)).join('')
const dayKey = (ms) => new Date(ms).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' })
const sameIds = (a, b) => {
  const x = (Array.isArray(a) ? a : []).map(Number).sort((m, n) => m - n)
  const y = (Array.isArray(b) ? b : []).map(Number).sort((m, n) => m - n)
  return x.length === y.length && x.every((v, i) => v === y[i])
}

/** 库里真实存在且 **active** 的 memories id（分块查，避免 SQL 变量上限）。
 * RT-29 Q5：v2 只看「存在」⇒ 已 superseded 的记忆能被写进新块 evidence；与全库其他读路径统一成 active。 */
function existingIds(db, ids) {
  const uniq = [...new Set((Array.isArray(ids) ? ids : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))]
  const found = new Set()
  for (let i = 0; i < uniq.length; i += 200) {
    const chunk = uniq.slice(i, i + 200)
    try {
      const rows = db.prepare(`SELECT id FROM memories WHERE id IN (${chunk.map(() => '?').join(',')}) AND status='active'`).all(...chunk)
      for (const r of rows) found.add(Number(r.id))
    } catch {}
  }
  return found
}

/** 库里存在（**不论 status**）的 id —— 用来区分「模型幻觉（ghost）」与「证据失效（inactive）」 */
function existingAnyStatus(db, ids) {
  const uniq = [...new Set((Array.isArray(ids) ? ids : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))]
  const found = new Set()
  for (let i = 0; i < uniq.length; i += 200) {
    const chunk = uniq.slice(i, i + 200)
    try {
      const rows = db.prepare(`SELECT id FROM memories WHERE id IN (${chunk.map(() => '?').join(',')})`).all(...chunk)
      for (const r of rows) found.add(Number(r.id))
    } catch {}
  }
  return found
}

/**
 * 模型调用「第几次尝试」计数器（RT-28 v2 追加发现）：
 * operations 账本把失败分成两类——`parse` 记 succeeded（结果被缓存）、timeout/llm-error 记 failed_unknown
 * （再用同一个 requestId 会拿到 E_OPERATION_IN_DOUBT）。两类都会让「同一份输入」永久拿不回好结果，
 * 所以 requestId 必须带尝试序号：失败才 +1、永不清零（成功后再跑同一份输入仍能命中成功那次的重放）。
 */
function readAttempt(db, key) {
  try { return Number(db.prepare('SELECT v FROM meta WHERE k=?').get(key)?.v ?? 0) || 0 } catch { return 0 }
}
function bumpAttempt(db, key) {
  const n = readAttempt(db, key) + 1
  try { db.prepare('INSERT OR REPLACE INTO meta(k,v) VALUES(?,?)').run(key, String(n)) } catch {}
  return n
}

/** 「同一游标位置连续失败」计数（RT-30 W3：可观测、不自动放弃） */
function readStuck(db) {
  try { return Number(db.prepare("SELECT v FROM meta WHERE k='l2.stuck'").get()?.v ?? 0) || 0 } catch { return 0 }
}
function writeStuck(db, n) {
  try { db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('l2.stuck',?)").run(String(Number(n) || 0)) } catch {}
}
/** RT-31 L1：一条 stuck 连续段只告警一次（之前是「≥5 每轮都 warn」，与声明不符） */
function readStuckWarned(db) {
  try { return Number(db.prepare("SELECT v FROM meta WHERE k='l2.stuckWarned'").get()?.v ?? 0) || 0 } catch { return 0 }
}
function writeStuckWarned(db, n) {
  try { db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('l2.stuckWarned',?)").run(String(Number(n) || 0)) } catch {}
}
/** 到 5 次且本段还没告警过 ⇒ 记一次 + warn；返回 true 表示「本轮刚告警」 */
function stuckAlertOnce(db, stuck, { cursor, pending, log } = {}) {
  if (!(stuck >= 5)) return false
  if (readStuckWarned(db)) return false
  writeStuckWarned(db, 1)
  try { log?.warn?.(`主题块连续 ${stuck} 次无法前进（游标=${cursor}，pending=${pending}）——不自动放弃，继续每天重试`) } catch {}
  return true
}

/** 读 5 个块；坏 JSON / 空 text 的键当不存在（不抛） */
export function readBlocks(db) {
  const out = {}
  for (const slug of L2_SLUGS) {
    let raw = null
    try { raw = db.prepare('SELECT v FROM meta WHERE k=?').get(`l2.${slug}`)?.v } catch { raw = null }
    if (!raw) continue
    let v = null
    try { v = JSON.parse(String(raw)) } catch { v = null }
    if (!v || typeof v !== 'object' || !String(v.text ?? '').trim()) continue
    out[slug] = {
      text: String(v.text),
      evidence: (Array.isArray(v.evidence) ? v.evidence : []).map(Number).filter((n) => Number.isInteger(n) && n > 0),
      updatedAt: Number(v.updatedAt) || 0,
      heat: Number(v.heat) || 0,
      version: Number(v.version) || 1,
    }
  }
  return out
}

/** 解析模型输出：只认 write / merge / drop / conflict；非 JSON 返回 {ok:false,reason:'parse'}，不抛。 */
export function parseBlockOps(raw) {
  let s = String(raw ?? '').replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
  const a = s.indexOf('[')
  const b = s.lastIndexOf(']')
  if (a >= 0 && b > a) s = s.slice(a, b + 1)
  let arr = null
  try { arr = JSON.parse(s) } catch { return { ok: false, reason: 'parse' } }
  if (!Array.isArray(arr)) return { ok: false, reason: 'parse' }
  const ops = []
  for (const it of arr) {
    if (!it || typeof it !== 'object') continue
    const op = String(it.op ?? '').trim().toLowerCase()
    if (op === 'write' || op === 'merge') {
      const into = String(it.slug ?? it.into ?? '').trim().toLowerCase()
      const from = op === 'merge'
        ? (Array.isArray(it.from) ? it.from : [it.from]).map((x) => String(x ?? '').trim().toLowerCase()).filter(Boolean)
        : []
      ops.push({
        op,
        slug: into,
        from,
        text: String(it.text ?? '').replace(/\s+/g, ' ').trim(),
        evidence: (Array.isArray(it.evidence) ? it.evidence : []).map(Number).filter((n) => Number.isInteger(n) && n > 0),
      })
      continue
    }
    if (op === 'drop') {
      ops.push({ op, slug: String(it.slug ?? '').trim().toLowerCase(), reason: String(it.reason ?? '').slice(0, 20) })
      continue
    }
    if (op === 'conflict') {
      ops.push({ op, a: Number(it.a), b: Number(it.b), why: clipChars(it.why, 30) })
    }
  }
  // RT-29 R1：**输入数组非空、却一条合法 op 都没解析出来**（字符串数组/未知形状/全被字段校验挡掉）
  // 不能当「本批没得改」——那是模型输出坏了。走失败路径：bumpAttempt + 不推进游标 + 下一轮重试。
  // 只有模型**明确给空数组 []** 才是合法语义（「本批没有要改的」），由调用方记 noOps 后推进游标。
  const skipped = arr.length - ops.length
  if (!arr.length) return { ok: true, ops: [], empty: true, skipped: 0 }
  if (!ops.length) return { ok: false, reason: 'no-valid-ops', skipped }
  return { ok: true, ops, skipped }
}

/**
 * 在内存里套用模型操作（不写库）。
 *
 * 硬校验：未知 slug / 空 text / 时间流水 / evidence 不在库里 / evidence 越出本次输入域
 * → 该块整块作废（进 rejected，带 reason 明细）；text 超 maxChars → 截断（记 notes）。
 *
 * `allowedIds`（RT-28 M3）：本次输入域 = `fresh` 的 L1 id ∪ 现有块已有的 evidence id。
 * 传了就要求 evidence ∈ 库内 ∩ allowedIds，越界的记 `reason:'blocked-by-input'` + `ids`；
 * 不传（纯函数单测/兼容旧调用）则只校验「库内存在」。
 *
 * 返回 `{blocks, changed, dropped, conflicts, rejected, notes}`；
 * `changed` 只记「真正改了内容或证据」的块；同一份输入重复套用结果稳定（幂等）。
 */
export function applyBlockOps({ db, ops = [], base = {}, now = Date.now(), maxChars = L2_MAX_CHARS, allowedIds = null } = {}) {
  const allowed = allowedIds instanceof Set ? allowedIds : (Array.isArray(allowedIds) ? new Set(allowedIds.map(Number)) : null)
  const blocks = {}
  for (const [slug, v] of Object.entries(base ?? {})) {
    if (!L2_SLUGS.includes(slug)) continue
    blocks[slug] = { text: String(v.text), evidence: [...(v.evidence ?? [])], updatedAt: Number(v.updatedAt) || 0, heat: Number(v.heat) || 0, version: Number(v.version) || 1 }
  }
  const changed = new Set()
  const dropped = []
  const conflicts = []
  const rejected = []
  const notes = []
  for (const op of Array.isArray(ops) ? ops : []) {
    const slug = L2_SLUGS.includes(op?.slug) ? op.slug : ''
    if (op?.op === 'write' || op?.op === 'merge') {
      if (!slug) {
        rejected.push({ op: op.op, slug: String(op?.slug ?? ''), reason: 'bad-slug' })
        continue
      }
      let text = String(op.text ?? '').replace(/\s+/g, ' ').trim()
      if (!text) { rejected.push({ op: op.op, slug, reason: 'empty-text' }); continue }
      if (TRANSIENT_RE.test(text)) { rejected.push({ op: op.op, slug, reason: 'transient-text' }); continue }
      let truncated = false
      if (charLen(text) > maxChars) { text = clipChars(text, maxChars); truncated = true }
      const given = [...new Set((op.evidence ?? []).map(Number).filter((n) => Number.isInteger(n) && n > 0))]
      const live = existingIds(db, given)
      const blocked = allowed ? given.filter((n) => live.has(n) && !allowed.has(n)) : []
      const evidence = given.filter((n) => live.has(n) && (!allowed || allowed.has(n)))
      if (!evidence.length) {
        // 有「库里在、但不在本次输入域」的 id ⇒ 记 blocked-by-input（M3）；否则记 no-evidence
        if (blocked.length) rejected.push({ op: op.op, slug, reason: 'blocked-by-input', ids: blocked.slice(0, DETAIL_CAP) })
        else {
          // RT-30（低优先 L1）：区分幽灵 id（模型幻觉）与证据失效（superseded/archived）
          const anyStatus = existingAnyStatus(db, given)
          const ghost = given.filter((n) => !anyStatus.has(n))
          const inactive = given.filter((n) => anyStatus.has(n))
          rejected.push({
            op: op.op, slug, reason: 'no-evidence', given: given.length,
            ...(ghost.length ? { ghost: ghost.slice(0, DETAIL_CAP) } : {}),
            ...(inactive.length ? { inactive: inactive.slice(0, DETAIL_CAP) } : {}),
          })
        }
        continue
      }
      const prev = blocks[slug]
      if (!prev || prev.text !== text || !sameIds(prev.evidence, evidence)) {
        blocks[slug] = {
          text,
          evidence,
          updatedAt: Number(now),
          heat: Number(prev?.heat ?? 0) + 1,
          version: prev ? Number(prev.version ?? 1) + 1 : 1,
        }
        changed.add(slug)
      }
      if (truncated) notes.push({ op: op.op, slug, reason: 'truncated', to: maxChars })
      for (const from of Array.isArray(op.from) ? op.from : []) {
        if (from === slug || !L2_SLUGS.includes(from) || !blocks[from]) continue
        delete blocks[from]
        dropped.push({ slug: from, reason: `merged-into:${slug}` })
      }
      continue
    }
    if (op?.op === 'drop') {
      if (!slug) { rejected.push({ op: 'drop', slug: String(op?.slug ?? ''), reason: 'bad-slug' }); continue }
      if (!blocks[slug]) { rejected.push({ op: 'drop', slug, reason: 'not-found' }); continue }
      delete blocks[slug]
      dropped.push({ slug, reason: clipChars(op.reason || 'dropped', 20) })
      continue
    }
    if (op?.op === 'conflict') {
      const a = Number(op.a)
      const b = Number(op.b)
      const live = existingIds(db, [a, b])
      const okA = a > 0 && live.has(a) && (!allowed || allowed.has(a))
      const okB = b > 0 && live.has(b) && (!allowed || allowed.has(b))
      if (!okA || !okB) {
        const blocked = [a, b].filter((n) => n > 0 && live.has(n) && allowed && !allowed.has(n))
        rejected.push({ op: 'conflict', reason: blocked.length ? 'blocked-by-input' : 'bad-evidence', a: Number.isFinite(a) ? a : 0, b: Number.isFinite(b) ? b : 0, ...(blocked.length ? { ids: blocked.slice(0, DETAIL_CAP) } : {}) })
        continue
      }
      conflicts.push({ a, b, why: clipChars(op.why, 30) })
      continue
    }
    rejected.push({ op: String(op?.op ?? ''), reason: 'unknown-op' })
  }
  return { blocks, changed: [...changed], dropped, conflicts, rejected, notes }
}

/** 按库内现状收缩旧块的证据：id 不在了就减掉；减到 0 的块退场（不抛）。 */
export function pruneBlocks(db, base = {}, { now = Date.now() } = {}) {
  const blocks = {}
  const changed = []
  const dropped = []
  for (const [slug, v] of Object.entries(base ?? {})) {
    if (!L2_SLUGS.includes(slug)) continue
    const live = existingIds(db, v.evidence)
    const evidence = (v.evidence ?? []).filter((n) => live.has(n))
    if (!evidence.length) { dropped.push({ slug, reason: 'evidence-gone' }); continue }
    if (evidence.length !== (v.evidence ?? []).length) {
      // RT-29 Q4：只 bump heat/version，**不动 updatedAt** —— 否则「只因证据被裁剪」就会重进 L3，
      // 把 l3.history.changedBlocks 污染成「其实没变内容」的块。
      blocks[slug] = {
        text: String(v.text),
        evidence,
        updatedAt: Number(v.updatedAt) || 0,
        heat: Number(v.heat ?? 0) + 1,
        version: Number(v.version ?? 1) + 1,
      }
      changed.push(slug)
      continue
    }
    blocks[slug] = { text: String(v.text), evidence: [...evidence], updatedAt: Number(v.updatedAt) || 0, heat: Number(v.heat) || 0, version: Number(v.version) || 1 }
  }
  return { blocks, changed, dropped }
}

/** L3 是否该重写：从未写过 / 距上次 ≥everyDays / 上次以来新增 L1 ≥newL1Threshold。 */
export function shouldRunL3({ db, cfg = {}, now = Date.now() } = {}) {
  const c = normalizeBlocksConfig({ enabled: true, l3: cfg }).l3
  if (c.enabled !== true) return { run: false, reason: 'disabled' }
  let lastAt = 0
  try { lastAt = Number(db.prepare("SELECT v FROM meta WHERE k='l3.lastAt'").get()?.v ?? 0) || 0 } catch { lastAt = 0 }
  if (!(lastAt > 0)) return { run: true, reason: 'first-run', lastAt, newL1: 0 }
  const elapsedDays = (Number(now) - lastAt) / DAY_MS
  if (elapsedDays >= c.everyDays) return { run: true, reason: 'elapsed', lastAt, elapsedDays, newL1: 0 }
  let newL1 = 0
  try { newL1 = Number(db.prepare("SELECT COUNT(*) c FROM memories WHERE created_at_epoch >= ? AND status='active'").get(lastAt)?.c ?? 0) || 0 } catch { newL1 = 0 }
  if (newL1 >= c.newL1Threshold) return { run: true, reason: 'new-l1', lastAt, newL1 }
  return { run: false, reason: 'not-due', lastAt, elapsedDays, newL1 }
}

/** 解析画像：只认 {"summary": "…"}；矛盾段与时间流水段整句丢掉；超长截断。 */
export function parseL3(raw, { maxChars = L3_MAX_CHARS } = {}) {
  let s = String(raw ?? '').replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
  const a = s.indexOf('{')
  const b = s.lastIndexOf('}')
  let obj = null
  if (a >= 0 && b > a) {
    try { obj = JSON.parse(s.slice(a, b + 1)) } catch { obj = null }
  }
  if (!obj || typeof obj !== 'object') return { ok: false, reason: 'parse' }
  const parts = String(obj.summary ?? '').replace(/\s+/g, ' ').split(L3_SENTENCE_RE).map((x) => x.trim()).filter(Boolean)
  const stable = parts.filter((x) => !CONFLICT_MARK_RE.test(x) && !L3_TRANSIENT_RE.test(x))
  let summary = stable.join('').trim()
  if (!summary) return { ok: false, reason: 'all-filtered' }
  if (charLen(summary) > maxChars) summary = clipChars(summary, maxChars)
  return { ok: true, summary }
}

/**
 * 拼 L2 模型输入，并返回**实际喂进模型的 id**。
 *
 * RT-30 W1（开闸前必改）：v3 超预算时 `shift()` 丢**最旧**的，游标却按整批 `maxId` 推 ⇒ 被丢掉的
 * 那批 L1 永远没有机会进块（实测 250 条积压：喂 83、游标推到 200、117 条被静默跨过）。
 * 现在：
 * 1) **保最旧、丢最新**（`pop()`）——游标只推到「真正喂过」的位置，剩下的下轮继续吃；
 * 2) 返回 `fedIds`，调用方用 `max(fedIds)` 推游标（`cursorNew` 与输入严格一致）；
 * 3) **至少喂 1 条**：第一条就超预算时把它的 text 截到预算内（否则游标永远不动 = 死循环）。
 */
export function buildL2InputWithFed({ fresh = [], blocks = {}, maxInputChars = 8000 } = {}) {
  const all = (Array.isArray(fresh) ? fresh : []).map((m) => ({
    id: Number(m.id), kind: String(m.kind ?? ''), text: String(m.text ?? ''), confidence: Number(m.confidence ?? 0.6),
  }))
  const blockList = L2_SLUGS.filter((s) => blocks[s]).map((slug) => ({ slug, text: blocks[slug].text, evidence: blocks[slug].evidence }))
  const payload = (items) => JSON.stringify({ new: items, blocks: blockList })
  const fed = []
  for (const item of all) {
    if (payload([...fed, item]).length <= maxInputChars) { fed.push(item); continue }
    if (!fed.length) {
      // 第一条就装不下：把它截短到预算内（至少喂 1 条，保证游标能前进）
      const itemText = [...item.text]
      let keep = itemText.length
      while (keep > 0 && payload([{ ...item, text: itemText.slice(0, keep).join('') }]).length > maxInputChars) keep -= 1
      fed.push({ ...item, text: keep > 0 ? itemText.slice(0, keep).join('') : '' })
    }
    break
  }
  return { text: payload(fed), fedIds: fed.map((m) => Number(m.id)) }
}

/** 兼容入口：只要拼好的字符串（老调用方/测试仍可用）。 */
export function buildL2Input(opts = {}) {
  return buildL2InputWithFed(opts).text
}

/**
 * 初始化/读取 L2 游标（RT-29 R2：守 L-10「不迁历史」）。
 *
 * - 没有 `l2.lastId` ⇒ 这是**第一次启用**：把游标钉在「本次输入之前」的位置——
 *   给了 legacy（当天新插的 L1）就取 `min(legacy)-1`，否则取 `MAX(memories.id)`；
 *   于是库里已有的历史 L1（生产 33 条 consolidate-v1）**不会**在首跑被一次全喂进 L2。
 * - 返回 `{cursor, bootstrapped}`；`bootstrapped=true` 会记进 `l2.lastRun` 供审计。
 */
export function ensureL2Cursor(db, { legacyIds = [] } = {}) {
  let raw = null
  try { raw = db.prepare("SELECT v FROM meta WHERE k='l2.lastId'").get()?.v } catch { raw = null }
  if (raw !== null && raw !== undefined && String(raw).trim() !== '') {
    const n = Number(raw)
    if (Number.isFinite(n) && n >= 0) return { cursor: n, bootstrapped: false, repaired: false }
    // RT-30（低优先 L3）：坏游标（`abc`/负数/NaN）原先 fail-open 到 0 ⇒ 会把全部历史再吃一遍；
    // 改成钉到 MAX(memories.id)（等价「不迁历史」），并记 cursorRepaired 让你看得见。
    let maxId = 0
    try { maxId = Number(db.prepare('SELECT COALESCE(MAX(id),0) AS m FROM memories').get()?.m ?? 0) || 0 } catch { maxId = 0 }
    try { db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('l2.lastId',?)").run(String(maxId)) } catch {}
    return { cursor: maxId, bootstrapped: false, repaired: true }
  }
  const ids = (Array.isArray(legacyIds) ? legacyIds : []).map(Number).filter((n) => Number.isInteger(n) && n > 0)
  let cursor = 0
  if (ids.length) cursor = Math.max(0, Math.min(...ids) - 1)
  else {
    try { cursor = Number(db.prepare('SELECT COALESCE(MAX(id),0) AS m FROM memories').get()?.m ?? 0) || 0 } catch { cursor = 0 }
  }
  try { db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('l2.lastId',?)").run(String(cursor)) } catch {}
  return { cursor, bootstrapped: true, repaired: false }
}

/** 游标之后还有多少条待巩固的 L1（RT-29 Q2：积压可观测） */
export function countPendingL1(db, cursor) {
  try {
    return Number(db.prepare(`SELECT COUNT(*) AS c FROM memories WHERE id > ? AND extractor_version='consolidate-v1' AND status='active'`)
      .get(Math.max(0, Number(cursor) || 0))?.c ?? 0) || 0
  } catch { return 0 }
}

/**
 * 从库里捞「游标之后」的 L1：`meta['l2.lastId']` + `extractor_version='consolidate-v1'`。
 *
 * RT-28 M2：v1 只吃「本次运行新插的 L1」——L2 调用失败一次，那批 L1 之后就永远没有机会进任何块
 * （evidence 里永远没有它们）。改成游标后，失败不推进游标，下一轮会把同一批重新捞出来。
 * `legacy`（调用方传的 newL1）保留兼容，与库取结果**并集去重**（测试可直接注入）。
 *
 * @returns {{fresh:Array<{id:number,kind:string,text:string,confidence:number}>,cursor:number,maxId:number}}
 *          `maxId` = 本批最大 id（推进游标用；空批等于 cursor）
 */
export function gatherFreshL1({ db, legacy = [], batch = 200 } = {}) {
  let cursor = 0
  try { cursor = Number(db.prepare("SELECT v FROM meta WHERE k='l2.lastId'").get()?.v ?? 0) || 0 } catch { cursor = 0 }
  const cap = Math.max(1, Number(batch) || 200)
  let rows = []
  try {
    rows = db.prepare(`SELECT id, kind, text, confidence FROM memories
      WHERE id > ? AND extractor_version='consolidate-v1' AND status='active'
      ORDER BY id ASC LIMIT ?`).all(Math.max(0, cursor), cap)
  } catch { rows = [] }
  const out = new Map()
  for (const r of rows) {
    const id = Number(r.id)
    if (!(id > 0)) continue
    out.set(id, { id, kind: String(r.kind ?? ''), text: String(r.text ?? ''), confidence: Number(r.confidence ?? 0.6) })
  }
  for (const m of Array.isArray(legacy) ? legacy : []) {
    const id = Number(m?.id)
    const text = String(m?.text ?? '').trim()
    if (!(id > 0) || !text || out.has(id)) continue
    out.set(id, { id, kind: String(m.kind ?? ''), text, confidence: Number(m.confidence ?? 0.6) })
  }
  const fresh = [...out.values()].sort((a, b) => a.id - b.id)
  return { fresh, cursor, maxId: fresh.length ? fresh[fresh.length - 1].id : cursor }
}

/**
 * L3 输入里的「变化块」：按**块自身 updatedAt** 与上次成功画像时间比，而不是「本次运行改了哪些」。
 *
 * RT-28 M1：v1 用「本次运行变更」当 feed ⇒ 第 2 天变的块，如果那天不满足画像触发条件，
 * 到第 5 天画像到期时它已经不在 changedSlugs 里了 —— 那次变化永远不会进画像。改成按时间戳判。
 */
export function collectL3Feed({ blocks = {}, lastAt = 0 } = {}) {
  const cut = Number(lastAt) || 0
  return L2_SLUGS.filter((slug) => blocks[slug]
    && Number(blocks[slug].updatedAt) > cut
    && !CONFLICT_MARK_RE.test(blocks[slug].text))
}

const detailOf = (list, cap = DETAIL_CAP) => (Array.isArray(list) ? list : []).slice(0, Math.max(1, cap))

/** l2.lastRun 的落地形状：基础计数 + 明细（M4，各最多 10 条）+ 游标（M2 可查） */
function withDetails(record, { rejected = [], dropped = [], conflicts = [] } = {}) {
  return {
    ...record,
    rejectedDetail: detailOf(rejected),
    droppedDetail: detailOf(dropped),
    conflictsDetail: detailOf(conflicts),
  }
}

/**
 * 跑一次 L2（+ 触发的 L3）。模型不可用/输出非 JSON 只记账不抛。
 *
 * 顺序（v2）：先判 L3 是否到期 → 再决定要不要调 L2（RT-28 低优先 L3：没有新 L1 但到期且块有变化时也要跑 L3）。
 *
 * @param {object} opts
 * @param {Array<{id:number,kind:string,text:string,confidence?:number}>} opts.newL1 兼容入口（与库内游标结果并集）
 * @returns {Promise<{ok:boolean,day:string,changed:string[],dropped:object[],conflicts:object[],rejected:object[],l3:object,reason?:string,cursor?:number}>}
 */
export async function runBlocks({ db, ctx, cfg: rawCfg, newL1 = [], now = Date.now(), log = null, sessionId = 'consolidate' } = {}) {
  const cfg = normalizeBlocksConfig(rawCfg)
  const day = dayKey(now)
  const empty = { ok: true, day, changed: [], dropped: [], conflicts: [], rejected: [], notes: [], cursor: 0, l3: { ran: false, reason: 'disabled' } }
  if (!cfg.enabled) return { ...empty, ok: false, reason: 'disabled' }

  const base = readBlocks(db)
  const pruned = pruneBlocks(db, base, { now })
  // RT-29 R2：首启先把游标钉在「本次输入之前」（不迁历史，L-10）
  const legacyIds = (Array.isArray(newL1) ? newL1 : []).map((m) => Number(m?.id)).filter((n) => Number.isInteger(n) && n > 0)
  const boot = ensureL2Cursor(db, { legacyIds })
  const gathered = gatherFreshL1({ db, legacy: newL1, batch: cfg.l1Batch })
  const fresh = gathered.fresh
  const l2Attempt = readAttempt(db, 'l2.attempt')
  // L3 到期判定放在「没有新 L1」早退之前（v2 低优先 L3）
  const l3Due = shouldRunL3({ db, cfg: cfg.l3, now })
  const preFeed = l3Due.run ? collectL3Feed({ blocks: pruned.blocks, lastAt: l3Due.lastAt }) : []
  const hasPruneChange = pruned.changed.length > 0 || pruned.dropped.length > 0
  // X3：上次 shrink 留下的 removed 还没被画像消费 ⇒ 即使没有新 L1 / 新块变化，也要把这轮 L3 放过去
  const pendingRemovedPre = l3Due.run ? readPendingRemoved(db) : []
  if (!fresh.length && !hasPruneChange && !preFeed.length && !pendingRemovedPre.length) {
    // 首启也要留痕（bootstrapped=true 可审计），否则「游标被初始化过」这件事查不到
    if (boot.bootstrapped || boot.repaired) {
      recordLastRun(db, withDetails({
        at: Number(now), day, ok: true, reason: boot.repaired ? 'cursor-repaired' : 'bootstrap', changed: 0, dropped: 0, conflicts: 0, rejected: 0,
        ops: 0, noOps: false, pending: countPendingL1(db, gathered.cursor), cursor: gathered.cursor,
        fed: 0, batch: 0, stuck: readStuck(db), attempt: l2Attempt, bootstrapped: true,
        ...(boot.repaired ? { cursorRepaired: true } : {}),
      }, {}))
    }
    return { ...empty, cursor: gathered.cursor, bootstrapped: boot.bootstrapped, skipped: 'no-input', l3: { ran: false, reason: 'no-input' } }
  }

  let applied = { blocks: pruned.blocks, changed: [], dropped: [], conflicts: [], rejected: [], notes: [] }
  let didL2 = false
  let opsCount = 0
  let skippedEntries = 0
  let fedIds = []
  let l2Reason = null
  if (fresh.length) {
    // W1：保最旧丢最新 + 回 fedIds；游标只推到「真正喂过」的位置
    const built = buildL2InputWithFed({ fresh, blocks: pruned.blocks, maxInputChars: cfg.maxInputChars })
    const input = built.text
    fedIds = built.fedIds
    // M3 + RT-31 X1：本次输入域 = **实际喂进模型的 fedIds** ∪ 现有块已有的 evidence。
    // 用 fresh（本批取出）会让「取出但被截断没喂」的 id 也能落成 evidence —— 模型顺着编号编就命中，
    // 而 prune/existingIds 只保证 active，不保证「模型真见过」。
    const allowedIds = new Set([
      ...fedIds.map((m) => Number(m)),
      ...Object.values(pruned.blocks).flatMap((b) => (Array.isArray(b.evidence) ? b.evidence : [])),
    ])
    const parsed = await callModelJson({
      ctx, text: input, system: L2_SYSTEM_PROMPT, sessionId,
      purpose: 'memory-blocks', kind: 'memory-consolidate',
      config: { timeoutMs: cfg.timeoutMs }, log, db,
      // requestId 用**输入内容**的摘要：块集合一变输入就变，用「当天+L1 id 列表」会撞 operations 账本
      // 的 E_OPERATION_CONFLICT（RT-28 低优先 L1 抓到的就是这条早退，导致幂等测试没测到真路径）
      requestId: `l2:${day}:${payloadDigest({ input }).slice(0, 16)}:${l2Attempt}`,
      now, maxInputChars: cfg.maxInputChars, maxOutputChars: 8000, maxTokens: cfg.maxTokens,
      parse: parseBlockOps, logTag: '主题块',
      describe: (p) => `ops=${p.ops.length}`,
    })
    if (!parsed || parsed.ok !== true) {
      l2Reason = String(parsed?.reason ?? 'parse')
      // M2 + RT-29 R1：**失败不推进游标**，下次同批 L1 还会被捞出来；
      // 同时 bump 尝试序号，下一次是新的 requestId（否则会重放上次的坏结果 / 撞 failed_unknown）
      bumpAttempt(db, 'l2.attempt')
      const stuckFail = readStuck(db) + 1
      writeStuck(db, stuckFail)
      stuckAlertOnce(db, stuckFail, { cursor: gathered.cursor, pending: countPendingL1(db, gathered.cursor), log })
      const stuckAlertFail = stuckFail >= 5
      recordLastRun(db, withDetails({
        at: Number(now), day, ok: false, reason: l2Reason, changed: 0, dropped: 0, conflicts: 0, rejected: 0,
        ops: 0, noOps: false, pending: countPendingL1(db, gathered.cursor), cursor: gathered.cursor,
        fed: fedIds.length, batch: fresh.length, droppedEntries: Number(parsed?.skipped ?? 0),
        stuck: stuckFail, ...(stuckAlertFail ? { stuckAlert: true } : {}),
        attempt: l2Attempt, bootstrapped: boot.bootstrapped,
        ...(boot.repaired ? { cursorRepaired: true } : {}),
      }, {}))
      try { log?.warn?.(`主题块跳过：${l2Reason}（游标停在 ${gathered.cursor}，第 ${stuckFail} 次重试）`) } catch {}
      return { ...empty, ok: false, reason: l2Reason, cursor: gathered.cursor, bootstrapped: boot.bootstrapped, fed: fedIds.length, batch: fresh.length, stuck: stuckFail, ...(stuckAlertFail ? { stuckAlert: true } : {}), pending: countPendingL1(db, gathered.cursor), l3: { ran: false, reason: 'l2-failed' } }
    }
    didL2 = true
    opsCount = parsed.ops.length
    skippedEntries = Number(parsed.skipped ?? 0)
    const out = applyBlockOps({ db, ops: parsed.ops, base: pruned.blocks, now, maxChars: cfg.maxChars, allowedIds })
    applied = {
      blocks: out.blocks,
      changed: out.changed,
      dropped: [...pruned.dropped, ...out.dropped],
      conflicts: out.conflicts,
      rejected: out.rejected,
      notes: out.notes,
    }
  }

  // 真正的变更集：与跑之前的库内容逐块比（没变就不写，幂等）
  const writes = []
  const changedFinal = []
  for (const slug of L2_SLUGS) {
    const v = applied.blocks[slug]
    const prev = base[slug]
    if (!v) {
      if (prev) writes.push({ slug, remove: true })
      continue
    }
    if (!prev || JSON.stringify(prev) !== JSON.stringify(v)) {
      writes.push({ slug, value: v })
      changedFinal.push(slug)
    }
  }
  // 退场数按「库里的块真的没了」算（prune 与 merge/drop 都汇总到 remove 上，不重复计数）
  const droppedFinal = writes.filter((w) => w.remove).length
  const removedFinal = writes.filter((w) => w.remove).map((w) => w.slug)
  // RT-29 R1 + RT-30 W2：**按 op 计数**判 all-rejected（原来用 changedFinal===0，会把
  // 「原样回写 + drop 一个不存在的块」也误判成全被拒 ⇒ 游标卡住每天重试）。
  const allRejected = didL2 && opsCount > 0 && (opsCount - applied.rejected.length) <= 0
  if (allRejected) bumpAttempt(db, 'l2.attempt')
  // W1：游标只推到「真正喂进模型」的最大 id（不再用整批 maxId，否则截断掉的那批被永久跨过）
  const fedMax = fedIds.length ? Math.max(...fedIds) : gathered.cursor
  const cursorNew = didL2 && !allRejected ? Math.max(gathered.cursor, fedMax) : gathered.cursor
  const cursorAdvanced = cursorNew > gathered.cursor
  // W3：同一位置连续失败/全拒的计数；一旦前进就清零；≥5 只告警一次，不自动放弃
  let stuck = readStuck(db)
  if (cursorAdvanced) { stuck = 0; writeStuck(db, 0); writeStuckWarned(db, 0) }
  else if (allRejected) { stuck = readStuck(db) + 1; writeStuck(db, stuck) }
  const stuckAlert = stuck >= 5
  if (allRejected) stuckAlertOnce(db, stuck, { cursor: cursorNew, pending: countPendingL1(db, cursorNew), log })
  const noOps = Boolean(didL2 && opsCount === 0 && changedFinal.length === 0)
  if (didL2 || writes.length) {
    await writeTx(db, (d) => {
      for (const w of writes) {
        if (w.remove) d.prepare('DELETE FROM meta WHERE k=?').run(`l2.${w.slug}`)
        else d.prepare('INSERT OR REPLACE INTO meta(k,v) VALUES(?,?)').run(`l2.${w.slug}`, JSON.stringify(w.value))
      }
      // M2：只在「块写成功」这一刻推进游标（与 l3.lastAt 同一纪律）
      if (didL2 && !allRejected && cursorNew > gathered.cursor) {
        d.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('l2.lastId',?)").run(String(cursorNew))
      }
      recordLastRun(d, withDetails(
        {
          at: Number(now), day, ok: true,
          reason: allRejected ? 'all-rejected' : (didL2 ? null : 'prune-only'),
          changed: changedFinal.length, dropped: droppedFinal,
          conflicts: applied.conflicts.length, rejected: applied.rejected.length,
          ops: didL2 ? opsCount : 0, noOps,
          fed: fedIds.length, batch: fresh.length, droppedEntries: skippedEntries,
          stuck, ...(stuckAlert ? { stuckAlert: true } : {}),
          pending: countPendingL1(d, cursorNew),
          cursor: cursorNew, attempt: l2Attempt, bootstrapped: boot.bootstrapped,
          ...(boot.repaired ? { cursorRepaired: true } : {}),
        },
        { rejected: applied.rejected, dropped: [...pruned.dropped, ...applied.dropped], conflicts: applied.conflicts },
      ))
    })
  }
  if (changedFinal.length || didL2) {
    try { log?.info?.(`主题块：fed=${fedIds.length}/${fresh.length} changed=${changedFinal.length}(${changedFinal.join(',')}) dropped=${droppedFinal} conflicts=${applied.conflicts.length} rejected=${applied.rejected.length} ops=${opsCount} cursor=${cursorNew}${allRejected ? '（all-rejected：游标未推进）' : ''}`) } catch {}
  }

  // 低优先 L2：块退场（drop / prune 到 0）也要给画像一个信号
  const l3 = await runL3({ db, ctx, cfg: cfg.l3, blocks: applied.blocks, now, log, sessionId, removed: removedFinal })
  return {
    ok: true, day, changed: changedFinal, dropped: applied.dropped, conflicts: applied.conflicts, rejected: applied.rejected, notes: applied.notes,
    cursor: cursorNew, ops: didL2 ? opsCount : 0, noOps, bootstrapped: boot.bootstrapped,
    fed: fedIds.length, batch: fresh.length, droppedEntries: skippedEntries,
    stuck, ...(stuckAlert ? { stuckAlert: true } : {}), removed: removedFinal,
    pending: countPendingL1(db, cursorNew), allRejected, l3,
  }
}

/** X3（S5c-v2）：shrink 时被「消费掉」的 removed 信号先暂存，下次 L3 再试；成功才清空 */
const PENDING_REMOVED_KEY = 'l3.pendingRemoved'
const PENDING_REMOVED_MAX = 5
function readPendingRemoved(db) {
  try {
    const raw = db.prepare('SELECT v FROM meta WHERE k=?').get(PENDING_REMOVED_KEY)?.v
    const arr = JSON.parse(String(raw ?? '[]'))
    return Array.isArray(arr) ? arr.map(String).filter((s) => L2_SLUGS.includes(s)) : []
  } catch { return [] }
}
function writePendingRemoved(db, slugs) {
  const list = [...new Set((Array.isArray(slugs) ? slugs : []).map(String).filter((s) => L2_SLUGS.includes(s)))].slice(0, PENDING_REMOVED_MAX)
  try {
    if (!list.length) db.prepare('DELETE FROM meta WHERE k=?').run(PENDING_REMOVED_KEY)
    else db.prepare('INSERT OR REPLACE INTO meta(k,v) VALUES(?,?)').run(PENDING_REMOVED_KEY, JSON.stringify(list))
  } catch {}
  return list
}

/** S5c W8：画像每次尝试的账本（含 shrink 拒写），便于审计「为什么画像没变」 */
function recordL3Run(db, value) {
  try { db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('l3.lastRun',?)").run(JSON.stringify(value)) } catch {}
}

function recordLastRun(db, value) {
  db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('l2.lastRun',?)").run(JSON.stringify(value))
}

/**
 * L2 → L3：喂「上次成功画像以来变化的块」+ **当前画像**（RT-28 M1）。
 *
 * 只喂变化块会让画像越用越窄：非到期日发生的变化，到到期那天已经不在「本次运行变更」里了。
 * 现在 feed 用块时间戳判定，且入参带上 profiles 现有 summary，prompt 要求「未变化内容必须保留」。
 * 矛盾块不进画像；写 profiles + l3.history；失败不推进 l3.lastAt（下次重试）。
 */
async function runL3({ db, ctx, cfg, blocks, removed = [], now = Date.now(), log = null, sessionId = 'consolidate' } = {}) {
  const due = shouldRunL3({ db, cfg, now })
  if (!due.run) return { ran: false, reason: due.reason, newL1: due.newL1 ?? 0 }
  const feed = collectL3Feed({ blocks, lastAt: due.lastAt })
  // X3：上次 shrink 没吃掉的 removed 信号并进本次入参（去重、≤5）
  const pendingRemoved = readPendingRemoved(db)
  const removedList = [...new Set([
    ...(Array.isArray(removed) ? removed : []).filter((slug) => L2_SLUGS.includes(slug)),
    ...pendingRemoved,
  ])].slice(0, PENDING_REMOVED_MAX)
  // RT-31 L2：块全退场时 feed 必然是空的，但「某个主题整块没了」正是画像必须知道的信号 ⇒ 仍要跑
  if (!feed.length && !removedList.length) return { ran: false, reason: 'no-changed-blocks' }
  let current = ''
  try { current = String(db.prepare("SELECT summary FROM profiles WHERE speaker_id='owner'").get()?.summary ?? '') } catch { current = '' }
  const input = JSON.stringify({
    blocks: feed.map((slug) => ({ slug, text: blocks[slug].text, evidence: blocks[slug].evidence })),
    current,
    // 低优先 L2 / RT-31 L2：本次退场的块（「某个主题整块没了」画像要知道）
    removed: removedList,
  })
  const l3Attempt = readAttempt(db, 'l3.attempt')
  const parsed = await callModelJson({
    ctx, text: input, system: L3_SYSTEM_PROMPT, sessionId,
    purpose: 'memory-profile', kind: 'memory-consolidate',
    config: { timeoutMs: cfg.timeoutMs }, log, db,
    requestId: `l3:${dayKey(now)}:${payloadDigest({ input }).slice(0, 16)}:${l3Attempt}`,
    now, maxInputChars: cfg.maxInputChars, maxOutputChars: 2000, maxTokens: cfg.maxTokens,
    parse: (raw) => parseL3(raw, { maxChars: cfg.maxChars }), logTag: '画像',
    describe: (p) => `${charLen(p.summary)} 字 blocks=${feed.join(',')} current=${charLen(current)} 字`,
  })
  if (!parsed || parsed.ok !== true) {
    bumpAttempt(db, 'l3.attempt')
    // X3：这次没成功 ⇒ removed 不许丢，留给下次（与 shrink 同一条纪律）
    if (removedList.length) writePendingRemoved(db, [...removedList, ...pendingRemoved])
    recordL3Run(db, { at: Number(now), ok: false, reason: String(parsed?.reason ?? 'parse'), chars: 0, currentChars: charLen(current), removed: removedList, pendingRemoved: readPendingRemoved(db) })
    try { log?.warn?.(`画像跳过：${parsed?.reason ?? 'parse'}`) } catch {}
    return { ran: true, ok: false, reason: String(parsed?.reason ?? 'parse') }
  }
  const newChars = charLen(parsed.summary)
  const curChars = charLen(current)
  // W8（RT-32 遗留）：removed-only 触发的重写可能把整篇画像写短（feed 空时模型只看得到 removed）。
  // 下界：新画像 < 60% 旧画像 ⇒ **保留旧画像**，只记账（l3.lastRun.rejected='shrink' + history 记 removed）。
  const removedOnly = feed.length === 0
  const shrink = removedOnly && curChars > 0 && newChars < 0.6 * curChars
  await writeTx(db, (d) => {
    d.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('l3.lastAt',?)").run(String(Number(now)))
    if (!shrink) {
      d.prepare('INSERT INTO profiles(speaker_id,summary,updated_at) VALUES(?,?,?) ON CONFLICT(speaker_id) DO UPDATE SET summary=excluded.summary, updated_at=excluded.updated_at')
        .run('owner', parsed.summary, Number(now))
    }
    let history = []
    try {
      const cur = JSON.parse(String(d.prepare("SELECT v FROM meta WHERE k='l3.history'").get()?.v ?? '[]'))
      if (Array.isArray(cur)) history = cur
    } catch { history = [] }
    // W8：history 条目补记 removed；shrink 时记的是**保留下来**的 current
    history.push({
      at: Number(now),
      summary: shrink ? current : parsed.summary,
      changedBlocks: [...feed],
      ...(removedList.length ? { removed: [...removedList] } : {}),
      ...(shrink ? { rejected: 'shrink' } : {}),
    })
    d.prepare('INSERT OR REPLACE INTO meta(k,v) VALUES(?,?)').run('l3.history', JSON.stringify(history.slice(-Math.max(1, cfg.historyLimit))))
    // X3：shrink ⇒ 这次没真正处理 removed，暂存给下次；成功非 shrink ⇒ 信号已消费，清空
    if (shrink) writePendingRemoved(d, [...removedList, ...pendingRemoved])
    else writePendingRemoved(d, [])
  })
  const pendingAfter = readPendingRemoved(db)
  recordL3Run(db, {
    at: Number(now), ok: true, reason: shrink ? 'shrink' : null,
    pendingRemoved: pendingAfter,
    // W8：卡面要求 `l3.lastRun.rejected='shrink'` 可查（reason 保留人类可读原因）
    ...(shrink ? { rejected: 'shrink' } : {}),
    chars: shrink ? curChars : newChars, newChars, currentChars: curChars,
    removed: removedList, changedBlocks: [...feed],
  })
  if (shrink) {
    try { log?.warn?.(`画像重写偏短（${newChars} < 60% × ${curChars}）⇒ 保留旧画像，仅记账`) } catch {}
  }
  return {
    ran: true, ok: true, chars: shrink ? curChars : newChars,
    changedBlocks: feed, currentChars: curChars, removed: removedList, pendingRemoved: pendingAfter,
    ...(shrink ? { rejected: 'shrink', kept: 'current' } : {}),
  }
}
