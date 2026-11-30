/**
 * M-004 S5a-v5「RT-31 必改 + 低优先」测试
 * - X1：allowedIds 必须用 fedIds（**双向**：未喂 id 被拒 + 已喂 id 正常落库）
 * - L1：stuckAlert 一条连续段只 warn 一次（6 轮失败 = 1 次）
 * - L2：feed 空 + removed 非空 + L3 到期 ⇒ L3 仍要跑，入参 {blocks:[], current, removed}
 * - L3：meta['l2.stuck'] 与 lastRun.stuck 恒等
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const DIR = mkdtempSync(join(tmpdir(), 'dy-s5a-v5-'))
process.env.DY_MEMORY_DIR = DIR

const { openDb } = await import('../lib/store/db.js')
const { insertMemory } = await import('../lib/store/memories.js')
const { L2_SLUGS, readBlocks, runBlocks } = await import('../lib/consolidate/blocks.js')

const DAY = 86400000
const T0 = Date.parse('2026-11-29T04:10:00+08:00')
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
const mkL1 = async (db, kind, text, at = T0 - 60000) => ({
  id: Number(await insertMemory(db, { kind, text, scopeType: 'owner', createdAt: at, extractorVersion: 'consolidate-v1' })),
  kind, text, confidence: 0.8,
})
const fiveOps = (ids) => JSON.stringify(L2_SLUGS.map((slug, i) => ({ op: 'write', slug, text: `${slug} 的稳定摘要${i}`, evidence: [ids[i % ids.length]] })))
const lastRun = (db) => JSON.parse(db.prepare("SELECT v FROM meta WHERE k='l2.lastRun'").get().v)
const cursorOf = (db) => Number(db.prepare("SELECT v FROM meta WHERE k='l2.lastId'").get()?.v ?? -1)
async function bootstrapEmpty(db, at = T0 - DAY) {
  const { ctx } = fakeCtx(() => '[]')
  return runBlocks({ db, ctx, cfg: { enabled: true }, now: at, log: null })
}

// ── X1：allowedIds 必须用 fedIds（双向） ────────────────────────────────
test('X1 判别（双向）：引用「取出但未喂」的 id ⇒ 整块作废并记 blocked-by-input；引用「已喂」的 id ⇒ 正常落库', async () => {
  const db = newDb()
  await bootstrapEmpty(db)
  const ids = []
  for (let i = 0; i < 210; i++) ids.push((await mkL1(db, 'fact', `积压第${i}条：` + '内容'.repeat(25), T0 - 3600000 + i * 1000)).id)
  const { ctx, calls } = fakeCtx((system, text) => {
    if (!system.includes(L2_HINT)) return '{}'
    const fed = JSON.parse(text).new.map((m) => Number(m.id))
    const unfed = Math.max(...fed) + 1 // 在本批 200 内、但被截断没喂给模型的那个 id
    return JSON.stringify([
      { op: 'write', slug: 'preference', text: '主人爱喝冰美式', evidence: [unfed] },
      { op: 'write', slug: 'episode', text: '周末一起去海边', evidence: [fed[0]] },
    ])
  })
  const r = await runBlocks({ db, ctx, cfg: { enabled: true }, now: T0, log: null })
  const fed = JSON.parse(calls.find((c) => c.system.includes(L2_HINT)).text).new.map((m) => Number(m.id))
  const unfed = Math.max(...fed) + 1
  assert.ok(unfed <= Math.min(...ids) + 200 - 1, '构造前提：该 id 在「本批取出 200」范围内，只是没喂')
  assert.ok(!fed.includes(unfed), '构造前提：该 id 确实没喂给模型')
  const blocks = readBlocks(db)
  assert.equal(blocks.preference, undefined, '未喂 id 的块不许落库（v4 会落）')
  assert.ok(blocks.episode, '已喂 id 的块必须正常落库（不能一改全拒）')
  assert.deepEqual(blocks.episode.evidence, [fed[0]])
  const hit = (lastRun(db).rejectedDetail || []).find((x) => x.reason === 'blocked-by-input')
  assert.ok(hit, 'REJECTED=' + JSON.stringify(lastRun(db).rejectedDetail))
  assert.deepEqual(hit.ids, [unfed])
  assert.equal(r.ok, true)
  assert.equal(r.rejected.length, 1)
  assert.equal(cursorOf(db), Math.max(...fed), '游标仍按已喂推进')
})

// ── L1：stuckAlert 只 warn 一次 ────────────────────────────────────────
test('L1 判别：连续 6 轮失败只告警 1 次；meta.l2.stuck 与 lastRun.stuck 恒等；前进后清零', async () => {
  const db = newDb()
  await bootstrapEmpty(db)
  const a1 = await mkL1(db, 'preference', '主人喜欢喝冰美式')
  const warns = []
  const log = { warn: (m) => warns.push(String(m)), info: () => {} }
  const { ctx } = fakeCtx((system) => (system.includes(L2_HINT) ? '永远不输出 JSON' : '{}'))
  for (let i = 1; i <= 6; i++) {
    const r = await runBlocks({ db, ctx, cfg: { enabled: true }, newL1: [a1], now: T0 + i * 1000, log })
    assert.equal(r.ok, false)
    assert.equal(r.stuck, i)
    const metaStuck = Number(db.prepare("SELECT v FROM meta WHERE k='l2.stuck'").get().v)
    assert.equal(metaStuck, lastRun(db).stuck, 'meta 与 lastRun 必须恒等（第 ' + i + ' 轮）')
    if (i >= 5) assert.equal(lastRun(db).stuckAlert, true)
  }
  const alerts = warns.filter((w) => w.includes('无法前进'))
  assert.equal(alerts.length, 1, '6 轮失败只许告警 1 次：' + JSON.stringify(alerts))
  assert.equal(Number(db.prepare("SELECT v FROM meta WHERE k='l2.stuckWarned'").get().v), 1)
  // 恢复前进 ⇒ stuck / stuckWarned 都清零
  const { ctx: good } = fakeCtx((system, text) => (system.includes(L2_HINT) ? fiveOps(JSON.parse(text).new.map((m) => Number(m.id))) : '{}'))
  const r7 = await runBlocks({ db, ctx: good, cfg: { enabled: true }, newL1: [a1], now: T0 + 7000, log })
  assert.equal(r7.ok, true)
  assert.equal(r7.stuck, 0)
  assert.equal(Number(db.prepare("SELECT v FROM meta WHERE k='l2.stuck'").get().v), 0)
  assert.equal(Number(db.prepare("SELECT v FROM meta WHERE k='l2.stuckWarned'").get().v), 0)
})

// ── L2：feed 空 + removed 非空 + L3 到期 ⇒ L3 要跑 ─────────────────────
test('L2 判别：块全部退场、feed 为空时 L3 仍要跑，入参 {blocks:[], current, removed}', async () => {
  const db = newDb()
  await bootstrapEmpty(db)
  const a1 = await mkL1(db, 'preference', '主人喜欢喝冰美式')
  const a2 = await mkL1(db, 'episode', '周末一起看了海')
  const { ctx } = fakeCtx((system, text) => {
    if (!system.includes(L2_HINT)) return JSON.stringify({ summary: 'P1' })
    const ids = JSON.parse(text).new.map((m) => Number(m.id))
    return fiveOps(ids)
  })
  const r1 = await runBlocks({ db, ctx, cfg: { enabled: true }, newL1: [a1, a2], now: T0, log: null })
  assert.equal(r1.l3.ran, true, '首跑建 5 块 + 画像')
  assert.equal(readBlocks(db).method !== undefined, true)
  // 把「上次成功画像」推到所有块 updatedAt 之后 ⇒ feed 必然为空
  db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('l3.lastAt',?)").run(String(T0 + 3600000))
  db.prepare("INSERT OR REPLACE INTO profiles(speaker_id,summary,updated_at) VALUES('owner','P1',?)").run(T0)
  const a3 = await mkL1(db, 'fact', '主人不爱迟到')
  const { ctx: ctx2, calls: calls2 } = fakeCtx((system) => {
    if (!system.includes(L2_HINT)) return JSON.stringify({ summary: 'P2：主人是谁：主人。' })
    return JSON.stringify([{ op: 'drop', slug: 'method', reason: '本日无新证据' }])
  })
  const r2 = await runBlocks({ db, ctx: ctx2, cfg: { enabled: true, l3: { everyDays: 1 } }, newL1: [a3], now: T0 + 2 * DAY, log: null })
  assert.equal(r2.ok, true)
  assert.deepEqual(r2.removed, ['method'])
  assert.equal(r2.l3.ran, true, 'L3 必须跑（v4 这里 ran=false）：' + JSON.stringify(r2.l3))
  assert.equal(r2.l3.ok, true)
  const l3calls = calls2.filter((c) => c.system.includes(L3_HINT))
  assert.equal(l3calls.length, 1)
  const l3in = JSON.parse(l3calls[0].text)
  assert.deepEqual(l3in.blocks, [], 'feed 为空 ⇒ blocks 是空数组')
  assert.deepEqual(l3in.removed, ['method'])
  assert.equal(l3in.current, 'P1', 'current 画像必须带上')
  assert.equal(db.prepare("SELECT summary FROM profiles WHERE speaker_id='owner'").get().summary, 'P2：主人是谁：主人。')
})

test.after(() => { try { rmSync(DIR, { recursive: true, force: true }) } catch {} })
