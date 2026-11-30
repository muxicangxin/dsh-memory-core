/**
 * M-004 S5a-v3「开闸前必修」测试（RT-29）：R1 零写入 / R2 首启游标（守 L-10）/ Q5 evidence 只认 active
 * + 低优先 Q7 / Q2 / Q4 / R3 / Q1。
 *
 * 判别性口径：每条断言都用「改前会失败」的构造（不看实现常量；不抄期望值）。
 * 全部隔离目录（DY_MEMORY_DIR→mkdtemp）；模型用注入的固定假 ctx。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const DIR = mkdtempSync(join(tmpdir(), 'dy-s5a-v3-'))
process.env.DY_MEMORY_DIR = DIR

const { openDb } = await import('../lib/store/db.js')
const { insertMemory } = await import('../lib/store/memories.js')
const {
  L2_SLUGS, applyBlockOps, countPendingL1, ensureL2Cursor, parseBlockOps, parseL3, pruneBlocks, readBlocks, runBlocks,
} = await import('../lib/consolidate/blocks.js')

const DAY = 86400000
const T0 = Date.parse('2026-11-27T04:10:00+08:00')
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
/** 真实时序里的「打开开关」：空库首启，游标钉在 0 */
async function bootstrapEmpty(db, at = T0 - DAY) {
  const { ctx } = fakeCtx(() => '[]')
  return runBlocks({ db, ctx, cfg: { enabled: true }, now: at, log: null })
}
/** 报告里的机器查询 ①：游标之后还有多少条 consolidate-v1 L1（孤儿） */
const orphanCount = (db) => Number(db.prepare(`SELECT COUNT(*) AS c FROM memories WHERE extractor_version='consolidate-v1'
  AND id > COALESCE((SELECT CAST(v AS INTEGER) FROM meta WHERE k='l2.lastId'),0)`).get().c)

// ── V1（R1）：垃圾数组 ⇒ no-valid-ops 失败，游标不动，下一轮重试成功 ───────
test('V1 判别：模型返回垃圾数组（非空但零合法 op）⇒ 游标不动 + pending/ops 留痕；下一轮重试成功', async () => {
  const db = newDb()
  await bootstrapEmpty(db)
  const a1 = await mkL1(db, 'preference', '主人喜欢喝冰美式')
  const a2 = await mkL1(db, 'episode', '周末一起看了海')
  // 负例：非空数组、全是字符串/未知形状 ⇒ parseBlockOps 必须判失败（v2 会 ok:true + 0 op）
  assert.deepEqual(parseBlockOps('["随便一条字符串",{"nope":1}]'), { ok: false, reason: 'no-valid-ops', skipped: 2 })
  const { ctx: bad } = fakeCtx((system) => (system.includes(L2_HINT) ? '["随便一条字符串",{"nope":1}]' : '{}'))
  const d1 = await runBlocks({ db, ctx: bad, cfg: { enabled: true }, now: T0, log: null })
  assert.equal(d1.ok, false)
  assert.equal(d1.reason, 'no-valid-ops')
  assert.equal(cursorOf(db), 0, '垃圾输出不许推进游标（否则这批 L1 永久不进块）')
  const r1 = lastRun(db)
  assert.equal(r1.ok, false)
  assert.equal(r1.ops, 0)
  assert.equal(r1.noOps, false, '零合法 op 不是「模型说没得改」')
  assert.equal(r1.pending, 2, 'PENDING=' + JSON.stringify(r1))
  assert.equal(r1.attempt, 0, 'Q1：失败记账写本次序号（0），不是下一次')
  assert.equal(Number(db.prepare("SELECT v FROM meta WHERE k='l2.attempt'").get().v), 1, '下次换 requestId')
  assert.equal(countPendingL1(db, cursorOf(db)), 2)

  // 正例：下一轮换好模型 ⇒ 同一批被捞回来并写进块
  const { ctx: good, calls } = fakeCtx((system, text) => (system.includes(L2_HINT) ? fiveOps(JSON.parse(text).new.map((m) => Number(m.id))) : '{}'))
  const d2 = await runBlocks({ db, ctx: good, cfg: { enabled: true }, now: T0 + 60000, log: null })
  assert.equal(d2.ok, true)
  assert.deepEqual(JSON.parse(l2Calls(calls)[0].text).new.map((m) => Number(m.id)), [a1.id, a2.id], '重试必须捞回同一批')
  assert.equal(cursorOf(db), a2.id)
  assert.equal(lastRun(db).pending, 0)
  assert.equal(orphanCount(db), 0)
  assert.ok(readBlocks(db).preference.evidence.includes(a1.id))
})

test('V1 判别：模型明确返回空数组 [] ⇒ 合法 noOps（游标可以推进）但必须留痕', async () => {
  const db = newDb()
  await bootstrapEmpty(db)
  const a1 = await mkL1(db, 'preference', '主人喜欢喝冰美式')
  assert.equal(parseBlockOps('[]').ok, true, '空数组是合法语义')
  const { ctx } = fakeCtx((system) => (system.includes(L2_HINT) ? '[]' : '{}'))
  const r = await runBlocks({ db, ctx, cfg: { enabled: true }, now: T0, log: null })
  assert.equal(r.ok, true)
  assert.equal(r.ops, 0)
  assert.equal(r.noOps, true, 'RES=' + JSON.stringify({ ops: r.ops, noOps: r.noOps }))
  assert.equal(cursorOf(db), a1.id, '明确说没得改才允许推进游标')
  const rec = lastRun(db)
  assert.equal(rec.ops, 0)
  assert.equal(rec.noOps, true)
  assert.equal(rec.pending, 0)
})

test('V1 判别：模型给了 op 但全被硬校验拒掉 ⇒ 不推进游标 + reason=all-rejected', async () => {
  const db = newDb()
  await bootstrapEmpty(db)
  const a1 = await mkL1(db, 'preference', '主人喜欢喝冰美式')
  // 唯一 op 是时间流水块（必被拒）⇒ changed=0、rejected>0
  const { ctx } = fakeCtx((system, text) => (system.includes(L2_HINT)
    ? JSON.stringify([{ op: 'write', slug: 'preference', text: '主人今天中午吃了面', evidence: [Number(JSON.parse(text).new[0].id)] }])
    : '{}'))
  const r = await runBlocks({ db, ctx, cfg: { enabled: true }, now: T0, log: null })
  assert.equal(r.ok, true)
  assert.deepEqual(r.changed, [])
  assert.equal(r.allRejected, true)
  assert.equal(cursorOf(db), 0, '全被拒不许推进游标')
  const rec = lastRun(db)
  assert.equal(rec.reason, 'all-rejected')
  assert.equal(rec.rejected, 1)
  assert.equal(rec.pending, 1)
  assert.equal(readBlocks(db).preference, undefined)
})

// ── V2（R2）：守 L-10，首启不迁历史 ──────────────────────────────────────
test('V2 判别：首启把游标钉在「本次输入之前」——33 条历史 L1 不进 L2 输入', async () => {
  const db = newDb()
  const history = []
  for (let i = 0; i < 33; i++) history.push(await mkL1(db, 'preference', `历史偏好第${i}条`, T0 - 30 * DAY + i * 1000))
  const new1 = await mkL1(db, 'preference', '主人今天开始喝美式', T0 - 60000)
  const new2 = await mkL1(db, 'episode', '今天一起整理了书架', T0 - 50000)
  const { ctx, calls } = fakeCtx((system, text) => (system.includes(L2_HINT) ? fiveOps(JSON.parse(text).new.map((m) => Number(m.id))) : '{}'))
  const r = await runBlocks({ db, ctx, cfg: { enabled: true }, newL1: [new1, new2], now: T0, log: null })
  assert.equal(r.ok, true)
  assert.equal(r.bootstrapped, true)
  const sent = JSON.parse(l2Calls(calls)[0].text).new.map((m) => Number(m.id))
  assert.deepEqual(sent, [new1.id, new2.id], '只喂开启之后入库的 L1（L-10 不迁历史）：' + JSON.stringify(sent))
  assert.ok(!sent.some((id) => history.some((h) => h.id === id)), '33 条历史一条都不许进输入')
  assert.equal(cursorOf(db), new2.id)
  const rec = lastRun(db)
  assert.equal(rec.bootstrapped, true, '首启必须留痕')
  assert.equal(rec.pending, 0)
  for (const slug of L2_SLUGS) {
    for (const id of readBlocks(db)[slug]?.evidence ?? []) {
      assert.ok(!history.some((h) => h.id === id), `历史 id ${id} 不许进 ${slug} 的 evidence`)
    }
  }
})

test('V2 判别：没有 legacy 输入时游标 = MAX(memories.id)，历史同样不进 L2', async () => {
  const db = newDb()
  const hist = []
  for (let i = 0; i < 5; i++) hist.push(await mkL1(db, 'fact', `旧事实第${i}条`, T0 - 10 * DAY))
  const { ctx: idle } = fakeCtx(() => '[]')
  const r = await runBlocks({ db, ctx: idle, cfg: { enabled: true }, now: T0, log: null })
  assert.equal(r.bootstrapped, true)
  assert.equal(cursorOf(db), Math.max(...hist.map((h) => h.id)))
  assert.equal(lastRun(db).reason, 'bootstrap')
  assert.equal(lastRun(db).pending, 0)
  assert.equal(ensureL2Cursor(db).bootstrapped, false, '第二次就不该再 bootstrap')
})

// ── V3（Q5）：evidence 只认 active ───────────────────────────────────────
test('V3 判别：superseded 的记忆不能被写进新块 evidence', async () => {
  const db = newDb()
  await bootstrapEmpty(db)
  const dead = await mkL1(db, 'preference', '主人喜欢洗澡')
  const live = await mkL1(db, 'episode', '周末一起看了海')
  db.prepare("UPDATE memories SET status='superseded' WHERE id=?").run(dead.id)
  const { ctx } = fakeCtx((system, text) => {
    if (!system.includes(L2_HINT)) return '{}'
    const ids = JSON.parse(text).new.map((m) => Number(m.id))
    return JSON.stringify([
      { op: 'write', slug: 'preference', text: '主人爱洗澡', evidence: [dead.id] },
      { op: 'write', slug: 'episode', text: '周末一起去海边', evidence: [live.id] },
    ])
  })
  const r = await runBlocks({ db, ctx, cfg: { enabled: true }, newL1: [dead, live], now: T0, log: null })
  const blocks = readBlocks(db)
  assert.equal(blocks.preference, undefined, 'superseded 的 id 不许落进新块')
  assert.ok(blocks.episode, 'active 的 id 正常')
  const hit = (lastRun(db).rejectedDetail || []).find((x) => x.slug === 'preference')
  assert.ok(hit, 'REJECTED=' + JSON.stringify(lastRun(db).rejectedDetail))
  assert.equal(hit.reason, 'no-evidence')
  // prune：现有块的证据变成 superseded 时会被收缩/退场
  db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('l2.relation',?)").run(JSON.stringify({ text: '主人爱洗澡', evidence: [dead.id], updatedAt: 1, heat: 1, version: 1 }))
  const pruned = pruneBlocks(db, readBlocks(db), { now: T0 + 1000 })
  assert.deepEqual(pruned.dropped, [{ slug: 'relation', reason: 'evidence-gone' }])
  assert.equal(pruned.blocks.relation, undefined)
  // countPending 也只算 active（dead 已 superseded ⇒ 只剩 live 这一条）
  assert.equal(countPendingL1(db, 0), 1, 'pending 只数 active（superseded 的 dead 被排除）')
})

// ── Q2 / Q4 / R3 ─────────────────────────────────────────────────────────
test('Q4 判别：prune 只 bump heat/version，不动 updatedAt（否则块会假「变新」而重进 L3）', async () => {
  const db = newDb()
  const a = await mkL1(db, 'preference', '主人喜欢喝冰美式')
  const b = await mkL1(db, 'episode', '周末一起看了海')
  db.prepare('DELETE FROM memories WHERE id=?').run(a.id)
  const base = { preference: { text: '主人爱喝冰美式', evidence: [a.id, b.id], updatedAt: 111, heat: 1, version: 1 } }
  const out = pruneBlocks(db, base, { now: 999999 })
  assert.deepEqual(out.blocks.preference.evidence, [b.id])
  assert.equal(out.blocks.preference.updatedAt, 111, 'updatedAt 必须保持原值（不 bump）')
  assert.equal(out.blocks.preference.version, 2, 'version 要 bump（内容确实变了）')
  assert.equal(out.blocks.preference.heat, 2)
})

test('R3 判别（v4 W4 回退）：L3 只滤「刚刚/几点」时刻词，「现在」必须保留（四段模板含「现在关系状态」）', () => {
  const l3 = parseL3(JSON.stringify({ summary: '主人是谁：主人。主人现在在改记忆插件。刚刚聊过。现在几点了。说话直接。' }))
  assert.equal(l3.ok, true)
  assert.equal(l3.summary, '主人是谁：主人。主人现在在改记忆插件。说话直接。', 'L3=' + l3.summary)
  const out = applyBlockOps({ db: newDb(), ops: [{ op: 'write', slug: 'preference', text: '主人现在改喝美式了', evidence: [1] }] })
  // 块层缺 evidence 会作废；这里只验证「不是被 transient 拦」的理由
  assert.equal(out.rejected[0].reason, 'no-evidence', '块层不该再用「现在」拦文案：' + JSON.stringify(out.rejected))
})

// ── Q1：失败记账的 attempt 是本次序号（与账本行一致） ────────────────────
test('Q1 判别：连续失败两次，lastRun.attempt 依序为 0、1（本次），meta 里是 1、2（下次）', async () => {
  const db = newDb()
  await bootstrapEmpty(db)
  const a1 = await mkL1(db, 'preference', '主人喜欢喝冰美式')
  const { ctx } = fakeCtx((system) => (system.includes(L2_HINT) ? '不是 JSON' : '{}'))
  const r1 = await runBlocks({ db, ctx, cfg: { enabled: true }, now: T0, log: null })
  assert.equal(lastRun(db).attempt, 0)
  assert.equal(Number(db.prepare("SELECT v FROM meta WHERE k='l2.attempt'").get().v), 1)
  const r2 = await runBlocks({ db, ctx, cfg: { enabled: true }, now: T0 + 1000, log: null })
  assert.equal(lastRun(db).attempt, 1, '第二次失败记账写 1（本次），不是 2')
  assert.equal(Number(db.prepare("SELECT v FROM meta WHERE k='l2.attempt'").get().v), 2)
  assert.equal(r2.ok, false)
  assert.equal(cursorOf(db), 0)
})

test.after(() => { try { rmSync(DIR, { recursive: true, force: true }) } catch {} })
