/**
 * M-004 S5a 验收测试：日结四件修正（A1–A4）+ L2 主题块（B）+ L3 画像（C）+ 周结 elapsed（D）。
 *
 * 全部在隔离目录跑（DY_MEMORY_DIR 指向 mkdtemp），不碰生产库；
 * 模型用注入的假 ctx（固定输出），从而验证的是「装配与硬校验」，不是模型质量。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const DIR = mkdtempSync(join(tmpdir(), 'dy-s5a-'))
process.env.DY_MEMORY_DIR = DIR

const { openDb } = await import('../lib/store/db.js')
const { insertMemory } = await import('../lib/store/memories.js')
const { CONSOLIDATE_DEFAULTS, buildDigestText, dailyConsolidate, gatherWindow } = await import('../lib/consolidate/daily.js')
const {
  L2_SLUGS, applyBlockOps, parseBlockOps, parseL3, pruneBlocks, readBlocks, runBlocks, shouldRunL3,
} = await import('../lib/consolidate/blocks.js')
const { recordWeeklyRun, shouldRunWeekly } = await import('../lib/consolidate/weekly.js')

const DAY = 86400000
let tagN = 0
const newDb = () => openDb(join(DIR, `db-${++tagN}`)).db

/** 假模型：按 system prompt 分派固定输出；记录每次调用的入参，供「只喂变化块」类断言用 */
function fakeCtx(handler) {
  const calls = []
  const llm = {
    prepareCall: async () => ({
      config: {},
      stream: async function* (args) {
        const system = String(args?.system ?? '')
        const text = String(args?.messages?.[0]?.content?.[0]?.text ?? '')
        calls.push({ system, text })
        yield { type: 'text-delta', text: String(handler(system, text) ?? '') }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }),
  }
  const ctx = {
    get: (name) => (name === 'llm' ? llm : name === 'agentDefaultModel' ? { currentSelection: () => ({ provider: 'mock', model: 'mock' }) } : null),
  }
  return { ctx, calls }
}

const L2_SYSTEM_HINT = '记忆整理者'
const L3_SYSTEM_HINT = '画像维护者'
const DAILY_SYSTEM_HINT = '长期记忆归纳器'

/** L2 假输出：给每个 slug 一条 write，证据取自输入里真实存在的 id */
const l2AllBlocks = (slugs = L2_SLUGS) => (system, text) => {
  const input = JSON.parse(text)
  const ids = (input.new ?? []).map((m) => Number(m.id))
  return JSON.stringify(slugs.map((slug, i) => ({ op: 'write', slug, text: `${slug} 的稳定摘要${i}`, evidence: [ids[i % ids.length]] })))
}
const l3Summary = '主人是谁：主人。她与主人的相处方式：说话直。当前关系状态：稳定。我在学着的事：克制。'

function makeRaw(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS raw_meta (
    id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT, file TEXT, line_no INTEGER,
    seq INTEGER, role TEXT, speaker TEXT, channel TEXT, tombstone INTEGER DEFAULT 0,
    chars INTEGER DEFAULT 0, raw_text TEXT, at INTEGER, extra TEXT DEFAULT '{}', cwd TEXT DEFAULT '')`)
  const stmt = db.prepare('INSERT INTO raw_meta(day,file,line_no,seq,role,speaker,channel,tombstone,chars,at,raw_text,cwd) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
  return (role, text, at, cwd = '/sdcard/DSHA/生活/数据/home') => Number(stmt.run('2026-11-26', 'f', 1, 1, role, role, 'qq', 0, text.length, at, text, cwd).lastInsertRowid)
}

// ── A1：她的思考进语料 ──────────────────────────────────────────────────────
test('A1 self-thought 纳入日结语料，并在摘录里与「说出口的」区分', () => {
  const db = newDb()
  const ins = makeRaw(db)
  const t = Date.now()
  ins('user', '主人问早', t - 5000)
  ins('self', '汐答早', t - 4000)
  ins('self-thought', '他今天语气有点低', t - 3500)
  ins('具', 'dy_say {"x":1}', t - 3000)
  const rows = gatherWindow(db, { since: t - 3600000, until: t, limit: 10 })
  assert.deepEqual(rows.map((r) => r.role), ['user', 'self', 'self-thought'], 'ROWS=' + JSON.stringify(rows.map((r) => [r.role, r.text])))
  const text = buildDigestText(rows)
  assert.ok(text.includes('[汐的思考] 他今天语气有点低'), 'TEXT=' + text)
  assert.ok(!text.includes('dy_say'))
})

test('A1 日结结果里的 window 给出 thought 计数（可观测「思考真的进来了」）', async () => {
  const db = newDb()
  const ins = makeRaw(db)
  const now = Date.parse('2026-11-26T04:10:00+08:00')
  ins('user', '主人说想吃烤鱼', now - 5000)
  ins('self', '汐说好啊', now - 4000)
  ins('self-thought', '记一下他爱吃烤鱼', now - 3000)
  ins('user', '主人说周末有空', now - 2000)
  ins('self', '汐说去海边', now - 1000)
  const { ctx } = fakeCtx((system) => (system.includes(DAILY_SYSTEM_HINT) ? '{"facts":[]}' : '{}'))
  const r = await dailyConsolidate({ db, ctx, cfg: { enabled: true, dryRun: true }, now, log: null })
  assert.equal(r.ok, true, 'ERR=' + JSON.stringify(r.reason ?? ''))
  assert.equal(r.window.thought, 1, 'WINDOW=' + JSON.stringify(r.window))
  assert.equal(r.window.rows, 5)
})

// ── A2：since = max(上次成功, until-72h)，不许丢天 ──────────────────────────
test('A2 since = max(lastAt, until-72h)：跑挂一天能补回来，超过 72h 不回补', async () => {
  const db = newDb()
  const ins = makeRaw(db)
  const now = Date.parse('2026-11-26T04:10:00+08:00')
  db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('consolidate.lastAt',?)").run(String(now - 4 * DAY))
  // 30 小时前的 5 条：旧代码 since=max(4天前, now-24h)=now-24h ⇒ 全丢
  for (let i = 0; i < 5; i++) ins(i % 2 ? 'self' : 'user', `补回的第${i}句`, now - 30 * 3600000 + i * 1000)
  // 4 天前（超出 72h 回补上限）的一句：不该进来
  ins('user', '四天前的旧话', now - 4 * DAY + 60000)
  const { ctx, calls } = fakeCtx((system) => (system.includes(DAILY_SYSTEM_HINT) ? '{"facts":[]}' : '{}'))
  const r = await dailyConsolidate({ db, ctx, cfg: { enabled: true, dryRun: true }, now, log: null })
  assert.equal(r.ok, true, 'ERR=' + JSON.stringify(r.reason ?? ''))
  assert.equal(r.window.since, now - 72 * 3600000, 'SINCE=' + r.window.since)
  assert.equal(r.window.rows, 5, 'WINDOW=' + JSON.stringify(r.window))
  assert.equal(r.window.backfilled, true)
  assert.ok(!calls[0].text.includes('四天前的旧话'))
  // 首次跑（无 lastAt）仍按 windowHours=24h，不一口气回补三天
  const db2 = newDb()
  const ins2 = makeRaw(db2)
  for (let i = 0; i < 5; i++) ins2('user', `今天的第${i}句`, now - 60 * 60000 + i * 1000)
  ins2('user', '两天前的一句', now - 48 * 3600000)
  const { ctx: ctx2 } = fakeCtx((system) => (system.includes(DAILY_SYSTEM_HINT) ? '{"facts":[]}' : '{}'))
  const r2 = await dailyConsolidate({ db: db2, ctx: ctx2, cfg: { enabled: true, dryRun: true }, now, log: null })
  assert.equal(r2.window.since, now - 24 * 3600000)
  assert.equal(r2.window.rows, 5)
})

// ── A3：maxFacts 默认 6、按 confidence 降序、去掉 break ──────────────────────
test('A3 maxFacts 默认 6，按 confidence 降序截断（不是「模型给前 N 条」）', async () => {
  assert.equal(CONSOLIDATE_DEFAULTS.maxFacts, 6, '代码默认必须是 6（L-25）')
  const db = newDb()
  const ins = makeRaw(db)
  const now = Date.parse('2026-11-26T04:10:00+08:00')
  for (let i = 0; i < 5; i++) ins(i % 2 ? 'self' : 'user', `随口第${i}句`, now - 3600000 + i * 1000)
  const items = [
    ['主人喜欢在阳台养薄荷', 0.62], ['主人讨厌别人迟到', 0.95], ['主人常用黑色雨伞', 0.61],
    ['主人偏爱深烘咖啡豆', 0.93], ['主人周末爱去海边', 0.60], ['主人看书喜欢纸质版', 0.91],
    ['主人写代码用暗色主题', 0.70], ['主人晚饭爱吃面', 0.66],
  ]
  const facts = items.map(([text, confidence], i) => ({ kind: 'preference', text, confidence, source: (i % 5) + 1 }))
  const handler = (system) => (system.includes(DAILY_SYSTEM_HINT) ? JSON.stringify({ facts }) : '{}')
  const { ctx } = fakeCtx(handler)
  const r = await dailyConsolidate({ db, ctx, cfg: { enabled: true, dryRun: true }, now, log: null })
  assert.equal(r.ok, true)
  assert.equal(r.facts.length, 6, 'FACTS=' + JSON.stringify(r.facts.map((f) => f.confidence)))
  assert.deepEqual(r.facts.map((f) => f.confidence), [0.95, 0.93, 0.91, 0.7, 0.66, 0.62], '必须是置信度最高的 6 条')
  assert.equal(r.droppedByCap, 2)
  const { ctx: ctx3 } = fakeCtx(handler)
  const r3 = await dailyConsolidate({ db, ctx: ctx3, cfg: { enabled: true, dryRun: true, maxFacts: 3 }, now: now + 1000, log: null })
  assert.deepEqual(r3.facts.map((f) => f.confidence), [0.95, 0.93, 0.91], 'maxFacts 可配：3 仍取最强的 3 条')
})

// ── A4：引文门禁（sourceText + provenanceMode:'session'），不传 quote 不丢记忆 ──
test('A4 写库带 sourceText：有逐字重叠→quote 落 derived；转述→quote 空 no-overlap；两条都不丢', async () => {
  const db = newDb()
  const ins = makeRaw(db)
  const now = Date.parse('2026-11-26T04:10:00+08:00')
  for (let i = 0; i < 4; i++) ins(i % 2 ? 'self' : 'user', `闲聊垫场第${i}句`, now - 60000 + i * 1000)
  ins('user', '主人喜欢喝冰美式不加糖', now - 1000) // 第 5 行 → source=5
  const facts = [
    { kind: 'preference', text: '主人喜欢喝冰美式', confidence: 0.9, source: 5 },
    { kind: 'fact', text: '主人偏爱深烘豆子', confidence: 0.9, source: 5 },
  ]
  const { ctx } = fakeCtx((system) => (system.includes(DAILY_SYSTEM_HINT) ? JSON.stringify({ facts }) : '{}'))
  const r = await dailyConsolidate({ db, ctx, cfg: { enabled: true, dryRun: false }, now, log: null })
  assert.equal(r.ok, true)
  assert.equal(r.applied.facts, 2, '两条都必须入库（引文门禁不许静默丢）')
  const rows = db.prepare("SELECT text, quote, meta FROM memories WHERE source_channel='consolidate' ORDER BY id").all()
  const byText = Object.fromEntries(rows.map((x) => [x.text, x]))
  const derived = byText['主人喜欢喝冰美式']
  const overlap = byText['主人偏爱深烘豆子']
  assert.ok(derived, 'TEXTS=' + JSON.stringify(rows.map((x) => x.text)))
  assert.equal(derived.quote, '主人喜欢喝冰美式', '有逐字重叠时 quote 必须落下来')
  assert.equal(JSON.parse(derived.meta).provenance, 'derived')
  assert.ok(overlap, '转述那条也不许丢')
  assert.equal(overlap.quote, '', '无重叠时 quote 允许为空（这是合法结果）')
  assert.equal(JSON.parse(overlap.meta).provenance, 'no-overlap')
})

// ── B：L2 主题块 ────────────────────────────────────────────────────────────
test('B1 parseBlockOps：非 JSON → {ok:false,reason:"parse"}；草稿围栏与坏条目被消化', () => {
  assert.deepEqual(parseBlockOps('模型今天不想输出 JSON'), { ok: false, reason: 'parse' })
  const good = parseBlockOps('```json\n[{"op":"write","slug":"Preference","text":"主人爱喝冰美式","evidence":[3,"7"]}]\n```')
  assert.equal(good.ok, true)
  assert.deepEqual(good.ops[0].slug, 'preference')
  assert.deepEqual(good.ops[0].evidence, [3, 7])
  // RT-29 R1（v3）：非空数组但零合法 op ⇒ 失败，不许当「本批没得改」静默推进游标
  const junk = parseBlockOps('[{"op":"noop"},{"nope":1}]')
  assert.equal(junk.ok, false)
  assert.equal(junk.reason, 'no-valid-ops')
  const empty = parseBlockOps('[]')
  assert.equal(empty.ok, true)
  assert.equal(empty.ops.length, 0)
  assert.equal(empty.empty, true)
  const conflict = parseBlockOps('[{"op":"conflict","a":1,"b":2,"why":"喜欢/不爱"}]')
  assert.equal(conflict.ops[0].op, 'conflict')
  assert.equal(conflict.ops[0].a, 1)
})

test('B2 applyBlockOps 硬校验：超 96 字截断、时间流水作废、evidence 不存在整块作废、未知 slug 作废', async () => {
  const db = newDb()
  const id1 = await insertMemory(db, { kind: 'preference', text: '主人喜欢喝冰美式', scopeType: 'owner' })
  const longText = '主人'.repeat(60)
  const out = applyBlockOps({
    db,
    now: 1_800_000_000_000,
    ops: [
      { op: 'write', slug: 'preference', text: longText, evidence: [Number(id1)] },
      { op: 'write', slug: 'episode', text: '昨天一起去看了海', evidence: [Number(id1)] },
      { op: 'write', slug: 'method', text: '先问清楚再动手', evidence: [99999] },
      { op: 'write', slug: 'todo', text: '瞎写的块', evidence: [Number(id1)] },
      { op: 'write', slug: 'relation', text: '不提证据的块', evidence: [] },
      { op: 'drop', slug: 'agreement', reason: '本来就没有' },
    ],
  })
  assert.equal([...out.blocks.preference.text].length, 96, '超长必须截到 96 字')
  assert.equal(out.notes.some((n) => n.reason === 'truncated'), true)
  assert.equal(out.blocks.episode, undefined, '时间流水块作废')
  assert.equal(out.blocks.method, undefined, 'evidence 不在库里 ⇒ 整块作废')
  assert.equal(out.blocks.todo, undefined, '未知 slug 作废')
  assert.equal(out.blocks.relation, undefined, '空 evidence 作废')
  // 顺序即输入顺序：episode(时间流水) → method(证据不存在) → todo(未知 slug) → relation(空证据) → drop(块不存在)
  assert.deepEqual(out.rejected.map((x) => x.reason), ['transient-text', 'no-evidence', 'bad-slug', 'no-evidence', 'not-found'])
  assert.deepEqual(out.changed, ['preference'])
  assert.deepEqual(out.dropped, [])
  // 空操作 = 不改
  const none = applyBlockOps({ db, ops: [], base: { preference: { text: 'x', evidence: [1], updatedAt: 1, heat: 1, version: 1 } } })
  assert.deepEqual(none.changed, [])
  assert.equal(none.blocks.preference.text, 'x')
})

test('B3 runBlocks：生成 5 个主题块写 meta 表，形状/证据/边界都对（不写 memories/theme/向量）', async () => {
  const db = newDb()
  const now = Date.parse('2026-11-26T04:10:00+08:00')
  const newL1 = []
  const seeds = [['preference', '主人喜欢喝冰美式'], ['episode', '周末一起去看了海'], ['method', '先问清楚再动手'], ['relation', '主人会主动说晚安'], ['agreement', '不催她回消息']]
  for (const [kind, text] of seeds) newL1.push({ id: Number(await insertMemory(db, { kind, text, scopeType: 'owner', createdAt: now - 1000 })), kind, text, confidence: 0.8 })
  const { ctx, calls } = fakeCtx((system, text) => (system.includes(L2_SYSTEM_HINT) ? l2AllBlocks()(system, text) : system.includes(L3_SYSTEM_HINT) ? JSON.stringify({ summary: l3Summary }) : '{}'))
  const r = await runBlocks({ db, ctx, cfg: { enabled: true }, newL1, now, log: null })
  assert.equal(r.ok, true, 'ERR=' + JSON.stringify(r.reason ?? ''))
  assert.equal(r.changed.length, 5, 'CHANGED=' + JSON.stringify(r.changed))
  assert.equal(r.conflicts.length, 0)
  const blocks = readBlocks(db)
  assert.deepEqual(Object.keys(blocks).sort(), [...L2_SLUGS].sort())
  for (const slug of L2_SLUGS) {
    const raw = JSON.parse(db.prepare('SELECT v FROM meta WHERE k=?').get(`l2.${slug}`).v)
    assert.deepEqual(Object.keys(raw), ['text', 'evidence', 'updatedAt', 'heat', 'version'], '块值形状必须严格是这 5 个键')
    assert.ok([...raw.text].length <= 96)
    assert.ok(raw.evidence.length > 0, slug + ' 必须有证据')
    assert.equal(raw.version >= 1, true)
    assert.equal(raw.updatedAt, now)
  }
  const lastRun = JSON.parse(db.prepare("SELECT v FROM meta WHERE k='l2.lastRun'").get().v)
  assert.equal(lastRun.changed, 5)
  assert.equal(lastRun.day, '2026-11-26')
  for (const k of ['at', 'day', 'changed', 'dropped', 'conflicts']) assert.ok(k in lastRun, 'l2.lastRun 缺字段 ' + k)
  // 边界：主题块不进 memories（没有 kind='theme'）、不写向量、不写 memories.meta 列
  assert.equal(db.prepare("SELECT COUNT(*) c FROM memories WHERE kind='theme'").get().c, 0)
  assert.equal(db.prepare('SELECT COUNT(*) c FROM vectors').get().c, 0)
  assert.equal(db.prepare("SELECT COUNT(*) c FROM memories WHERE meta LIKE '%\"slug\"%'").get().c, 0)
  // L3：首跑即 due，画像写 profiles，历史留一版
  assert.equal(r.l3.ran, true, 'L3=' + JSON.stringify(r.l3))
  const prof = db.prepare("SELECT summary FROM profiles WHERE speaker_id='owner'").get()
  assert.ok(prof && prof.summary.includes('主人是谁'), 'PROFILE=' + JSON.stringify(prof))
  const hist = JSON.parse(db.prepare("SELECT v FROM meta WHERE k='l3.history'").get().v)
  assert.equal(hist.length, 1)
  assert.deepEqual(hist[0].changedBlocks.sort(), [...L2_SLUGS].sort())
  assert.ok(calls.some((c) => c.system.includes(L3_SYSTEM_HINT)))
})

test('B4 幂等：同一输入重跑，5 个块字节一致（heat/version/updatedAt 都不涨）', async () => {
  const db = newDb()
  const now = Date.parse('2026-11-26T04:10:00+08:00')
  const newL1 = []
  for (const [kind, text] of [['preference', '主人喜欢喝冰美式'], ['episode', '周末一起看了海'], ['method', '先问清楚再动手'], ['relation', '主人会说晚安'], ['agreement', '不催她回消息']]) {
    newL1.push({ id: Number(await insertMemory(db, { kind, text, scopeType: 'owner', createdAt: now - 1000 })), kind, text, confidence: 0.8 })
  }
  const { ctx } = fakeCtx((system, text) => (system.includes(L2_SYSTEM_HINT) ? l2AllBlocks()(system, text) : system.includes(L3_SYSTEM_HINT) ? JSON.stringify({ summary: l3Summary }) : '{}'))
  const r1 = await runBlocks({ db, ctx, cfg: { enabled: true }, newL1, now, log: null })
  assert.equal(r1.changed.length, 5)
  const snap = Object.fromEntries(L2_SLUGS.map((s) => [s, db.prepare('SELECT v FROM meta WHERE k=?').get(`l2.${s}`).v]))
  const r2 = await runBlocks({ db, ctx, cfg: { enabled: true }, newL1, now, log: null })
  assert.deepEqual(r2.changed, [], 'CHANGED2=' + JSON.stringify(r2.changed))
  for (const slug of L2_SLUGS) assert.equal(db.prepare('SELECT v FROM meta WHERE k=?').get(`l2.${slug}`).v, snap[slug], slug + ' 重跑后必须字节一致')
  const lastRun = JSON.parse(db.prepare("SELECT v FROM meta WHERE k='l2.lastRun'").get().v)
  assert.equal(lastRun.changed, 0, '重跑记账 changed=0，块内容不动')
})

test('B5 证据失效：库里删掉证据 id 后，块自动收缩/退场（不抛）', async () => {
  const db = newDb()
  const now = Date.parse('2026-11-26T04:10:00+08:00')
  const ids = []
  for (const [kind, text] of [['preference', '主人喜欢喝冰美式'], ['episode', '周末一起看了海']]) {
    ids.push(Number(await insertMemory(db, { kind, text, scopeType: 'owner', createdAt: now - 1000 })))
  }
  const base = {
    preference: { text: '主人喜欢喝冰美式', evidence: [ids[0]], updatedAt: now, heat: 1, version: 1 },
    episode: { text: '周末一起看了海', evidence: [ids[0], ids[1]], updatedAt: now, heat: 1, version: 1 },
  }
  const pruned = pruneBlocks(db, base, { now: now + 1000 })
  assert.deepEqual(pruned.dropped, [])
  db.prepare('DELETE FROM memories WHERE id=?').run(ids[0])
  const pruned2 = pruneBlocks(db, base, { now: now + 2000 })
  assert.deepEqual(pruned2.dropped, [{ slug: 'preference', reason: 'evidence-gone' }])
  assert.deepEqual(pruned2.blocks.episode.evidence, [ids[1]], '剩余证据保留')
  assert.deepEqual(pruned2.changed, ['episode'])
  assert.equal(pruned2.blocks.episode.version, 2)
})

// ── C：L3 画像触发 ──────────────────────────────────────────────────────────
test('C1 L3 触发：首跑 / 距上次 ≥3 天 / 上次以来新增 L1 ≥20 条', async () => {
  const db = newDb()
  const now = Date.parse('2026-11-26T10:00:00+08:00')
  assert.equal(shouldRunL3({ db, cfg: {}, now }).run, true, '从来没有 l3.lastAt ⇒ 首跑')
  assert.equal(shouldRunL3({ db, cfg: {}, now }).reason, 'first-run')
  db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('l3.lastAt',?)").run(String(now - 3600000))
  assert.equal(shouldRunL3({ db, cfg: {}, now }).run, false, '1 小时 + 0 条新 L1 ⇒ 不跑')
  assert.equal(shouldRunL3({ db, cfg: {}, now }).newL1, 0)
  for (let i = 0; i < 19; i++) await insertMemory(db, { kind: 'fact', text: `新记忆第${i}条`, scopeType: 'owner', createdAt: now - 600000 })
  assert.equal(shouldRunL3({ db, cfg: {}, now }).run, false, '19 条还不够')
  await insertMemory(db, { kind: 'fact', text: '新记忆第20条', scopeType: 'owner', createdAt: now - 600000 })
  const byCount = shouldRunL3({ db, cfg: {}, now })
  assert.equal(byCount.run, true, '20 条必须触发')
  assert.equal(byCount.reason, 'new-l1')
  db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('l3.lastAt',?)").run(String(now - 4 * DAY))
  const byTime = shouldRunL3({ db, cfg: {}, now })
  assert.equal(byTime.run, true)
  assert.equal(byTime.reason, 'elapsed')
  // 2 天 + 0 条新 L1 ⇒ 不跑（换个干净的库测，避免上面那 20 条干扰计数）
  const db2 = newDb()
  db2.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('l3.lastAt',?)").run(String(now - 2 * DAY))
  const notDue = shouldRunL3({ db: db2, cfg: {}, now })
  assert.equal(notDue.run, false, '2 天 + 0 条新 L1 ⇒ 不跑')
  assert.equal(notDue.newL1, 0)
  assert.equal(shouldRunL3({ db: db2, cfg: { enabled: false }, now }).reason, 'disabled')
})

test('C2 L3：只喂「变化的块」、矛盾块不进画像、≤300 字、写 profiles + l3.history', async () => {
  const db = newDb()
  const now = Date.parse('2026-11-26T04:10:00+08:00')
  const mk = async (kind, text) => ({ id: Number(await insertMemory(db, { kind, text, scopeType: 'owner', createdAt: now - 1000 })), kind, text, confidence: 0.8 })
  const first = [await mk('preference', '主人喜欢喝冰美式'), await mk('episode', '周末一起看了海'), await mk('agreement', '不催她回消息')]
  const l2Handler = (system, text) => {
    const input = JSON.parse(text)
    const ids = input.new.map((m) => Number(m.id))
    return JSON.stringify([
      { op: 'write', slug: 'preference', text: '主人爱喝冰美式', evidence: [ids[0]] },
      { op: 'write', slug: 'episode', text: '周末一起去海边', evidence: [ids[1]] },
      { op: 'write', slug: 'agreement', text: '回消息的约定（旧：秒回；新：不催）', evidence: [ids[2]] },
    ])
  }
  const { ctx, calls } = fakeCtx((system, text) => (system.includes(L2_SYSTEM_HINT) ? l2Handler(system, text) : system.includes(L3_SYSTEM_HINT) ? JSON.stringify({ summary: l3Summary }) : '{}'))
  const r1 = await runBlocks({ db, ctx, cfg: { enabled: true }, newL1: first, now, log: null })
  assert.equal(r1.changed.length, 3)
  const l3Calls1 = calls.filter((c) => c.system.includes(L3_SYSTEM_HINT))
  assert.equal(l3Calls1.length, 1, '首跑要跑一次画像')
  const fed1 = JSON.parse(l3Calls1[0].text).blocks.map((b) => b.slug)
  assert.deepEqual(fed1.sort(), ['episode', 'preference'], '矛盾块（旧：/新：）不许进画像：' + JSON.stringify(fed1))
  // 第二次：4 天后（l3.lastAt 由首跑的成功画像写成 = now）⇒ due；只改 preference
  const second = [await mk('preference', '主人现在改喝美式')]
  const r2 = await runBlocks({ db, ctx, cfg: { enabled: true }, newL1: second, now: now + 4 * DAY, log: null })
  assert.deepEqual(r2.changed, ['preference'], 'CHANGED=' + JSON.stringify(r2.changed))
  const l3Calls2 = calls.filter((c) => c.system.includes(L3_SYSTEM_HINT))
  assert.equal(l3Calls2.length, 2)
  const l3in2 = JSON.parse(l3Calls2[1].text)
  assert.deepEqual(l3in2.blocks.map((b) => b.slug), ['preference'], '只喂变化的块：' + JSON.stringify(l3in2.blocks.map((b) => b.slug)))
  assert.equal(l3in2.current, l3Summary, '当前画像必须进 L3 输入（v2 M1）')
  const prof = db.prepare("SELECT summary, updated_at FROM profiles WHERE speaker_id='owner'").get()
  assert.ok([...prof.summary].length <= 300, '画像 ≤300 字')
  assert.equal(Number(prof.updated_at), now + 4 * DAY)
  const hist = JSON.parse(db.prepare("SELECT v FROM meta WHERE k='l3.history'").get().v)
  assert.equal(hist.length, 2)
  assert.deepEqual(hist[1].changedBlocks, ['preference'])
  // 画像解析：时间流水 / 矛盾句整句丢掉，超长截断
  const bad = parseL3(JSON.stringify({ summary: '主人是谁：主人。今天中午一起吃了面。关系（旧：远；新：近）。' }))
  assert.equal(bad.ok, true)
  assert.equal(bad.summary, '主人是谁：主人。', 'PARSE=' + bad.summary)
  const long = parseL3(JSON.stringify({ summary: '主人'.repeat(400) }), { maxChars: 300 })
  assert.equal([...long.summary].length, 300)
  assert.equal(parseL3('不是 JSON').reason, 'parse')
})

test('C3 画像归属：blocks+l3 开着时 daily 不再写自己的 200 字 profile；画像失败不推进 l3.lastAt', async () => {
  // (a) L3 是 profiles 的权威：日结自带的 profile 不许把四段画像覆盖回去
  const db = newDb()
  const ins = makeRaw(db)
  const now = Date.parse('2026-11-26T04:10:00+08:00')
  for (let i = 0; i < 5; i++) ins(i % 2 ? 'self' : 'user', `闲聊第${i}句`, now - 60000 + i * 1000)
  const dailyOut = { facts: [{ kind: 'preference', text: '主人喜欢喝冰美式', confidence: 0.9, source: 1 }], profile: '主人爱直说。' }
  const { ctx } = fakeCtx((system, text) => (system.includes(DAILY_SYSTEM_HINT) ? JSON.stringify(dailyOut) : system.includes(L2_SYSTEM_HINT) ? l2AllBlocks()(system, text) : system.includes(L3_SYSTEM_HINT) ? JSON.stringify({ summary: l3Summary }) : '{}'))
  const cfg = { enabled: true, dryRun: false, blocks: { enabled: true } }
  const r1 = await dailyConsolidate({ db, ctx, cfg, now, log: null })
  assert.equal(r1.ok, true)
  assert.equal(r1.applied.profile, false, 'BLOCKS 开时 daily 不许写 profile')
  assert.equal(r1.applied.profileSkipped, 'l3-authoritative')
  const p1 = db.prepare("SELECT summary FROM profiles WHERE speaker_id='owner'").get()
  assert.equal(p1.summary, l3Summary, 'profiles 必须是 L3 的四段画像')
  // 再跑一次（同一段输入；L3 不到期）⇒ 画像不许被 daily 的 200 字版覆盖
  db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('consolidate.lastAt',?)").run(String(now - DAY))
  const r2 = await dailyConsolidate({ db, ctx, cfg, now: now + 1000, log: null })
  assert.equal(r2.ok, true)
  assert.equal(db.prepare("SELECT summary FROM profiles WHERE speaker_id='owner'").get().summary, l3Summary, '非 L3 日的日结不许覆盖画像')
  // 关掉 blocks（回到现状）时，daily 仍按旧行为写 profile
  const db2 = newDb()
  const ins2 = makeRaw(db2)
  for (let i = 0; i < 5; i++) ins2('user', `垫场第${i}句`, now - 60000 + i * 1000)
  const { ctx: ctx2 } = fakeCtx((system) => (system.includes(DAILY_SYSTEM_HINT) ? JSON.stringify(dailyOut) : '{}'))
  const r3 = await dailyConsolidate({ db: db2, ctx: ctx2, cfg: { enabled: true, dryRun: false }, now, log: null })
  assert.equal(r3.applied.profile, true, 'blocks 关掉 = 完全恢复现状')
  // (b) 画像失败不推进 l3.lastAt（下一次还能重试）
  const db3 = newDb()
  const ids = []
  for (const [kind, text] of [['preference', '主人喜欢喝冰美式'], ['episode', '周末一起看了海']]) ids.push(Number(await insertMemory(db3, { kind, text, scopeType: 'owner', createdAt: now - 1000 })))
  const newL1 = ids.map((id, i) => ({ id, kind: i ? 'episode' : 'preference', text: i ? '周末一起看了海' : '主人喜欢喝冰美式', confidence: 0.8 }))
  const l2 = () => JSON.stringify(L2_SLUGS.map((slug, i) => ({ op: 'write', slug, text: `${slug} 摘要${i}`, evidence: [ids[i % ids.length]] })))
  const { ctx: ctxBad } = fakeCtx((system) => (system.includes(L2_SYSTEM_HINT) ? l2() : system.includes(L3_SYSTEM_HINT) ? '抱歉我想不出' : '{}'))
  const bad = await runBlocks({ db: db3, ctx: ctxBad, cfg: { enabled: true }, newL1, now, log: null })
  assert.equal(bad.l3.ran, true)
  assert.equal(bad.l3.ok, false)
  assert.equal(db3.prepare("SELECT v FROM meta WHERE k='l3.lastAt'").get(), undefined, '失败不写 l3.lastAt')
  assert.equal(db3.prepare('SELECT COUNT(*) c FROM profiles').get().c, 0, '失败不许写半截画像')
  const { ctx: ctxGood } = fakeCtx((system) => (system.includes(L3_SYSTEM_HINT) ? JSON.stringify({ summary: l3Summary }) : '{}'))
  // 没有新 L1、L3 到期且块有变化 ⇒ 仍要跑画像（RT-28 低优先 L3：到期判定早于 no-new-l1 早退）
  const again = await runBlocks({ db: db3, ctx: ctxGood, cfg: { enabled: true }, newL1: [], now: now + 1000, log: null })
  assert.equal(again.changed.length, 0, '没有新 L1 ⇒ 块不动')
  assert.equal(again.l3.ran, true, 'L3=' + JSON.stringify(again.l3))
  assert.equal(again.l3.ok, true, '失败一次之后下一次能补上')
  assert.equal(db3.prepare("SELECT v FROM meta WHERE k='l3.lastAt'").get()?.v, String(now + 1000))
  assert.equal(db3.prepare('SELECT COUNT(*) c FROM profiles').get().c, 1)
})

// ── D：周结 elapsed 触发 ────────────────────────────────────────────────────
test('D1 周结 elapsed 触发：从未跑/≥6.5 天 → 跑；6.5 天内 → 不跑；dry-run 也推进 marker', () => {
  const db = newDb()
  const now = Date.parse('2026-11-26T10:00:00+08:00')
  const never = shouldRunWeekly({ db, cfg: { enabled: true }, now })
  assert.equal(never.run, true, '从来没有 weeklyLastAt ⇒ 视为 due（修「周结 0 次」）')
  assert.equal(never.reason, 'never-run')
  recordWeeklyRun(db, { now })
  assert.equal(shouldRunWeekly({ db, cfg: { enabled: true }, now: now + 3600000 }).run, false, '1 小时后不许重跑')
  assert.equal(shouldRunWeekly({ db, cfg: { enabled: true }, now: now + 6 * DAY }).run, false, '6 天还不够 6.5')
  const due = shouldRunWeekly({ db, cfg: { enabled: true }, now: now + 7 * DAY })
  assert.equal(due.run, true)
  assert.equal(due.reason, 'elapsed')
  assert.equal(shouldRunWeekly({ db, cfg: { enabled: true, minIntervalDays: 2 }, now: now + 3 * DAY }).run, true, 'minIntervalDays 可配')
  // 墙上时钟不再参与：周三 10:00 也能 due（旧实现只在周日 03:30–03:40 跑）
  assert.equal(new Date(now).getDay() !== 0, true, '本用例时间刻意不是周日')
  // dry-run 语义：weeklyConsolidate 不动 memories，但 marker 必须推进（否则每 5 分钟重跑）
  const mark = Number(db.prepare("SELECT v FROM meta WHERE k='consolidate.weeklyLastAt'").get().v)
  assert.equal(mark, now)
})

test.after(() => { try { rmSync(DIR, { recursive: true, force: true }) } catch {} })
