/**
 * M-004 S5a-v2 修复测试（RT-28 四条必改 M1–M4 + 低优先 L1–L4 + M5 覆盖缺口）。
 *
 * 全部隔离目录（DY_MEMORY_DIR→mkdtemp）；模型用注入的固定假 ctx，
 * 验证的是「装配 + 硬校验 + 落库形状」，不是模型质量。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const DIR = mkdtempSync(join(tmpdir(), 'dy-s5a-v2-'))
process.env.DY_MEMORY_DIR = DIR

const { openDb } = await import('../lib/store/db.js')
const { insertMemory } = await import('../lib/store/memories.js')
const {
  L2_SLUGS, applyBlockOps, buildL2Input, collectL3Feed, gatherFreshL1, parseBlockOps, parseL3, readBlocks, runBlocks, shouldRunL3,
} = await import('../lib/consolidate/blocks.js')
const { recordWeeklyRun, runWeeklyAndRecord, shouldRunWeekly } = await import('../lib/consolidate/weekly.js')

const DAY = 86400000
const T0 = Date.parse('2026-11-26T04:10:00+08:00')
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
const l3Calls = (calls) => calls.filter((c) => c.system.includes(L3_HINT))

/** 带 consolidate 抽取器版本的 L1（游标只认这一批） */
const mkL1 = async (db, kind, text, at = T0 - 60000) => ({
  id: Number(await insertMemory(db, { kind, text, scopeType: 'owner', createdAt: at, extractorVersion: 'consolidate-v1' })),
  kind, text, confidence: 0.8,
})
const fiveOps = (ids, override = {}) => JSON.stringify(L2_SLUGS.map((slug, i) => ({
  op: 'write', slug, ...(override[slug] ?? { text: `${slug} 的稳定摘要${i}`, evidence: [ids[i % ids.length]] }),
})))

// ── M1：L3 输入契约（按块时间戳取变化 + current 进 prompt） ─────────────────
test('M1 L3：非到期日改的块会进入下一次到期画像的输入（D2 只改 preference、D5 只改 episode），且 current 必须带上', async () => {
  const db = newDb()
  const now = T0
  const a1 = await mkL1(db, 'preference', '主人喜欢喝冰美式')
  const a2 = await mkL1(db, 'episode', '周末一起看了海')
  // 每次 L2 只改指定的那个块 —— 这样 Day5 的 changed 只有 episode，
  // 「Day2 改的 preference 仍在 feed 里」才是有判别力的断言（v1 的 changedSlugs 形态会丢掉它）
  let round = 0
  const { ctx, calls } = fakeCtx((system, text) => {
    if (!system.includes(L2_HINT)) return JSON.stringify({ summary: round === 1 ? 'P1：主人是谁：主人。' : 'P2' })
    round += 1
    const ids = JSON.parse(text).new.map((m) => Number(m.id))
    if (round === 1) return fiveOps(ids) // Day1：建 5 块
    if (round === 2) return JSON.stringify([{ op: 'write', slug: 'preference', text: '主人改喝美式了', evidence: [ids[0]] }]) // Day2
    return JSON.stringify([{ op: 'write', slug: 'episode', text: '周末去山里了', evidence: [ids[0]] }]) // Day5
  })
  const cfg = { enabled: true, l3: { everyDays: 3 } }
  const d1 = await runBlocks({ db, ctx, cfg, newL1: [a1, a2], now, log: null })
  assert.equal(d1.changed.length, 5)
  assert.equal(d1.l3.ran, true, '首跑要有画像：' + JSON.stringify(d1.l3))
  const lastAt1 = Number(db.prepare("SELECT v FROM meta WHERE k='l3.lastAt'").get().v)

  // Day2：只改 preference，距上次画像 1 天 < 3 ⇒ 不到期
  const b1 = await mkL1(db, 'preference', '主人现在改喝美式')
  const d2 = await runBlocks({ db, ctx, cfg, newL1: [b1], now: now + DAY, log: null })
  assert.deepEqual(d2.changed, ['preference'], 'CHANGED2=' + JSON.stringify(d2.changed))
  assert.equal(d2.l3.ran, false, 'Day2 画像不许跑')
  assert.equal(Number(db.prepare("SELECT v FROM meta WHERE k='l3.lastAt'").get().v), lastAt1, 'lastAt 不动')

  // Day5（+4 天）：只改 episode，画像到期
  const c1 = await mkL1(db, 'episode', '周末又去山里')
  const d5 = await runBlocks({ db, ctx, cfg, newL1: [c1], now: now + 4 * DAY, log: null })
  assert.deepEqual(d5.changed, ['episode'], 'CHANGED5=' + JSON.stringify(d5.changed))
  assert.equal(d5.l3.ran, true, 'L3=' + JSON.stringify(d5.l3))
  const l3in = JSON.parse(l3Calls(calls).at(-1).text)
  const fedSlugs = l3in.blocks.map((b) => b.slug)
  assert.ok(fedSlugs.includes('episode'), '本次改的 episode 要在：' + JSON.stringify(fedSlugs))
  assert.ok(fedSlugs.includes('preference'), 'Day2（非到期日）改的 preference 必须仍在 feed 里：' + JSON.stringify(fedSlugs))
  assert.ok(!fedSlugs.includes('method'), 'Day1 之后没变过的块不必重喂：' + JSON.stringify(fedSlugs))
  assert.equal(l3in.current, 'P1：主人是谁：主人。', 'current 画像必须进输入')
  const hist = JSON.parse(db.prepare("SELECT v FROM meta WHERE k='l3.history'").get().v)
  assert.equal(hist.length, 2)
  assert.deepEqual(hist[1].changedBlocks.sort(), ['episode', 'preference'])
})

// ── M2：库内游标（L1 孤儿回收） ────────────────────────────────────────────
test('M2 游标：L2 失败一次不推进 l2.lastId，下一轮把孤儿 L1 捞回来并写进 evidence', async () => {
  const db = newDb()
  // 真实时序：先「打开开关」（空库首启，游标钉在 0），之后日结才往库里插 L1
  const { ctx: idle } = fakeCtx(() => '[]')
  const boot = await runBlocks({ db, ctx: idle, cfg: { enabled: true }, now: T0 - DAY, log: null })
  assert.equal(boot.bootstrapped, true)
  const bootRun = JSON.parse(db.prepare("SELECT v FROM meta WHERE k='l2.lastRun'").get().v)
  assert.equal(bootRun.reason, 'bootstrap')
  assert.equal(bootRun.bootstrapped, true)
  assert.equal(Number(db.prepare("SELECT v FROM meta WHERE k='l2.lastId'").get().v), 0)
  const a1 = await mkL1(db, 'preference', '主人喜欢喝冰美式')
  const a2 = await mkL1(db, 'episode', '周末一起看了海')
  // Day1：模型输出非 JSON ⇒ L2 失败
  const { ctx: bad } = fakeCtx((system) => (system.includes(L2_HINT) ? '抱歉，我不输出 JSON' : '{}'))
  const d1 = await runBlocks({ db, ctx: bad, cfg: { enabled: true }, now: T0, log: null })
  assert.equal(d1.ok, false)
  assert.equal(d1.reason, 'parse')
  // v3（R2）：首启会把游标钉在「本次输入之前」= min(legacy)-1，这里 a1 是最小 legacy ⇒ a1.id-1
  assert.equal(Number(db.prepare("SELECT v FROM meta WHERE k='l2.lastId'").get().v), 0, '失败不许推进游标')
  const run1 = JSON.parse(db.prepare("SELECT v FROM meta WHERE k='l2.lastRun'").get().v)
  assert.equal(run1.ok, false)
  assert.equal(run1.reason, 'parse')
  assert.equal(run1.pending, 2, '失败后 pending=2 条待巩固')
  assert.equal(run1.cursor, 0, '失败不许推进游标')
  assert.equal(d1.l3.ran, false, 'L2 失败时不跑画像')

  // Day2：恢复；不传 newL1，全靠库里游标把 Day1 的两条捞回来
  const { ctx: good, calls } = fakeCtx((system, text) => {
    if (system.includes(L2_HINT)) {
      const ids = JSON.parse(text).new.map((m) => Number(m.id))
      return fiveOps(ids)
    }
    return JSON.stringify({ summary: 'P2' })
  })
  const d2 = await runBlocks({ db, ctx: good, cfg: { enabled: true }, now: T0 + DAY, log: null })
  assert.equal(d2.ok, true, 'ERR=' + JSON.stringify(d2.reason ?? ''))
  const sent = JSON.parse(l2Calls(calls)[0].text).new.map((m) => Number(m.id))
  assert.deepEqual(sent, [a1.id, a2.id], '孤儿 L1 必须回到输入：' + JSON.stringify(sent))
  const pref = readBlocks(db).preference
  const epi = readBlocks(db).episode
  assert.ok(pref.evidence.includes(a1.id), 'PREf=' + JSON.stringify(pref))
  assert.ok(epi.evidence.includes(a2.id), 'EPI=' + JSON.stringify(epi))
  assert.equal(Number(db.prepare("SELECT v FROM meta WHERE k='l2.lastId'").get().v), Math.max(a1.id, a2.id), '成功后游标推进到本批最大 id')
  // 孤儿口径（报告里的机器可查查询 ①）：游标之后的 consolidate-v1 L1 恒为 0
  const orphan = db.prepare(`SELECT COUNT(*) c FROM memories WHERE extractor_version='consolidate-v1'
    AND id > COALESCE((SELECT CAST(v AS INTEGER) FROM meta WHERE k='l2.lastId'),0)`).get().c
  assert.equal(Number(orphan), 0, '游标之后不应再有未处理的 L1')
})

test('M2 负例：游标存在时不会重复吃老 L1；l1Batch 上限生效', async () => {
  const db = newDb()
  const a = await mkL1(db, 'preference', '主人喜欢喝冰美式')
  db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('l2.lastId',?)").run(String(a.id))
  const g = gatherFreshL1({ db, legacy: [], batch: 200 })
  assert.deepEqual(g.fresh, [], '游标之后的空批')
  const b = await mkL1(db, 'fact', '主人不爱迟到')
  assert.deepEqual(gatherFreshL1({ db, legacy: [], batch: 200 }).fresh.map((m) => m.id), [b.id])
  assert.deepEqual(gatherFreshL1({ db, legacy: [], batch: 1 }).fresh.map((m) => m.id), [b.id], 'batch=1 只取一条')
})

// ── M3：evidence 必须在本次输入域里 ───────────────────────────────────────
test('M3 evidence 越界：库里存在但不在本次输入、也不是已有证据的 id ⇒ 整块作废并记 blocked-by-input', async () => {
  const db = newDb()
  const old1 = await mkL1(db, 'preference', '主人喜欢喝冰美式')
  const in1 = await mkL1(db, 'episode', '周末一起看了海')
  db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('l2.lastId',?)").run(String(old1.id)) // 只让 in1 落在游标之后
  const { ctx } = fakeCtx((system) => {
    if (!system.includes(L2_HINT)) return '{}'
    // 负：evidence 指向库里有、但不在本次输入的老 id；正：另一个块用输入里的 id
    return JSON.stringify([
      { op: 'write', slug: 'preference', text: '主人爱喝冰美式', evidence: [old1.id] },
      { op: 'write', slug: 'episode', text: '周末一起去海边', evidence: [in1.id] },
    ])
  })
  const r = await runBlocks({ db, ctx, cfg: { enabled: true }, now: T0, log: null })
  assert.equal(r.ok, true)
  const blocks = readBlocks(db)
  assert.equal(blocks.preference, undefined, '越界证据的块不许落库')
  assert.ok(blocks.episode, '输入域内的证据照常落库')
  const detail = JSON.parse(db.prepare("SELECT v FROM meta WHERE k='l2.lastRun'").get().v)
  const hit = (detail.rejectedDetail || []).find((x) => x.reason === 'blocked-by-input')
  assert.ok(hit, 'REJECTED=' + JSON.stringify(detail.rejectedDetail))
  assert.deepEqual(hit.ids, [old1.id])
  // 纯函数层再验一次：传 allowedIds 时同样拦
  const out = applyBlockOps({ db, ops: [{ op: 'write', slug: 'method', text: '先问清楚再动手', evidence: [old1.id] }], allowedIds: new Set([in1.id]) })
  assert.deepEqual(out.rejected[0].reason, 'blocked-by-input')
  // 不传 allowedIds（兼容旧调用）时只校验库内存在
  const out2 = applyBlockOps({ db, ops: [{ op: 'write', slug: 'method', text: '先问清楚再动手', evidence: [old1.id] }] })
  assert.equal(out2.rejected.length, 0)
  assert.deepEqual(out2.changed, ['method'])
})

// ── M4：时间流水正则收窄 + 明细落库 ───────────────────────────────────────
test('M4 「主人晚上喜欢散步」不再被作废；「今天晚上很累」仍拒且明细可查', async () => {
  const db = newDb()
  const id1 = (await mkL1(db, 'preference', '主人晚上喜欢散步')).id
  const out = applyBlockOps({
    db,
    now: T0,
    ops: [
      { op: 'write', slug: 'preference', text: '主人晚上喜欢散步', evidence: [id1] },
      { op: 'write', slug: 'episode', text: '主人今天晚上很累', evidence: [id1] },
      { op: 'write', slug: 'relation', text: '主人上午爱喝茶', evidence: [id1] },
    ],
  })
  assert.ok(out.blocks.preference, '稳定习惯（晚上）不许再被当流水作废')
  assert.equal(out.blocks.episode, undefined, '今天 = 流水，仍要拒')
  assert.ok(out.blocks.relation, '上午也不再被误杀')
  assert.deepEqual(out.rejected.map((x) => x.reason), ['transient-text'])
  // runBlocks 层：明细要落库（不再只有计数）
  const { ctx } = fakeCtx((system) => (system.includes(L2_HINT)
    ? JSON.stringify([
      { op: 'write', slug: 'preference', text: '主人晚上喜欢散步', evidence: [id1] },
      { op: 'write', slug: 'episode', text: '主人今天晚上很累', evidence: [id1] },
    ])
    : '{}'))
  await runBlocks({ db, ctx, cfg: { enabled: true }, newL1: [{ id: id1, kind: 'preference', text: '主人晚上喜欢散步', confidence: 0.8 }], now: T0, log: null })
  const detail = JSON.parse(db.prepare("SELECT v FROM meta WHERE k='l2.lastRun'").get().v)
  assert.ok(Array.isArray(detail.rejectedDetail) && detail.rejectedDetail.length >= 1, 'DETAIL=' + JSON.stringify(detail.rejectedDetail))
  assert.equal(detail.rejectedDetail[0].reason, 'transient-text')
  assert.equal(detail.rejected, 1)
})

// ── L1：幂等「真路径」（模型真被调第二次，运算结果与库内完全一致 ⇒ 不动） ──
test('L1 幂等真路径：新 L1 触发第二次真调用，模型给同样 text/evidence ⇒ changed=[] 且 version/heat/updatedAt 不涨', async () => {
  const db = newDb()
  const a1 = await mkL1(db, 'preference', '主人喜欢喝冰美式')
  let n = 0
  const { ctx, calls } = fakeCtx((system, text) => {
    if (!system.includes(L2_HINT)) return JSON.stringify({ summary: 'P' })
    n += 1
    const input = JSON.parse(text)
    const ids = input.new.map((m) => Number(m.id))
    // 第一次：把 5 个块建出来；第二次：**照着现有块原样回写**（表达式与库内完全一致）
    if (!input.blocks.length) return fiveOps(ids, { preference: { text: '主人爱喝冰美式', evidence: [a1.id] } })
    return JSON.stringify(input.blocks.map((b) => ({ op: 'write', slug: b.slug, text: b.text, evidence: b.evidence })))
  })
  const r1 = await runBlocks({ db, ctx, cfg: { enabled: true }, newL1: [a1], now: T0, log: null })
  assert.equal(r1.changed.length, 5)
  const snap = JSON.parse(db.prepare("SELECT v FROM meta WHERE k='l2.preference'").get().v)
  const a2 = await mkL1(db, 'fact', '主人不爱迟到')
  const r2 = await runBlocks({ db, ctx, cfg: { enabled: true }, newL1: [a2], now: T0 + 1000, log: null })
  assert.equal(n, 2, '第二次必须是真调用（不是账本重放/早退）')
  assert.deepEqual(r2.changed, [], 'CHANGED=' + JSON.stringify(r2.changed))
  const after = JSON.parse(db.prepare("SELECT v FROM meta WHERE k='l2.preference'").get().v)
  assert.deepEqual(after, snap, 'version/heat/updatedAt 都不许涨')
  assert.equal(after.version, 1)
  assert.equal(after.heat, 1)
  assert.equal(after.updatedAt, snap.updatedAt)
  const detail = JSON.parse(db.prepare("SELECT v FROM meta WHERE k='l2.lastRun'").get().v)
  assert.equal(detail.changed, 0)
  assert.equal(detail.ok, true)
})

// ── L2：周结失败不推进 marker ─────────────────────────────────────────────
test('L2 周结：成功才推进 weeklyLastAt；失败（ok=false）不推进，下次 tick 还能重试', () => {
  const goodDb = newDb()
  const ok = runWeeklyAndRecord({ db: goodDb, cfg: { enabled: true, dryRun: true }, now: T0, dataDir: '', log: null })
  assert.equal(ok.ok, true)
  assert.equal(Number(goodDb.prepare("SELECT v FROM meta WHERE k='consolidate.weeklyLastAt'").get().v), T0)
  assert.equal(shouldRunWeekly({ db: goodDb, cfg: { enabled: true }, now: T0 + DAY }).run, false)

  // 坏库：把 memories 表弄没 ⇒ weeklyConsolidate 抛错 ⇒ ok=false，marker 不写
  const broken = newDb()
  broken.exec('DROP TABLE memories')
  const bad = runWeeklyAndRecord({ db: broken, cfg: { enabled: true, dryRun: true }, now: T0, dataDir: '', log: null })
  assert.equal(bad.ok, false, 'BAD=' + JSON.stringify(bad))
  assert.equal(broken.prepare("SELECT v FROM meta WHERE k='consolidate.weeklyLastAt'").get(), undefined, '失败不许推进 marker')
  assert.equal(shouldRunWeekly({ db: broken, cfg: { enabled: true }, now: T0 + 3600000 }).run, true, '失败后下次 tick 仍是 due')
})

// ── L3（低优先）：没有新 L1 但画像到期 ⇒ 仍要跑 ───────────────────────────
test('L3 低优先：没有新 L1、画像到期且块有变化 ⇒ 不早退，仍跑画像', async () => {
  const db = newDb()
  const a1 = await mkL1(db, 'preference', '主人喜欢喝冰美式')
  const { ctx, calls } = fakeCtx((system, text) => (system.includes(L2_HINT) ? fiveOps(JSON.parse(text).new.map((m) => Number(m.id))) : JSON.stringify({ summary: 'P1' })))
  await runBlocks({ db, ctx, cfg: { enabled: true }, newL1: [a1], now: T0, log: null })
  // 模拟「上次画像停在 4 天前」+ 块在之后被动过
  db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('l3.lastAt',?)").run(String(T0 - 4 * DAY))
  const before = l2Calls(calls).length
  const r = await runBlocks({ db, ctx, cfg: { enabled: true }, newL1: [], now: T0, log: null })
  assert.equal(l2Calls(calls).length, before, '没有新 L1 ⇒ 不调 L2 模型')
  assert.equal(r.changed.length, 0)
  assert.equal(r.l3.ran, true, 'L3=' + JSON.stringify(r.l3))
  assert.equal(r.l3.ok, true)
})

// ── L4：矛盾明细落库 ─────────────────────────────────────────────────────
test('L4 矛盾：合法 conflict 进 l2.lastRun.conflictsDetail（不写 conflict_queue）', async () => {
  const db = newDb()
  const a = await mkL1(db, 'preference', '主人喜欢洗澡')
  const b = await mkL1(db, 'preference', '主人不爱洗澡')
  const { ctx } = fakeCtx((system) => (system.includes(L2_HINT)
    ? JSON.stringify([
      { op: 'write', slug: 'preference', text: '洗澡这件事（旧：喜欢；新：不爱）', evidence: [a.id, b.id] },
      { op: 'conflict', a: a.id, b: b.id, why: '喜欢/不爱相反' },
    ])
    : '{}'))
  const r = await runBlocks({ db, ctx, cfg: { enabled: true }, newL1: [a, b], now: T0, log: null })
  assert.equal(r.conflicts.length, 1)
  const detail = JSON.parse(db.prepare("SELECT v FROM meta WHERE k='l2.lastRun'").get().v)
  assert.equal(detail.conflicts, 1)
  assert.deepEqual(detail.conflictsDetail, [{ a: a.id, b: b.id, why: '喜欢/不爱相反' }])
  assert.equal(db.prepare('SELECT COUNT(*) c FROM conflict_queue').get().c, 0, '不往 conflict_queue 塞模型判断')
})

// ── M5：prompt 允许的 op 分支与解析边界（覆盖缺口） ───────────────────────
test('M5 merge 成功：from 块退场、目标块落库、dropped 明细可查', async () => {
  const db = newDb()
  const ev1 = (await mkL1(db, 'relation', '主人与汐是伙伴')).id
  const base = {
    relation: { text: '主人与汐是伙伴', evidence: [11], updatedAt: 1, heat: 1, version: 1 },
    preference: { text: '主人爱喝冰美式', evidence: [12], updatedAt: 1, heat: 1, version: 1 },
  }
  const parsedOps = parseBlockOps(JSON.stringify([{ op: 'merge', from: ['relation'], into: 'agreement', text: '彼此的约定：伙伴关系', evidence: [ev1] }]))
  assert.equal(parsedOps.ok, true)
  assert.equal(parsedOps.ops[0].slug, 'agreement', 'parseBlockOps 必须把 into 归一到 slug')
  const out = applyBlockOps({ db, now: 1000, base, ops: parsedOps.ops })
  assert.ok(out.blocks.agreement, 'MERGE=' + JSON.stringify(out.blocks))
  assert.equal(out.blocks.relation, undefined, 'from 块必须退场')
  assert.deepEqual(out.dropped, [{ slug: 'relation', reason: 'merged-into:agreement' }])
  assert.deepEqual(out.changed.sort(), ['agreement'])
})

test('M5 drop 成功：块退场 + dropped 明细', () => {
  const db = newDb()
  const base = { method: { text: '先问清楚再动手', evidence: [21], updatedAt: 1, heat: 1, version: 1 } }
  const out = applyBlockOps({ db, now: 1000, base, ops: [{ op: 'drop', slug: 'method', reason: '本日无新证据' }] })
  assert.equal(out.blocks.method, undefined)
  assert.deepEqual(out.dropped, [{ slug: 'method', reason: '本日无新证据' }])
})

test('M5 conflict 合法路径：进 conflicts；非法 id 进 rejected.bad-evidence', async () => {
  const db = newDb()
  const a = await mkL1(db, 'preference', '主人喜欢洗澡')
  const b = await mkL1(db, 'preference', '主人不爱洗澡')
  const ok = applyBlockOps({ db, now: T0, ops: [{ op: 'conflict', a: a.id, b: b.id, why: '相反' }] })
  assert.deepEqual(ok.conflicts, [{ a: a.id, b: b.id, why: '相反' }])
  const bad = applyBlockOps({ db, now: T0, ops: [{ op: 'conflict', a: 99999, b: b.id, why: 'x' }] })
  assert.deepEqual(bad.conflicts, [])
  assert.equal(bad.rejected[0].reason, 'bad-evidence')
})

test('M5 empty-text / unknown-op / bad-slug 分支各自记账', () => {
  const db = newDb()
  const out = applyBlockOps({
    db,
    ops: [
      { op: 'write', slug: 'preference', text: '   ', evidence: [1] },
      { op: 'rename', slug: 'preference' },
      { op: 'write', slug: 'todo', text: '不该存在的块', evidence: [1] },
    ],
  })
  assert.deepEqual(out.rejected.map((x) => x.reason), ['empty-text', 'unknown-op', 'bad-slug'])
  assert.deepEqual(out.changed, [])
})

test('M5 readBlocks 坏 JSON / 空 text 不抛；parseL3 全过滤返回 all-filtered', () => {
  const db = newDb()
  db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('l2.preference','{不是JSON')").run()
  db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('l2.episode','{\"text\":\"   \",\"evidence\":[1]}')").run()
  db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('l2.method','{\"text\":\"先问清楚\",\"evidence\":[3],\"updatedAt\":5,\"heat\":1,\"version\":1}')").run()
  const blocks = readBlocks(db)
  assert.deepEqual(Object.keys(blocks), ['method'], 'BLOCKS=' + JSON.stringify(blocks))
  assert.equal(blocks.method.text, '先问清楚')
  assert.deepEqual(parseL3(JSON.stringify({ summary: '今天中午吃了面。（旧：a；新：b）。' })).reason, 'all-filtered')
  assert.deepEqual(parseL3('{}').reason, 'all-filtered', '空 summary 也是 all-filtered')
})

test('M5 buildL2Input 超预算截断：仍是合法 JSON，blocks 全留，v4 改为「保最旧、丢最新」', () => {
  const blocks = Object.fromEntries(L2_SLUGS.map((slug) => [slug, { text: `${slug} 的块`, evidence: [1], updatedAt: 1, heat: 1, version: 1 }]))
  const fresh = Array.from({ length: 50 }, (_, i) => ({ id: i + 1, kind: 'fact', text: 'x'.repeat(60), confidence: 0.8 }))
  const out = buildL2Input({ fresh, blocks, maxInputChars: 1000 })
  assert.ok(out.length <= 1000, 'LEN=' + out.length)
  const parsed = JSON.parse(out)
  assert.equal(parsed.blocks.length, 5, 'blocks 必须全留')
  assert.ok(parsed.new.length < 50, 'NEW=' + parsed.new.length)
  assert.equal(parsed.new[0].id, 1, 'v4 W1：保留最旧（游标只推进到真正喂过的位置）')
  // 小输入原样返回
  const small = buildL2Input({ fresh: fresh.slice(0, 2), blocks: {}, maxInputChars: 8000 })
  assert.equal(JSON.parse(small).new.length, 2)
})

test('M5 collectL3Feed：只按块 updatedAt 与 lastAt 比，矛盾块排除', () => {
  const blocks = {
    preference: { text: '早于上次画像', evidence: [1], updatedAt: 100, heat: 1, version: 1 },
    episode: { text: '上次画像之后变的', evidence: [2], updatedAt: 300, heat: 1, version: 1 },
    agreement: { text: '矛盾（旧：远；新：近）', evidence: [3], updatedAt: 400, heat: 1, version: 1 },
  }
  assert.deepEqual(collectL3Feed({ blocks, lastAt: 200 }), ['episode'])
  assert.deepEqual(collectL3Feed({ blocks, lastAt: 0 }).sort(), ['episode', 'preference'], '首次（lastAt=0）除矛盾块外全喂')
})

test.after(() => { try { rmSync(DIR, { recursive: true, force: true }) } catch {} })
