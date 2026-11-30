/**
 * P1-D（2026-11-29）：**她自己的行在渲染层统一成第一人称**（与摘要同一口径）。
 *
 * 背景：P1-A″/P1-C 只改了摘要（`dy-digest` / 共享摘要 / 自我近况）四处；她还能从另外 8 个
 * 「生产可见路径」读到第三人称的自己：
 *   ① `【相关原话】`（`buildQuotesBlock`）
 *   ② `【相关思考】`（`buildThoughtsBlock`）
 *   ③ `【出处上下文】`（`buildProvenanceBlock`，两条渲染分支：正文行 / `（同 RAG 第 N 条）`）
 *   ④ `dy_archive_read` 的 dialog 档（`readArchive`）
 *   ⑤ `dy_archive_research` 的命中行（`searchArchive`）
 *   ⑥ `dy_archive_research` 的上下文窗口（`hitWindow`）
 *   ⑦ 日结摘录（`buildDigestText`）
 *   ⑧ 日结整链路（`dailyConsolidate` → 真的喂给模型的那段 text）
 *
 * 本文件钉的口径（主人裁定：与摘要一致）：
 * - `self` 行 → `我(self:xxxxxxxx)`；`self-thought` 行 → `我·想(self:xxxxxxxx)`
 * - owner / 群友 / legacy 行**一个字不动**
 * - 拿不到 `selfId`（没给 / 空串 / `self:unknown`）→ **退化回 `汐` / `汐·想` / `汐的思考`**，
 *   **不丢行、不输出半句 `我(`**
 *
 * 隔离：全部临时目录（`/tmp/dy-p1d-*`），不打开生产库、不写生产路径。
 * 合成标识：`SELF_UUID` 是编的，仓库里不出现真实 self uuid。
 */
import assert from 'node:assert'
import { rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const BASE = '/tmp/dy-p1d-' + process.pid
process.env.DY_MEMORY_DIR = BASE
rmSync(BASE, { recursive: true, force: true })

const { openDb } = await import('../lib/store/db.js')
const { RawArchive } = await import('../lib/ingest/archive.js')
const { bigrams } = await import('../lib/store/fts.js')
const { dayOf } = await import('../lib/adapter/timefmt.js')
const { buildQuotesBlock, QUOTES_BUDGET } = await import('../lib/inject/quotes.js')
const { buildThoughtsBlock, buildProvenanceBlock } = await import('../lib/inject/context-blocks.js')
const { readArchive, searchArchive, speakerLabel } = await import('../lib/archive/tools.js')
const { buildDigestText, gatherWindow, dailyConsolidate } = await import('../lib/consolidate/daily.js')

const HOME = '/sdcard/DSHA/生活/数据/home'
// 合成人格标识（短标识 = uuid 前 8 位）；真实值不落仓库
const SELF_UUID = 'a1b2c3d4-0000-4000-8000-000000000000'
const SELF_ID = `self:${SELF_UUID}`
const SHORT = 'self:a1b2c3d4'
const ME = `我(${SHORT})`
const ME_THOUGHT = `我·想(${SHORT})`
const day = dayOf(Date.now())
const T0 = Date.parse(`${day}T09:00:00+08:00`)
if (!Number.isFinite(T0)) throw new Error(`day 解析失败：${day}`)

const { db } = openDb(BASE)
new RawArchive({
  db,
  dir: join(BASE, 'raw'),
  cwdPrefixes: [],
  log: { info() {}, warn() {} },
})

const COLS = new Set(db.prepare('PRAGMA table_info(raw_meta)').all().map((c) => String(c.name)))
let line = 0
/** 造一行 raw_meta（同时进 FTS，`searchArchive` 才检得到） */
const put = (cwd, role, text, { person = '', file = 'p1d/home.md', atDelta = 0 } = {}) => {
  line += 1
  const at = T0 + line * 1000 + atDelta
  const rec = {
    day, file, line_no: line, seq: line, role,
    speaker: role === 'user' ? 'user' : '',
    channel: 'qq', tombstone: 0, chars: text.length, raw_text: text,
    at, extra: '{}', cwd,
  }
  if (COLS.has('person_id')) rec.person_id = person
  if (COLS.has('thread_id')) rec.thread_id = ''
  if (COLS.has('speaker_id')) rec.speaker_id = ''
  const names = Object.keys(rec)
  const id = Number(db.prepare(`INSERT INTO raw_meta(${names.join(',')}) VALUES(${names.map(() => '?').join(',')})`)
    .run(...names.map((n) => rec[n])).lastInsertRowid)
  db.prepare('INSERT INTO raw_fts(rowid,text) VALUES(?,?)').run(id, bigrams(text))
  return { id, lineNo: line, at, file }
}

// ── 夹具：4 行对白（主人 / 她 / 她 / 主人）+ 1 行她的思考，全在 home 同一文件 ──
const S_OWNER_1 = '主人说的话-Mq1v-今晚吃鱼'
const S_SELF_1 = '她说的话-Kd7x-想吃烤鱼'
const S_THOUGHT = '她想的-Nc9t-他今天好像有点累'
const S_SELF_2 = '她说的话2-Bx3w-那就去吃'
const S_OWNER_2 = '主人说的话2-Zp5y-好'
const ROW_OWNER_1 = put(HOME, 'user', S_OWNER_1, { person: 'person:owner' })
const ROW_SELF_1 = put(HOME, 'self', S_SELF_1)
const ROW_THOUGHT = put(HOME, 'self-thought', S_THOUGHT)
const ROW_SELF_2 = put(HOME, 'self', S_SELF_2)
const ROW_OWNER_2 = put(HOME, 'user', S_OWNER_2, { person: 'person:owner' })

const results = {}
const check = (name, fn) => {
  const r = fn()
  results[name] = r
  return r
}

// ── ⓪ 纯函数自检：两种角色各给什么标签，owner 不动 ────────────────────────────
await check('⓪ label', async () => {
  assert.equal(speakerLabel({ role: 'self' }, { selfId: SELF_ID }), ME)
  assert.equal(speakerLabel({ role: 'self-thought' }, { selfId: SELF_ID }), ME_THOUGHT)
  assert.equal(speakerLabel({ role: 'self' }, {}), '汐', '拿不到 selfId → 退化回汐')
  assert.equal(speakerLabel({ role: 'self-thought' }, {}), '汐·想', '拿不到 selfId → 退化回汐·想')
  assert.equal(
    speakerLabel({ role: 'user', person_id: 'person:owner' }, { selfId: SELF_ID }), '主人',
    'owner 行一个字不动（也不许带上 her 的标识）',
  )
})

// ── ① 【相关原话】：她自己那句 → `我(self:xxxxxxxx)` ─────────────────────────
await check('① 相关原话', async () => {
  const now = T0 + 3600000 // 1h 之后：避开「当前消息回声」过滤
  const withId = buildQuotesBlock(db, { cwd: HOME, query: '她说的话', now, selfId: SELF_ID })
  const without = buildQuotesBlock(db, { cwd: HOME, query: '她说的话', now })
  assert.ok(withId.block.includes(`[${ME}] ${S_SELF_1}`), `quotes 应含「[${ME}] …」，实际：\n${withId.block}`)
  assert.ok(withId.block.includes('[主人] 主人说的话-Mq1v-今晚吃鱼'), `owner 行必须保持原样，实际：\n${withId.block}`)
  assert.ok(!withId.block.includes('汐'), `带 selfId 时不得再出现第三人称「汐」，实际：\n${withId.block}`)
  assert.ok(without.block.includes('[汐]'), `退化路径必须仍是「[汐]」，实际：\n${without.block}`)
  assert.ok(!without.block.includes('我('), `退化路径不得出现半句「我(」，实际：\n${without.block}`)
  const n = (b) => b.split('\n').filter((l) => l.startsWith('- ')).length
  assert.equal(n(withId.block), n(without.block), '只换标签，不增删行')
  return { withId: withId.block, without: without.block }
})

// ── ② 【相关思考】：她的想法 → `我·想(self:xxxxxxxx)` ────────────────────────
await check('② 相关思考', async () => {
  const hits = [{ source_ts: ROW_SELF_1.at }]
  const withId = buildThoughtsBlock(db, { cwd: HOME, hits, selfId: SELF_ID })
  const without = buildThoughtsBlock(db, { cwd: HOME, hits })
  assert.ok(withId.block.includes(`[${ME_THOUGHT}] ${S_THOUGHT}`), `thoughts 应含「[${ME_THOUGHT}]」，实际：\n${withId.block}`)
  assert.ok(!withId.block.includes('汐'), `带 selfId 时不得再出现「汐」，实际：\n${withId.block}`)
  assert.ok(without.block.includes(`[汐·想] ${S_THOUGHT}`), `退化路径必须是「[汐·想]」，实际：\n${without.block}`)
  assert.ok(!without.block.includes('我('), `退化路径不得出现「我(」，实际：\n${without.block}`)
  assert.equal(withId.count, without.count, '退化不丢行')
  return { withId: withId.block, without: without.block }
})

// ── ③ 【出处上下文】两条渲染分支（正文行 / 「同 RAG 第 N 条」）────────────────
await check('③ 出处上下文', async () => {
  const hits = [{ id: 1, kind: 'episode', text: S_SELF_1, source_msg_id: '', source_ts: ROW_SELF_1.at }]
  const persona = {}
  // ragRows 指到「第 4 行」⇒ 非锚点行走 dupOf 分支（`:278`），锚点行与其它行走正文分支（`:279`）
  const ragRows = [{ file: ROW_SELF_2.file, lineNo: ROW_SELF_2.lineNo, text: S_SELF_2 }]
  const withId = buildProvenanceBlock(db, { cwd: HOME, hits, persona, ragRows, selfId: SELF_ID })
  const without = buildProvenanceBlock(db, { cwd: HOME, hits, persona, ragRows })
  assert.ok(withId.block.includes(`[${ME}] ${S_SELF_1}`), `锚点正文行应含「[${ME}]」，实际：\n${withId.block}`)
  assert.ok(withId.block.includes(`[${ME}]（同 RAG 第 1 条）`), `dupOf 分支也应含「[${ME}]」，实际：\n${withId.block}`)
  assert.ok(withId.block.includes('[主人] 主人说的话-Mq1v-今晚吃鱼'), `owner 行必须保持原样，实际：\n${withId.block}`)
  assert.ok(!withId.block.includes('汐'), `带 selfId 时不得再出现「汐」，实际：\n${withId.block}`)
  assert.ok(without.block.includes('[汐]'), `退化路径必须是「[汐]」，实际：\n${without.block}`)
  assert.ok(!without.block.includes('我('), `退化路径不得出现「我(」，实际：\n${without.block}`)
  assert.equal(withId.count, without.count, '退化不丢行')
  return { withId: withId.block, without: without.block }
})

// ── ④ dy_archive_read：dialog 档 + reasoning 档 ─────────────────────────────
await check('④ 档案读取', async () => {
  const withId = readArchive(db, { kind: 'dialog', cwd: HOME, limit: 40, selfId: SELF_ID })
  const without = readArchive(db, { kind: 'dialog', cwd: HOME, limit: 40 })
  assert.ok(withId.text.includes(`[${ME}] ${S_SELF_1}`), `archive_read 应含「[${ME}]」，实际：\n${withId.text}`)
  assert.ok(withId.text.includes('[主人] 主人说的话-Mq1v-今晚吃鱼'), `owner 行必须保持原样，实际：\n${withId.text}`)
  assert.ok(!withId.text.includes('[汐]'), `带 selfId 时不得再出现「[汐]」，实际：\n${withId.text}`)
  assert.ok(without.text.includes(`[汐] ${S_SELF_1}`), `退化路径必须是「[汐]」，实际：\n${without.text}`)
  assert.ok(!without.text.includes('我('), `退化路径不得出现「我(」，实际：\n${without.text}`)
  assert.equal(withId.count, without.count, '退化不丢行')
  // reasoning 档（她的思考）
  const r1 = readArchive(db, { kind: 'reasoning', cwd: HOME, limit: 40, selfId: SELF_ID })
  const r0 = readArchive(db, { kind: 'reasoning', cwd: HOME, limit: 40 })
  assert.ok(r1.text.includes(`[${ME_THOUGHT}] ${S_THOUGHT}`), `reasoning 档应含「[${ME_THOUGHT}]」，实际：\n${r1.text}`)
  assert.ok(r0.text.includes('[汐·想]'), `reasoning 退化路径必须是「[汐·想]」，实际：\n${r0.text}`)
  return { withId: withId.text, without: without.text, reasoning: r1.text }
})

// ── ⑤⑥ dy_archive_research：命中行 + 上下文窗口（hitWindow 是另一条 SQL）────
await check('⑤⑥ 档案检索', async () => {
  const withId = searchArchive(db, { question: '她说的话', cwd: HOME, limit: 400, selfId: SELF_ID })
  const without = searchArchive(db, { question: '她说的话', cwd: HOME, limit: 400 })
  assert.ok(withId.count >= 1, `检索必须有命中，实际：${JSON.stringify(withId)}`)
  assert.ok(withId.text.includes(`[${ME}]`), `命中行应含「[${ME}]」，实际：\n${withId.text}`)
  assert.ok(!withId.text.includes('[汐]'), `带 selfId 时不得再出现「[汐]」，实际：\n${withId.text}`)
  assert.ok(without.text.includes('[汐]'), `退化路径必须是「[汐]」，实际：\n${without.text}`)
  assert.ok(!without.text.includes('我('), `退化路径不得出现「我(」，实际：\n${without.text}`)
  // 上下文窗口：同一份 selfId 必须传进 hitWindow（漏传 = 「命中在第一人称、上下文又变回汐」）
  const ctxWith = searchArchive(db, { question: S_SELF_1, cwd: HOME, limit: 400, withContext: true, selfId: SELF_ID, persona: {} })
  const ctxWithout = searchArchive(db, { question: S_SELF_1, cwd: HOME, limit: 400, withContext: true, persona: {} })
  assert.ok(ctxWith.text.includes(`[${ME}]`), `上下文窗口应含「[${ME}]」，实际：\n${ctxWith.text}`)
  assert.ok(!ctxWith.text.includes('[汐]'), `上下文窗口带 selfId 时不得再出现「[汐]」，实际：\n${ctxWith.text}`)
  assert.ok(ctxWithout.text.includes('[汐]'), `上下文窗口退化路径必须是「[汐]」，实际：\n${ctxWithout.text}`)
  return { withId: withId.text, without: without.text, ctxWith: ctxWith.text, ctxWithout: ctxWithout.text }
})

// ── ⑦ 日结摘录：`buildDigestText` 两行（说出口 / 心里想的）───────────────────
await check('⑦ 日结摘录', async () => {
  const rows = [
    { role: 'user', text: S_OWNER_1, speaker: '' },
    { role: 'self', text: S_SELF_1, speaker: '' },
    { role: 'self-thought', text: S_THOUGHT, speaker: '' },
  ]
  const withId = buildDigestText(rows, 12000, { selfId: SELF_ID })
  const without = buildDigestText(rows, 12000)
  assert.ok(withId.includes(`#2 [${ME}] ${S_SELF_1}`), `日结摘录应含「#2 [${ME}]」，实际：\n${withId}`)
  assert.ok(withId.includes(`#3 [${ME_THOUGHT}] ${S_THOUGHT}`), `日结摘录应含「#3 [${ME_THOUGHT}]」，实际：\n${withId}`)
  assert.ok(withId.includes(`#1 [主人] ${S_OWNER_1}`), `owner 行必须保持原样，实际：\n${withId}`)
  assert.ok(!withId.includes('汐'), `带 selfId 时不得再出现「汐」，实际：\n${withId}`)
  assert.ok(without.includes(`#2 [汐] ${S_SELF_1}`), `退化必须是「[汐]」，实际：\n${without}`)
  assert.ok(without.includes(`#3 [汐的思考] ${S_THOUGHT}`), `退化必须是「[汐的思考]」（既有断言钉住这个字面），实际：\n${without}`)
  assert.ok(!without.includes('我('), `退化路径不得出现「我(」，实际：\n${without}`)
  assert.equal(withId.split('\n').length, without.split('\n').length, '退化不丢行')
  assert.deepEqual(buildDigestText(rows, 12000, { selfId: 'self:unknown' }), without, 'self:unknown 与「没给」同一条退化路径')
  return { withId, without }
})

// ── ⑧ 日结整链路：真的喂给模型的那段 text 就是第一人称 ───────────────────────
/** 假模型：记录收到的 user 文本（日结按 system 提示词分派） */
const fakeCtx = () => {
  const calls = []
  const llm = {
    prepareCall: async () => ({
      config: {},
      stream: async function* (args) {
        const system = String(args?.system ?? '')
        const text = String(args?.messages?.[0]?.content?.[0]?.text ?? '')
        calls.push({ system, text })
        yield { type: 'text-delta', text: system.includes('长期记忆归纳器') ? '{"facts":[]}' : '{}' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }),
  }
  return {
    calls,
    ctx: {
      get: (name) => (name === 'llm' ? llm
        : name === 'agentDefaultModel' ? { currentSelection: () => ({ provider: 'mock', model: 'mock' }) }
          : null),
    },
  }
}

await check('⑧ 日结整链路', async () => {
  const now = T0 + 60 * 60 * 1000 // 窗口内（默认 24h）
  const rows = [
    put(HOME, 'user', '傍晚垫场的话-Ut2', { person: 'person:owner' }),
    put(HOME, 'self', S_SELF_1),
    put(HOME, 'self-thought', S_THOUGHT),
    put(HOME, 'user', '夜里垫场的话-Vy4', { person: 'person:owner' }),
    put(HOME, 'self', S_SELF_2),
  ].length
  assert.ok(rows >= 5)
  const a = fakeCtx()
  const r1 = await dailyConsolidate({
    db, ctx: a.ctx, cfg: { enabled: true, dryRun: true }, now, log: null, selfId: SELF_ID,
  })
  assert.equal(r1.ok, true, 'ERR=' + JSON.stringify(r1.reason ?? ''))
  const fed = String(a.calls[0]?.text ?? '')
  assert.ok(fed.includes(`[${ME}] ${S_SELF_1}`), `喂给模型的摘录必须含「[${ME}]」，实际：\n${fed}`)
  assert.ok(fed.includes(`[${ME_THOUGHT}] ${S_THOUGHT}`), `喂给模型的摘录必须含「[${ME_THOUGHT}]」，实际：\n${fed}`)
  assert.ok(!fed.includes('汐'), `带 selfId 时喂给模型的摘录不得再出现「汐」，实际：\n${fed}`)
  const b = fakeCtx()
  const r0 = await dailyConsolidate({
    db, ctx: b.ctx, cfg: { enabled: true, dryRun: true }, now: now + 1000, log: null,
  })
  assert.equal(r0.ok, true, 'ERR=' + JSON.stringify(r0.reason ?? ''))
  const fed0 = String(b.calls[0]?.text ?? '')
  assert.ok(fed0.includes('[汐]'), `没 selfId 时必须退化回「[汐]」，实际：\n${fed0}`)
  assert.ok(fed0.includes('[汐的思考]'), `没 selfId 时必须退化回「[汐的思考]」，实际：\n${fed0}`)
  assert.ok(!fed0.includes('我('), `退化路径不得出现「我(」，实际：\n${fed0}`)
  assert.equal(r1.window.rows, r0.window.rows + 0, '同一批行，退化不丢行')
  return { fed, fed0, window: r1.window }
})

// ── ⑨ 预算上限（RT-68 P2-3）：第一人称标签每行 +15 字 ⇒ 满额**余量变窄**，须钉住「满额 ≤ 预算」──
//    预算值**从代码里取**（quotes 取导出的 QUOTES_BUDGET；provenance 从默认参数解析），不写死。
//    两套夹具：
//      A. 真实（她自己与主人的话交替）—— 5 行里 2 行是她的
//      B. 极端（5 行全是她的、每行满 60 字）—— 标签变长的最坏压力点；块自然长度 > 预算时
//         `break` 会挤掉最后一行（既有预算语义，非本包引入），这里把数字钉下来
await check('⑨ 预算上限', async () => {
  const CTX_SRC = readFileSync(new URL('../lib/inject/context-blocks.js', import.meta.url), 'utf8')
  const m = CTX_SRC.match(/export function buildProvenanceBlock[\s\S]{0,600}?maxChars\s*=\s*(\d+)/)
  assert.ok(m, '没能从 context-blocks.js 里读到 buildProvenanceBlock 的默认 maxChars —— 闸门需要跟着代码改')
  const PROV_BUDGET = Number(m[1])
  assert.ok(PROV_BUDGET > 0)

  // 满额夹具：互不重叠的 60+ 字对白（clip 上限 60），落在「5 分钟前」
  // （在 recent 的 30 分钟窗内、又过了 120 秒的「当前消息回声」线，不会被当回声丢掉）
  const FULL65 = (i) => `哨兵满额${i}` + String.fromCharCode(0x4e00 + i * 7).repeat(55)
  const later = T0 + 7200000
  const mkDb = (name) => {
    const d = openDb(`${BASE}/${name}`).db
    new RawArchive({ db: d, dir: `${BASE}/${name}/raw`, cwdPrefixes: [], log: { info() {}, warn() {} } })
    const cols = new Set(d.prepare('PRAGMA table_info(raw_meta)').all().map((c) => String(c.name)))
    const ins = (role, text, line) => {
      const rec = {
        day, file: `p1d/${name}.md`, line_no: line, seq: line, role, speaker: role === 'user' ? 'user' : '',
        channel: 'qq', tombstone: 0, chars: text.length, raw_text: text,
        at: later - 300000 - (20 - line) * 1000, extra: '{}', cwd: HOME,
      }
      if (cols.has('person_id')) rec.person_id = role === 'user' ? 'person:owner' : ''
      if (cols.has('thread_id')) rec.thread_id = ''
      if (cols.has('speaker_id')) rec.speaker_id = ''
      const names = Object.keys(rec)
      const id = Number(d.prepare(`INSERT INTO raw_meta(${names.join(',')}) VALUES(${names.map(() => '?').join(',')})`)
        .run(...names.map((n) => rec[n])).lastInsertRowid)
      d.prepare('INSERT INTO raw_fts(rowid,text) VALUES(?,?)').run(id, bigrams(text))
      return id
    }
    return { d, ins }
  }
  const qLines = (b) => b.split('\n').filter((l) => l.startsWith('- ')).length

  // ── A. 真实夹具：她自己与主人交替（14 行）────────────────────────────────
  const A = mkDb('budgetA')
  for (let i = 1; i <= 14; i += 1) A.ins(i % 2 ? 'self' : 'user', FULL65(i), i)
  const q0 = buildQuotesBlock(A.d, { cwd: HOME, query: '哨兵满额', now: later })
  const q1 = buildQuotesBlock(A.d, { cwd: HOME, query: '哨兵满额', now: later, selfId: SELF_ID })
  assert.ok(q1.block.length <= QUOTES_BUDGET, `quotes 满额 ${q1.block.length} 字 > 预算 ${QUOTES_BUDGET}（标签变长后这条必须仍然成立）`)
  assert.ok(q0.block.length <= QUOTES_BUDGET, `quotes 退化档满额 ${q0.block.length} 字 > 预算 ${QUOTES_BUDGET}`)
  assert.ok(q1.block.length > QUOTES_BUDGET - 120, `满额夹具没吃满预算（${q1.block.length}/${QUOTES_BUDGET}）—— 这条断言会空转`)
  assert.equal(qLines(q1.block), qLines(q0.block), 'A 夹具：行数不因标签变长而变（掉行会被这条抓到）')

  // ── B. 极端夹具：5 行全是她自己的、每行满 60 字（标签变长的最坏压力点）────────
  //    **规格（不是债务）**：最坏档也必须 5 行全在 —— 预算因此从 450 抬到 465（余量 = 15×her 行数）。
  const Bd = mkDb('budgetB')
  for (let i = 1; i <= 8; i += 1) Bd.ins('self', FULL65(100 + i), i)
  const qb0 = buildQuotesBlock(Bd.d, { cwd: HOME, query: '哨兵满额', now: later })
  const qb1 = buildQuotesBlock(Bd.d, { cwd: HOME, query: '哨兵满额', now: later, selfId: SELF_ID })
  assert.ok(qb1.block.length <= QUOTES_BUDGET, `quotes 极端档 ${qb1.block.length} 字 > 预算 ${QUOTES_BUDGET}`)
  assert.ok(qb0.block.length <= QUOTES_BUDGET, `quotes 极端档退化 ${qb0.block.length} 字 > 预算 ${QUOTES_BUDGET}`)
  assert.equal(qLines(qb0.block), 5, `极端档退化档必须 5 行全在（实际 ${qLines(qb0.block)}）`)
  assert.equal(
    qLines(qb1.block), 5,
    `极端档（5 条全是她的话且每条满 60 字）必须 5 行全在，实际 ${qLines(qb1.block)} 行 / ${qb1.block.length} 字（预算 ${QUOTES_BUDGET}）`
    + ' —— 这条是规格：不允许为了标签变长掉她自己的话',
  )

  // ── provenance：预算 = 代码默认 maxChars（窗口放大到 8 让行数顶满）──────
  const provTs = later - 300000 - 13 * 1000
  const provHit = [{ id: A.ins('user', FULL65(200), 15), kind: 'episode', text: 'x', source_msg_id: '', source_ts: provTs }]
  const p0 = buildProvenanceBlock(A.d, { cwd: HOME, hits: provHit, persona: {}, window: 8 })
  const p1 = buildProvenanceBlock(A.d, { cwd: HOME, hits: provHit, persona: {}, window: 8, selfId: SELF_ID })
  assert.equal(p1.stats.maxChars, PROV_BUDGET, `默认预算必须仍是代码里的 ${PROV_BUDGET}（实际 ${p1.stats.maxChars}）`)
  assert.ok(p1.block.length <= PROV_BUDGET, `provenance 满额 ${p1.block.length} 字 > 预算 ${PROV_BUDGET}`)
  assert.ok(p0.block.length <= PROV_BUDGET, `provenance 退化档满额 ${p0.block.length} 字 > 预算 ${PROV_BUDGET}`)
  assert.ok(p1.block.length > PROV_BUDGET * 0.5, `满额夹具没吃满预算（${p1.block.length}/${PROV_BUDGET}）`)
  assert.equal(p1.count, p0.count, 'provenance 行数不因标签变长而变')

  const out = {
    quotesBudget: QUOTES_BUDGET,
    quotesRealistic: { legacy: q0.block.length, withSelfId: q1.block.length, delta: q1.block.length - q0.block.length, lines: [qLines(q0.block), qLines(q1.block)] },
    quotesWorstCaseAllSelf: { legacy: qb0.block.length, withSelfId: qb1.block.length, delta: qb1.block.length - qb0.block.length, lines: [qLines(qb0.block), qLines(qb1.block)] },
    provBudget: PROV_BUDGET,
    provSaturated: { legacy: p0.block.length, withSelfId: p1.block.length, delta: p1.block.length - p0.block.length, rows: p1.count },
  }
  console.log('[p1d-budget] ' + JSON.stringify(out))
  return out
})

console.log(JSON.stringify({
  ok: true,
  test: 'p1d-self-id-render',
  spots: ['quotes', 'thoughts', 'provenance:body', 'provenance:dup', 'archive_read', 'archive_read:reasoning', 'archive_search', 'hitWindow', 'digest_text', 'daily_e2e'],
  checks: Object.keys(results),
}))
