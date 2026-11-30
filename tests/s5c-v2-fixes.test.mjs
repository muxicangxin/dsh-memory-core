/**
 * S5c-v2 重启前必修测试（RT-34）
 * - X1：衰减锚点不看 updated_at（非访问型写入不许把「多久没被想起」重置）
 * - X2：衰减旋钮三处调用点都生效（asof / hits 注入 / recall 工具）
 * - X3：shrink 不允许「吃掉」removed 信号（pendingRemoved 全生命周期）
 * - L1/L2/L4：touchAccess 返回 acceptedIds；archived 只在 changes>0 计数；归档按 id 去重
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const DIR = mkdtempSync(join(tmpdir(), 'dy-s5c-v2-'))
process.env.DY_MEMORY_DIR = DIR

const { openDb } = await import('../lib/store/db.js')
const { insertMemory } = await import('../lib/store/memories.js')
const { recall, decayWeightOf } = await import('../lib/recall/recall.js')
const { applyClarityPlan } = await import('../lib/clarity.js')
const { touchAccess } = await import('../lib/inject/access.js')
const { L2_SLUGS, runBlocks } = await import('../lib/consolidate/blocks.js')

const DAY = 86400000
const NOW = Date.parse('2026-12-03T04:00:00+08:00')
let tagN = 0
const newDb = () => openDb(join(DIR, `db-${++tagN}`)).db

// ── X1：锚点不看 updated_at ────────────────────────────────────────────
test('X1 判别：last_access=0 / updated_at=now / created=400 天前 ⇒ decay=0.5（不是 1.0）', async () => {
  const row = { last_access_epoch: 0, updated_at: NOW, created_at_epoch: NOW - 400 * DAY }
  assert.equal(decayWeightOf(row, { now: NOW, halfLifeDays: 30 }), 0.5, 'updated_at 不许把年龄重置')
  assert.ok(decayWeightOf({ ...row, last_access_epoch: NOW - DAY }, { now: NOW, halfLifeDays: 30 }) > 0.9, '真·被访问过才算新')
  // 排序层：被 pref/merge 碰过（updated_at=now）但 400 天没被想起的，必须排在 1 天前被想起的后面
  const db = newDb()
  const stale = Number(await insertMemory(db, { kind: 'episode', text: '海边看日落', importance: 0.6, createdAt: NOW - 400 * DAY, scopeType: 'owner' }))
  const fresh = Number(await insertMemory(db, { kind: 'episode', text: '海边捡贝壳', importance: 0.6, createdAt: NOW - 1 * DAY, scopeType: 'owner' }))
  db.prepare('UPDATE memories SET updated_at=? WHERE id=?').run(NOW, stale) // 模拟非访问型写入
  db.prepare('UPDATE memories SET last_access_epoch=? WHERE id=?').run(NOW - DAY, fresh)
  const rows = await recall(db, '海边', { limit: 5, rankHalfLifeDays: 30 })
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]))
  assert.equal(byId[stale].scores.decay, 0.5, 'DECAY=' + byId[stale].scores.decay)
  assert.ok(rows.map((r) => r.id).indexOf(fresh) < rows.map((r) => r.id).indexOf(stale), '刚被想起的在前')
})

// ── X2：旋钮三路生效 ──────────────────────────────────────────────────
test('X2 判别：三个调用点都读 cfg.decay.rankHalfLifeDays（recall 工具 / asof / hits 注入）', () => {
  const src = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
  const hits = src.match(/rankHalfLifeDays: cfg\.decay\?\.rankHalfLifeDays \?\? 30/g) || []
  assert.equal(hits.length, 3, '调用点数量：' + hits.length)
  const cfgSrc = readFileSync(new URL('../lib/config.js', import.meta.url), 'utf8')
  assert.match(cfgSrc, /decay:\s*\{\s*rankHalfLifeDays:\s*30\s*\}/, 'config 必须显式声明默认 30')
})

test('X2 动态：decay.rankHalfLifeDays=0 时 dy_memory_asof 不衰减（scores.decay=1）', async () => {
  const ownerDir = '/root/qq-agent/QQ会话/私聊_1000000001'
  const tools = new Map()
  const services = new Map()
  const ctx = {
    get(n) {
      if (n === 'tools') return { register: (def) => tools.set(def.name, def) }
      if (n === 'systemPrompt') return { context: () => () => {} }
      if (n === 'agents') return { list: () => [] }
      if (n === 'dyPersona') return { selfId: () => 'self-x2', displayName: () => '汐' }
      return services.get(n)
    },
    provide(n, v) { services.set(n, v); return () => services.delete(n) },
    on() {},
    logger: { info() {}, warn() {}, debug() {} },
  }
  const mod = await import('../lib/index.js')
  // 关键：把衰减旋钮设成 0（关闭）
  mod.apply(ctx, { ownerQQ: '1000000001', decay: { rankHalfLifeDays: 0 } })
  const asof = tools.get('dy_memory_asof')
  assert.ok(asof, 'asof 工具应注册')
  const db = openDb(process.env.DY_MEMORY_DIR).db
  await insertMemory(db, {
    kind: 'episode', text: '很久以前的海边', importance: 0.6, scopeType: 'owner',
    createdAt: NOW - 400 * DAY, validFrom: NOW - 500 * DAY,
  })
  const exec = { session: { header: { cwd: ownerDir, id: 's-x2' } } }
  const out = JSON.parse((await asof.execute({ query: '海边', date: '2026-12-03' }, exec)).detail)
  assert.ok(out.items.length >= 1, 'OUT=' + JSON.stringify(out).slice(0, 200))
  for (const it of out.items) assert.equal(it.scores.decay, 1, '旋钮=0 ⇒ 不衰减：' + JSON.stringify(it.scores))
  // L3（低优先）：asof 也要能查归档（owner-only，默认 false）
  const archivedId = Number(await insertMemory(db, {
    kind: 'episode', text: '被归档的海边记忆', importance: 0.1, status: 'archived', scopeType: 'owner',
    createdAt: NOW - 400 * DAY, validFrom: NOW - 500 * DAY,
  }))
  const d0 = JSON.parse((await asof.execute({ query: '被归档的海边记忆', date: '2026-12-03' }, exec)).detail)
  assert.ok(!d0.items.some((x) => x.id === archivedId), '默认不返回 archived')
  const d1 = JSON.parse((await asof.execute({ query: '被归档的海边记忆', date: '2026-12-03', includeArchived: true }, exec)).detail)
  assert.ok(d1.items.some((x) => x.id === archivedId && x.archived === true), 'ASOF=' + JSON.stringify(d1.items.map((x) => [x.id, x.archived])))
  const groupExec = { session: { header: { cwd: '/sdcard/DSHA/渠道/qq-群/10000000101', id: 's-x2g' } } }
  const d2 = JSON.parse((await asof.execute({ query: '被归档的海边记忆', date: '2026-12-03', includeArchived: true }, groupExec)).detail)
  assert.ok(!d2.items.some((x) => x.id === archivedId), '非 owner 即使传 includeArchived 也查不到（fail-closed）')
})

// ── X3：shrink 不吃 removed 信号 ───────────────────────────────────────
test('X3 判别：shrink 保留旧画像 + pendingRemoved 暂存 → 下次 L3 入参含它 → 成功后清空', async () => {
  const db = newDb()
  const now = NOW
  const mkL1 = async (kind, text) => ({ id: Number(await insertMemory(db, { kind, text, scopeType: 'owner', createdAt: now - 1000, extractorVersion: 'consolidate-v1' })), kind, text, confidence: 0.8 })
  const longSummary = '主人是谁：' + '一个把长期记忆当回事的人。'.repeat(22) // 291 字（<300，避免被 parseL3 截断）
  const shortSummary = '主人是谁：' + '主人。'.repeat(40) // 125 字（< 60% × 291）
  assert.ok([...longSummary].length >= 250 && [...longSummary].length <= 300)
  assert.ok([...shortSummary].length < 0.6 * [...longSummary].length)

  const ctxFor = (mode) => ({
    get: (n) => (n === 'llm'
      ? {
        prepareCall: async () => ({
          config: {},
          stream: async function* (args) {
            const system = String(args?.system ?? '')
            let out = '{}'
            if (system.includes('记忆整理者')) {
              if (mode === 'drop') out = JSON.stringify([{ op: 'drop', slug: 'method', reason: '无新证据' }])
              else if (mode === 'echo') out = '[]'
              else {
                const ids = JSON.parse(String(args?.messages?.[0]?.content?.[0]?.text ?? '{}')).new.map((m) => Number(m.id))
                out = JSON.stringify(L2_SLUGS.map((slug, i) => ({ op: 'write', slug, text: `${slug} 的稳定摘要${i}`, evidence: [ids[i % ids.length]] })))
              }
            } else if (system.includes('画像维护者')) {
              out = JSON.stringify({ summary: mode === 'drop' ? shortSummary : longSummary })
            }
            yield { type: 'text-delta', text: out }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }),
      }
      : n === 'agentDefaultModel' ? { currentSelection: () => ({ provider: 'mock', model: 'mock' }) } : null),
  })
  const a1 = await mkL1('preference', '主人喜欢喝冰美式')
  const a2 = await mkL1('episode', '周末一起看了海')
  const r1 = await runBlocks({ db, ctx: ctxFor('build'), cfg: { enabled: true }, newL1: [a1, a2], now, log: null })
  assert.equal(r1.l3.ran, true)
  assert.equal(db.prepare("SELECT summary FROM profiles WHERE speaker_id='owner'").get().summary, longSummary)

  // 第 2 次：removed-only（drop method）+ 短画像 ⇒ shrink
  db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('l3.lastAt',?)").run(String(now + 3600000))
  const a3 = await mkL1('fact', '主人不爱迟到')
  const r2 = await runBlocks({ db, ctx: ctxFor('drop'), cfg: { enabled: true, l3: { everyDays: 1 } }, newL1: [a3], now: now + 2 * DAY, log: null })
  // ① 保留旧画像 + rejected=shrink
  assert.equal(r2.l3.rejected, 'shrink', 'L3=' + JSON.stringify(r2.l3))
  assert.equal(db.prepare("SELECT summary FROM profiles WHERE speaker_id='owner'").get().summary, longSummary, '旧画像必须保留')
  // ② pendingRemoved 含该 slug
  const pending1 = JSON.parse(db.prepare("SELECT v FROM meta WHERE k='l3.pendingRemoved'").get()?.v ?? '[]')
  assert.deepEqual(pending1, ['method'], 'PENDING=' + JSON.stringify(pending1))

  // 第 3 次：画像到期、feed 仍空（块没再变）、removed 也不再有（块已退场）⇒ 靠 pendingRemoved 仍要跑
  const calls = []
  const ctx3 = {
    get: (n) => (n === 'llm'
      ? {
        prepareCall: async () => ({
          config: {},
          stream: async function* (args) {
            const system = String(args?.system ?? '')
            calls.push({ system, text: String(args?.messages?.[0]?.content?.[0]?.text ?? '') })
            let out = '{}'
            if (system.includes('记忆整理者')) out = '[]'
            else if (system.includes('画像维护者')) out = JSON.stringify({ summary: longSummary })
            yield { type: 'text-delta', text: out }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }),
      }
      : n === 'agentDefaultModel' ? { currentSelection: () => ({ provider: 'mock', model: 'mock' }) } : null),
  }
  const r3 = await runBlocks({ db, ctx: ctx3, cfg: { enabled: true, l3: { everyDays: 1 } }, newL1: [], now: now + 4 * DAY, log: null })
  // ③ 下次 L3 入参 removed 含 pending 的 slug
  assert.equal(r3.l3.ran, true, 'L3=' + JSON.stringify(r3.l3))
  const l3in = JSON.parse(calls.filter((c) => c.system.includes('画像维护者')).at(-1).text)
  assert.deepEqual(l3in.removed, ['method'], 'REMOVED=' + JSON.stringify(l3in.removed))
  // ④ 该次成功后 pendingRemoved 清空
  assert.equal(db.prepare("SELECT v FROM meta WHERE k='l3.pendingRemoved'").get(), undefined, '成功后必须清空 pendingRemoved')
})

// ── L1：touchAccess 返回 acceptedIds ───────────────────────────────────
test('L1 判别：touchAccess 只回 touched + acceptedIds（不再回 ids）', async () => {
  const db = newDb()
  const id = Number(await insertMemory(db, { kind: 'fact', text: '一条事实', scopeType: 'owner' }))
  const r = touchAccess(db, [id, 'x', -1], { now: NOW })
  assert.equal(r.touched, 1)
  assert.deepEqual(r.acceptedIds, [id], 'RES=' + JSON.stringify(r))
  assert.equal('ids' in r, false, '旧字段 ids 必须去掉，避免被当「已更新」用')
})

// ── L2：archived 只在 changes>0 计数；非遗忘分支只改 active ──────────────
test('L2 判别：对已 archived 的行再排 forgotten 不计 archived/changed；非遗忘分支不动非 active 行', async () => {
  const db = newDb()
  const id = Number(await insertMemory(db, { kind: 'episode', text: '已归档的行', importance: 0.1, status: 'archived', clarity: 'trace', scopeType: 'owner' }))
  const merged = Number(await insertMemory(db, { kind: 'episode', text: '已合并的行', importance: 0.1, status: 'merged', clarity: 'trace', scopeType: 'owner' }))
  const file = join(DIR, `l2-${++tagN}`, 'a.jsonl')
  const res = applyClarityPlan(db, [{ id, from: 'trace', to: 'forgotten' }, { id: merged, from: 'trace', to: 'fuzzy' }], { now: NOW, archiveFile: file, day: '2026-12-06' })
  assert.equal(res.archived, 0, 'RES=' + JSON.stringify(res))
  assert.equal(res.changed, 0)
  assert.equal(JSON.parse(db.prepare("SELECT v FROM meta WHERE k='clarity.archive.2026-12-06'").get().v).changed, 0)
  assert.equal(db.prepare('SELECT clarity FROM memories WHERE id=?').get(merged).clarity, 'trace', 'merged 行不许被 clarity 改写')
})

// ── L4：归档按 id 去重 ────────────────────────────────────────────────
test('L4 判别：同一个 id 重复归档 ⇒ 文件不重复写、账本记 duplicates', async () => {
  const db = newDb()
  const id = Number(await insertMemory(db, { kind: 'episode', text: '只归档一次的', importance: 0.1, clarity: 'trace', scopeType: 'owner' }))
  const file = join(DIR, `l4-${++tagN}`, 'a.jsonl')
  const r1 = applyClarityPlan(db, [{ id, from: 'trace', to: 'forgotten' }], { now: NOW, archiveFile: file, day: '2026-12-07' })
  assert.equal(r1.archived, 1)
  assert.equal(readFileSync(file, 'utf8').split('\n').filter(Boolean).length, 1)
  // 把行改回 active（模拟回滚/重跑），再归档同一 id
  db.prepare("UPDATE memories SET status='active', clarity='trace' WHERE id=?").run(id)
  const r2 = applyClarityPlan(db, [{ id, from: 'trace', to: 'forgotten' }], { now: NOW, archiveFile: file, day: '2026-12-07' })
  assert.equal(r2.archived, 1, 'status 仍要补成 archived')
  assert.equal(r2.duplicates, 1, 'RES=' + JSON.stringify(r2))
  assert.equal(readFileSync(file, 'utf8').split('\n').filter(Boolean).length, 1, '文件里不许出现重复行')
  const ledger = JSON.parse(db.prepare("SELECT v FROM meta WHERE k='clarity.archive.2026-12-07'").get().v)
  assert.equal(ledger.duplicates, 1)
})

test.after(() => { try { rmSync(DIR, { recursive: true, force: true }) } catch {} })
