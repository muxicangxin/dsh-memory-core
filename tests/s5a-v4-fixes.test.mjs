/**
 * M-004 S5a-v4「开闸前必修」测试（RT-30）：W1 截断与游标一致 / W2 all-rejected 按 op 计数 /
 * W3 卡住可观测 / W4 L3 过滤回退 + 四条低优先。
 *
 * 判别性口径：每条都用「改前会失败」的构造；W1 的验收用**集合**而不是计数
 * （已喂 id ∪ 游标之后的 id == 全部 id，差集为空）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const DIR = mkdtempSync(join(tmpdir(), 'dy-s5a-v4-'))
process.env.DY_MEMORY_DIR = DIR

const { openDb } = await import('../lib/store/db.js')
const { insertMemory } = await import('../lib/store/memories.js')
const {
  L2_SLUGS, applyBlockOps, buildL2InputWithFed, ensureL2Cursor, parseL3, readBlocks, runBlocks,
} = await import('../lib/consolidate/blocks.js')

const DAY = 86400000
const T0 = Date.parse('2026-11-28T04:10:00+08:00')
let tagN = 0
const newDb = () => openDb(join(DIR, `db-${++tagN}`)).db
const L2_HINT = '记忆整理者'
const L3_HINT = '画像维护者'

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
  const ctx = { get: (n) => (n === 'llm' ? llm : n === 'agentDefaultModel' ? { currentSelection: () => ({ provider: 'mock', model: 'mock' }) } : null) }
  return { ctx, calls }
}
const l2Calls = (calls) => calls.filter((c) => c.system.includes(L2_HINT))
const mkL1 = async (db, kind, text, at = T0 - 60000) => ({
  id: Number(await insertMemory(db, { kind, text, scopeType: 'owner', createdAt: at, extractorVersion: 'consolidate-v1' })),
  kind, text, confidence: 0.8,
})
const fiveOps = (ids) => JSON.stringify(L2_SLUGS.map((slug, i) => ({ op: 'write', slug, text: `${slug} 的稳定摘要${i}`, evidence: [ids[i % ids.length]] })))
const lastRun = (db) => JSON.parse(db.prepare("SELECT v FROM meta WHERE k='l2.lastRun'").get().v)
const cursorOf = (db) => Number(db.prepare("SELECT v FROM meta WHERE k='l2.lastId'").get()?.v ?? -1)
const idsAfter = (db, cursor) => db.prepare(`SELECT id FROM memories WHERE extractor_version='consolidate-v1' AND status='active' AND id > ? ORDER BY id`).all(cursor).map((r) => Number(r.id))
async function bootstrapEmpty(db, at = T0 - DAY) {
  const { ctx } = fakeCtx(() => '[]')
  return runBlocks({ db, ctx, cfg: { enabled: true }, now: at, log: null })
}

// ── W1：截断与游标一致（集合级验收） ─────────────────────────────────────
test('W1 判别（集合级）：250 条积压跑一次 ⇒ 已喂 ∪ 游标之后 == 全部 250 条，差集为空', async () => {
  const db = newDb()
  await bootstrapEmpty(db)
  const all = []
  for (let i = 0; i < 250; i++) {
    const a = await mkL1(db, 'fact', `积压事实第${i}条：` + '内容'.repeat(25), T0 - 3600000 + i * 1000)
    all.push(a.id)
  }
  const { ctx, calls } = fakeCtx((system, text) => (system.includes(L2_HINT) ? fiveOps(JSON.parse(text).new.map((m) => Number(m.id))) : '{}'))
  const r = await runBlocks({ db, ctx, cfg: { enabled: true }, now: T0, log: null })
  const fed = JSON.parse(l2Calls(calls)[0].text).new.map((m) => Number(m.id))
  const cursor = cursorOf(db)
  assert.equal(r.ok, true)
  assert.equal(r.batch, 200, 'batch 取到 l1Batch 上限')
  assert.ok(r.fed < r.batch, `FED=${r.fed} 必须 < BATCH=${r.batch}（输入被截断）`)
  assert.ok(r.fed >= 1)
  assert.equal(cursor, Math.max(...fed), '游标必须 == 实际喂入的最大 id（不能按整批 maxId 推）')
  // ★ 集合级硬断言：没有任何 id 被静默跨过
  const union = new Set([...fed, ...idsAfter(db, cursor)])
  const missed = all.filter((id) => !union.has(id))
  assert.deepEqual(missed, [], '被跨过的 id 必须为空集：' + JSON.stringify(missed.slice(0, 10)))
  assert.equal(union.size, 250)
  const rec = lastRun(db)
  assert.equal(rec.fed, fed.length)
  assert.equal(rec.batch, 200)
  assert.equal(rec.pending, 250 - fed.length, 'PENDING=' + rec.pending)
})

test('W1 判别（多轮）：连续跑把积压吃完，最终 cursor=最后一条、pending=0，且各轮喂入互不重复', async () => {
  const db = newDb()
  await bootstrapEmpty(db)
  const all = []
  for (let i = 0; i < 250; i++) all.push((await mkL1(db, 'fact', `积压事实第${i}条：` + '内容'.repeat(25), T0 - 3600000 + i * 1000)).id)
  const fedRounds = []
  for (let round = 0; round < 6; round++) {
    const { ctx, calls } = fakeCtx((system, text) => (system.includes(L2_HINT) ? fiveOps(JSON.parse(text).new.map((m) => Number(m.id))) : '{}'))
    const r = await runBlocks({ db, ctx, cfg: { enabled: true }, now: T0 + round * 60000, log: null })
    if (r.skipped === 'no-input') break
    fedRounds.push(...JSON.parse(l2Calls(calls)[0].text).new.map((m) => Number(m.id)))
    if (lastRun(db).pending === 0) break
  }
  assert.equal(cursorOf(db), Math.max(...all), '吃到最后一条')
  assert.equal(lastRun(db).pending, 0)
  const fedSet = new Set(fedRounds)
  assert.equal(fedSet.size, fedRounds.length, '各轮喂入不许重复')
  assert.equal(fedSet.size, 250, '250 条全部被喂过（一条不漏）')
})

test('W1 判别（至少喂 1 条）：首条就超预算时也喂 1 条（text 截短），游标必须前进', async () => {
  const db = newDb()
  await bootstrapEmpty(db)
  const huge = await mkL1(db, 'fact', '主人说：' + '很长的内容'.repeat(1000), T0 - 60000) // ~5000 字
  const { ctx, calls } = fakeCtx((system, text) => (system.includes(L2_HINT) ? fiveOps(JSON.parse(text).new.map((m) => Number(m.id))) : '{}'))
  const r = await runBlocks({ db, ctx, cfg: { enabled: true, maxInputChars: 1000 }, now: T0, log: null })
  assert.equal(r.fed, 1, '必须至少喂 1 条')
  const sent = JSON.parse(l2Calls(calls)[0].text).new
  assert.equal(sent.length, 1)
  assert.ok([...sent[0].text].length < [...huge.text].length, '该条 text 被截短到预算内')
  assert.ok(l2Calls(calls)[0].text.length <= 1000, 'LEN=' + l2Calls(calls)[0].text.length)
  assert.equal(cursorOf(db), huge.id, '游标必须前进（否则死循环）')
  assert.equal(lastRun(db).pending, 0)
})

test('W1 单元：buildL2InputWithFed 保最旧丢最新并回 fedIds；buildL2Input 仍回字符串', () => {
  const fresh = Array.from({ length: 10 }, (_, i) => ({ id: i + 1, kind: 'fact', text: 'x'.repeat(80), confidence: 0.8 }))
  const { text, fedIds } = buildL2InputWithFed({ fresh, blocks: {}, maxInputChars: 500 })
  assert.ok(fedIds.length >= 1 && fedIds.length < 10, 'FED=' + JSON.stringify(fedIds))
  assert.deepEqual(fedIds, fedIds.slice().sort((a, b) => a - b), '按 id 升序、从最旧开始')
  assert.equal(fedIds[0], 1, '保最旧')
  assert.equal(JSON.parse(text).new.length, fedIds.length)
  assert.equal(typeof buildL2InputWithFed({ fresh, blocks: {} }), 'object')
})

// ── W2：all-rejected 按 op 计数 ─────────────────────────────────────────
test('W2 判别：原样回写 + drop 不存在的块 ⇒ 不算 all-rejected，游标正常前进', async () => {
  const db = newDb()
  await bootstrapEmpty(db)
  const a1 = await mkL1(db, 'preference', '主人喜欢喝冰美式')
  const { ctx: ctx1 } = fakeCtx((system, text) => (system.includes(L2_HINT)
    ? JSON.stringify([{ op: 'write', slug: 'preference', text: '主人爱喝冰美式', evidence: [Number(JSON.parse(text).new[0].id)] }])
    : '{}'))
  await runBlocks({ db, ctx: ctx1, cfg: { enabled: true }, newL1: [a1], now: T0, log: null })
  assert.equal(cursorOf(db), a1.id)
  // 第二轮：echo 现有块（无变化）+ drop 一个不存在的块（被拒）⇒ ops=2, rejected=1 ⇒ 1 op 有效 ⇒ 不能判 all-rejected
  const a2 = await mkL1(db, 'fact', '主人不爱迟到')
  const { ctx: ctx2 } = fakeCtx((system, text) => (system.includes(L2_HINT)
    ? JSON.stringify([
      { op: 'write', slug: 'preference', text: '主人爱喝冰美式', evidence: [Number(JSON.parse(text).blocks[0].evidence[0])] },
      { op: 'drop', slug: 'method', reason: '本来就没有' },
    ])
    : '{}'))
  const r = await runBlocks({ db, ctx: ctx2, cfg: { enabled: true }, newL1: [a2], now: T0 + 60000, log: null })
  assert.equal(r.allRejected, false, 'RES=' + JSON.stringify({ ops: r.ops, rejected: r.rejected.length, changed: r.changed }))
  assert.equal(r.ops, 2)
  assert.equal(r.rejected.length, 1)
  assert.equal(r.changed.length, 0)
  assert.equal(cursorOf(db), a2.id, '有 1 条 op 有效 ⇒ 游标必须前进（v3 会卡住）')
  assert.equal(lastRun(db).reason, null)
})

// ── W3：卡住可观测、不自动放弃 ─────────────────────────────────────────
test('W3 判别：连续 5 次失败 ⇒ lastRun.stuck 递增到 5 + stuckAlert，游标不动、仍继续重试', async () => {
  const db = newDb()
  await bootstrapEmpty(db)
  const a1 = await mkL1(db, 'preference', '主人喜欢喝冰美式')
  const { ctx } = fakeCtx((system) => (system.includes(L2_HINT) ? '永远不输出 JSON' : '{}'))
  for (let i = 1; i <= 5; i++) {
    const r = await runBlocks({ db, ctx, cfg: { enabled: true }, newL1: [a1], now: T0 + i * 1000, log: null })
    assert.equal(r.ok, false)
    assert.equal(r.stuck, i, '第 ' + i + ' 次卡住的 stuck 必须是 ' + i)
    assert.equal(cursorOf(db), 0, '不许自动跳过')
    assert.equal(lastRun(db).stuck, i)
    if (i < 5) assert.ok(!lastRun(db).stuckAlert, '未到 5 次不告警')
  }
  assert.equal(lastRun(db).stuckAlert, true, '第 5 次必须留 stuckAlert')
  // 恢复后前进 ⇒ stuck 归零
  const { ctx: good } = fakeCtx((system, text) => (system.includes(L2_HINT) ? fiveOps(JSON.parse(text).new.map((m) => Number(m.id))) : '{}'))
  const r6 = await runBlocks({ db, ctx: good, cfg: { enabled: true }, newL1: [a1], now: T0 + 6000, log: null })
  assert.equal(r6.ok, true)
  assert.equal(cursorOf(db), a1.id)
  assert.equal(Number(db.prepare("SELECT v FROM meta WHERE k='l2.stuck'").get().v), 0, '前进后 stuck 清零')
})

// ── W4：L3 过滤回退（「现在」保留） ─────────────────────────────────────
test('W4 判别：画像四段模板里的「现在关系状态」不许被打掉；「刚刚/几点」仍过滤', () => {
  const l3 = parseL3(JSON.stringify({ summary: '主人是谁：主人。现在关系状态：稳定。刚刚聊过。现在几点了。我在学着的事：克制。' }))
  assert.equal(l3.ok, true, 'PARSE=' + JSON.stringify(l3))
  assert.ok(l3.summary.includes('现在关系状态：稳定'), '含「现在」的段必须保留：' + l3.summary)
  assert.ok(l3.summary.includes('我在学着的事'), '后面的段也不许被连坐丢掉')
  assert.ok(!l3.summary.includes('刚刚聊过'))
  assert.ok(!l3.summary.includes('几点'))
  // 只有时间流水的整篇 ⇒ 仍然是 all-filtered
  assert.equal(parseL3(JSON.stringify({ summary: '刚刚。现在几点。' })).reason, 'all-filtered')
})

// ── 低优先 L1：ghost-id vs inactive-id ──────────────────────────────────
test('低优先 L1：no-evidence 区分 ghost（库里没有）与 inactive（有但非 active）', async () => {
  const db = newDb()
  await bootstrapEmpty(db)
  const dead = await mkL1(db, 'preference', '主人喜欢洗澡')
  db.prepare("UPDATE memories SET status='superseded' WHERE id=?").run(dead.id)
  const out = applyBlockOps({
    db,
    now: T0,
    ops: [
      { op: 'write', slug: 'preference', text: '主人爱洗澡', evidence: [dead.id] },
      { op: 'write', slug: 'episode', text: '周末去看海', evidence: [987654] },
      { op: 'write', slug: 'method', text: '先问清楚', evidence: [dead.id, 987654] },
    ],
  })
  const bySlug = Object.fromEntries(out.rejected.map((x) => [x.slug, x]))
  assert.equal(bySlug.preference.reason, 'no-evidence')
  assert.deepEqual(bySlug.preference.inactive, [dead.id], 'INACTIVE=' + JSON.stringify(bySlug.preference))
  assert.equal(bySlug.preference.ghost, undefined)
  assert.equal(bySlug.episode.reason, 'no-evidence')
  assert.deepEqual(bySlug.episode.ghost, [987654], 'GHOST=' + JSON.stringify(bySlug.episode))
  assert.deepEqual(bySlug.method.ghost, [987654])
  assert.deepEqual(bySlug.method.inactive, [dead.id], '两类都要能同时报出来')
})

// ── 低优先 L2：块退场给 L3 信号 removed ────────────────────────────────
test('低优先 L2：drop 掉一个块时 L3 入参带 removed:[slug]', async () => {
  const db = newDb()
  await bootstrapEmpty(db)
  const a1 = await mkL1(db, 'preference', '主人喜欢喝冰美式')
  const a2 = await mkL1(db, 'episode', '周末一起看了海')
  const { ctx, calls } = fakeCtx((system, text) => {
    if (!system.includes(L2_HINT)) return JSON.stringify({ summary: 'P' })
    const input = JSON.parse(text)
    return fiveOps(input.new.map((m) => Number(m.id)))
  })
  await runBlocks({ db, ctx, cfg: { enabled: true }, newL1: [a1, a2], now: T0, log: null })
  assert.ok(readBlocks(db).method)
  // 把画像时间推回 4 天前 ⇒ 下一轮 L3 到期；同时模型 drop 掉 method
  db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('l3.lastAt',?)").run(String(T0 - 4 * DAY))
  const a3 = await mkL1(db, 'fact', '主人不爱迟到')
  const { ctx: ctx2, calls: calls2 } = fakeCtx((system, text) => {
    if (!system.includes(L2_HINT)) return JSON.stringify({ summary: 'P2' })
    return JSON.stringify([{ op: 'drop', slug: 'method', reason: '本日无新证据' }])
  })
  const r = await runBlocks({ db, ctx: ctx2, cfg: { enabled: true }, newL1: [a3], now: T0 + DAY, log: null })
  assert.equal(r.l3.ran, true, 'L3=' + JSON.stringify(r.l3))
  const l3in = JSON.parse(calls2.filter((c) => c.system.includes(L3_HINT)).at(-1).text)
  assert.deepEqual(l3in.removed, ['method'], 'L3=' + JSON.stringify(l3in.removed))
  assert.ok(!l3in.blocks.some((b) => b.slug === 'method'), '退场的块不该再出现在 blocks 里')
})

// ── 低优先 L3：坏游标修复到 MAX(id) ────────────────────────────────────
test('低优先 L3：坏游标（abc）修复到 MAX(memories.id)，不吃历史，并记 cursorRepaired', async () => {
  const db = newDb()
  const hist = []
  for (let i = 0; i < 3; i++) hist.push((await mkL1(db, 'fact', `旧事实第${i}条`, T0 - 10 * DAY)).id)
  db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('l2.lastId','abc')").run()
  const fixed = ensureL2Cursor(db, {})
  assert.equal(fixed.cursor, Math.max(...hist))
  assert.equal(fixed.repaired, true)
  db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('l2.lastId','abc')").run()
  const { ctx, calls } = fakeCtx(() => '[]')
  const r = await runBlocks({ db, ctx, cfg: { enabled: true }, now: T0, log: null })
  assert.equal(r.skipped, 'no-input', '历史不该被重新喂给模型')
  assert.equal(l2Calls(calls).length, 0)
  assert.equal(cursorOf(db), Math.max(...hist))
  const rec = lastRun(db)
  assert.equal(rec.cursorRepaired, true, 'REC=' + JSON.stringify(rec))
  assert.equal(rec.reason, 'cursor-repaired')
})

// ── 低优先 L4：被静默丢弃的垃圾条目数 ──────────────────────────────────
test('低优先 L4：混合输出里被丢弃的垃圾条目记进 droppedEntries（不再只记 rejected）', async () => {
  const db = newDb()
  await bootstrapEmpty(db)
  const a1 = await mkL1(db, 'preference', '主人喜欢喝冰美式')
  const { ctx } = fakeCtx((system, text) => (system.includes(L2_HINT)
    ? JSON.stringify([
      { op: 'write', slug: 'preference', text: '主人爱喝冰美式', evidence: [Number(JSON.parse(text).new[0].id)] },
      '这是一条字符串垃圾',
      { nope: 1 },
    ])
    : '{}'))
  const r = await runBlocks({ db, ctx, cfg: { enabled: true }, newL1: [a1], now: T0, log: null })
  assert.equal(r.ok, true)
  assert.equal(r.droppedEntries, 2, 'RES=' + JSON.stringify({ droppedEntries: r.droppedEntries }))
  assert.equal(lastRun(db).droppedEntries, 2)
  assert.equal(lastRun(db).rejected, 0, '垃圾条目不是 rejected（rejected 指合法 op 被硬校验拒）')
})

test.after(() => { try { rmSync(DIR, { recursive: true, force: true }) } catch {} })
