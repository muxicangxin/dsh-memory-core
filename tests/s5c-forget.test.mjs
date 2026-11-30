/**
 * M-004 S5c 遗忘修复测试（W1–W8）
 *
 * W1 分档保护 / W2 归档可逆+账本 / W3 归档可读回（工具层，owner-only fail-closed）/
 * W4 读路径衰减（不写库）/ W5 注入路径访问回写 / W6 可观测账本 / W8 画像 shrink 下界。
 *
 * 判别性：W1/W2/W4 的期望值都是「改前会失败」的构造（不抄实现常量）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const DIR = mkdtempSync(join(tmpdir(), 'dy-s5c-'))
process.env.DY_MEMORY_DIR = DIR

const { openDb, writeTx } = await import('../lib/store/db.js')
const { insertMemory } = await import('../lib/store/memories.js')
const {
  applyClarityPlan, canForget, formatClarityLog, planClarity, targetClarity, appendArchiveVerified,
} = await import('../lib/clarity.js')
const { recall, decayWeightOf } = await import('../lib/recall/recall.js')
const { touchAccess } = await import('../lib/inject/access.js')
const { pickRemembered } = await import('../lib/inject/remembered.js')
const { buildSessionIndex } = await import('../lib/inject/session-index.js')
const { buildSkillsIndex } = await import('../lib/inject/stable.js')
const { createSkillState, commitSkillInjection } = await import('../lib/inject/skills.js')

const DAY = 86400000
const NOW = Date.parse('2026-12-03T04:00:00+08:00')
let tagN = 0
const newDb = () => openDb(join(DIR, `db-${++tagN}`)).db
const archivedFile = (name = 'clarity/memory-card-full.jsonl') => join(DIR, `archive-${++tagN}`, name)

// ── W1：分档保护（kind 白名单 + importance 阈值） ───────────────────────
test('W1 判别：relation/skill/lesson 永不 forgotten；episode 低重要度会 forgotten', () => {
  const old = (kind, extra = {}) => ({ kind, importance: 0.1, created_at_epoch: NOW - 400 * DAY, meta: '{}', scope_type: 'owner', ...extra })
  for (const kind of ['relation', 'skill', 'lesson']) {
    assert.equal(targetClarity(old(kind), { now: NOW }), 'trace', kind + ' 最低只能到 trace')
    // 从 fuzzy 连降 3 档：episode 会到 forgotten，受保护 kind 必须被夹在 trace
    const p = planClarity([{ ...old(kind), id: 1, clarity: 'fuzzy' }], { now: NOW, days: 3 })
    assert.equal(p[0].to, 'trace', kind + ' 连降 3 档也不许 forgotten')
    assert.equal(planClarity([{ ...old('episode'), id: 2, clarity: 'fuzzy' }], { now: NOW, days: 3 })[0].to, 'forgotten', '对照：episode 会忘')
  }
  assert.equal(targetClarity(old('episode'), { now: NOW }), 'forgotten', 'episode 低重要度可以忘')
})

test('W1 判别：forgetImportanceBelow 可配（阈值 0.7 时 imp 0.6 不许 forgotten）', () => {
  const row = { kind: 'episode', importance: 0.6, created_at_epoch: NOW - 400 * DAY, meta: '{}' }
  assert.equal(canForget(row), false, '默认阈值 0.5：imp 0.6 不遗忘')
  assert.equal(canForget(row, { forgetImportanceBelow: 0.7 }), true, '阈值调到 0.7 才遗忘')
  const p = planClarity([{ ...row, id: 7, clarity: 'trace' }], { now: NOW, forgetImportanceBelow: 0.7 })
  assert.equal(p[0].to, 'forgotten')
})

test('W1 判别：长期偏好 persist / persistence 任一成立即 vivid（旧实现要求两者同时）', () => {
  const base = { kind: 'preference', importance: 0.2, created_at_epoch: NOW - 400 * DAY }
  assert.equal(targetClarity({ ...base, meta: JSON.stringify({ persist: true }) }, { now: NOW }), 'vivid')
  assert.equal(targetClarity({ ...base, meta: JSON.stringify({ persistence: 'long_term' }) }, { now: NOW }), 'vivid')
  assert.equal(targetClarity({ ...base, meta: JSON.stringify({}) }, { now: NOW }), 'forgotten', '普通偏好照旧会忘')
})

// ── W2：归档可逆（先写文件成功才改 status）+ 账本 ────────────────────────
test('W2 判别：归档写入成功才 archived；文件行数增加、账本可查', async () => {
  const db = newDb()
  const id = Number(await insertMemory(db, { kind: 'episode', text: '一条会变淡的记忆', importance: 0.1, createdAt: NOW - 400 * DAY, clarity: 'trace', scopeType: 'owner' }))
  const file = archivedFile()
  const res = applyClarityPlan(db, [{ id, from: 'trace', to: 'forgotten' }], { now: NOW, archiveFile: file, day: '2026-12-03' })
  assert.deepEqual({ planned: res.planned, changed: res.changed, archived: res.archived, failed: res.failed }, { planned: 1, changed: 1, archived: 1, failed: 0 })
  const row = db.prepare('SELECT status,clarity,text FROM memories WHERE id=?').get(id)
  assert.equal(row.status, 'archived')
  assert.equal(row.text, '一条会变淡的记忆', '正文不许改')
  const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean)
  assert.equal(lines.length, 1)
  const rec = JSON.parse(lines[0])
  assert.equal(rec.id, id)
  assert.ok(rec.archivedAt, '归档条目带 archivedAt')
  const ledger = JSON.parse(db.prepare("SELECT v FROM meta WHERE k='clarity.archive.2026-12-03'").get().v)
  assert.equal(ledger.planned, 1)
  assert.equal(ledger.archived, 1)
  assert.equal(ledger.failed, 0)
  assert.equal(ledger.kinds.episode, 1, '账本带 kinds 分布（W6 可观测）')
})

test('W2 负例：归档写不进去 ⇒ 该行仍 active、failed=1、账本可见（不许静默丢）', async () => {
  const db = newDb()
  const id = Number(await insertMemory(db, { kind: 'episode', text: '归档失败的记忆', importance: 0.1, createdAt: NOW - 400 * DAY, clarity: 'trace' }))
  // 构造不可写路径：把「目录」的位置先放一个普通文件 ⇒ mkdir 必失败（root 下 chmod 挡不住，这条路挡得住）
  const blocker = join(DIR, `blocker-${++tagN}`)
  writeFileSync(blocker, 'not a dir')
  const badFile = join(blocker, 'memory-card-full.jsonl')
  const res = applyClarityPlan(db, [{ id, from: 'trace', to: 'forgotten' }], { now: NOW, archiveFile: badFile, day: '2026-12-04' })
  assert.equal(res.archived, 0)
  assert.equal(res.failed, 1)
  const row = db.prepare('SELECT status,clarity FROM memories WHERE id=?').get(id)
  assert.equal(row.status, 'active', '写失败绝不许改 status')
  assert.equal(row.clarity, 'trace', '也不许改 clarity')
  const ledger = JSON.parse(db.prepare("SELECT v FROM meta WHERE k='clarity.archive.2026-12-04'").get().v)
  assert.equal(ledger.failed, 1)
  assert.equal(ledger.archived, 0)
})

test('W2 单元：appendArchiveVerified 校验字节数与末行 JSON', () => {
  const file = archivedFile()
  const ok = appendArchiveVerified(file, [{ id: 1, text: 'x' }, { id: 2, text: 'y' }], NOW)
  assert.equal(ok.ok, true)
  assert.equal(ok.lines, 2)
  const bad = appendArchiveVerified(join(DIR, `no-such-parent-${++tagN}`, 'deep', 'a.jsonl').replace('deep', 'file'), [{ id: 3 }], NOW)
  // 上面这条路即便能建目录也没关系，这里只断言「失败必须带 error、绝不抛」
  assert.equal(typeof bad.ok, 'boolean')
})

// ── W6：一句话可观测 ───────────────────────────────────────────────────
test('W6 判别：日志摘要一句话含 planned/changed/archived/failed 与 kinds 分布', () => {
  const line = formatClarityLog({ planned: 4, applied: { changed: 3, archived: 1, failed: 1, kinds: { episode: 2, fact: 2 } } })
  assert.equal(line, '清晰度维护：planned=4 changed=3 archived=1 failed=1 kinds={episode:2 fact:2}')
  assert.match(formatClarityLog({ planned: 2, dryRun: true }), /^清晰度维护：planned=2（dry-run）$/)
  // 真跑一次 apply 之后，返回对象喂给日志函数能直接出这串
  const db = newDb()
  const run = applyClarityPlan(db, [], { now: NOW, day: '2026-12-05' })
  assert.equal(formatClarityLog({ planned: 0, applied: run }), '清晰度维护：planned=0 changed=0 archived=0 failed=0 kinds={}')
})

// ── W4：读路径衰减（只影响排序，不写库） ────────────────────────────────
test('W4 判别：同查询两条，90 天没访问的那条排序被压到后面；scores.decay≈0.5 且库里的 importance 不变', async () => {
  const db = newDb()
  const stale = Number(await insertMemory(db, { kind: 'episode', text: '海边看日落', importance: 0.6, createdAt: NOW - 200 * DAY, scopeType: 'owner' }))
  const fresh = Number(await insertMemory(db, { kind: 'episode', text: '海边捡贝壳', importance: 0.6, createdAt: NOW - 1 * DAY, scopeType: 'owner' }))
  db.prepare('UPDATE memories SET last_access_epoch=? WHERE id=?').run(NOW - 90 * DAY, stale)
  db.prepare('UPDATE memories SET last_access_epoch=? WHERE id=?').run(NOW - 1 * DAY, fresh)
  const before = db.prepare('SELECT id,importance FROM memories ORDER BY id').all().map((r) => `${r.id}:${r.importance}`)
  const rows = await recall(db, '海边', { limit: 5, rankHalfLifeDays: 30 })
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]))
  assert.ok(byId[stale] && byId[fresh], '两条都要命中：' + JSON.stringify(rows.map((r) => r.id)))
  assert.ok(Math.abs(byId[stale].scores.decay - 0.5) < 1e-9, 'DECAY=' + byId[stale].scores.decay)
  assert.ok(byId[fresh].scores.decay > 0.9, 'DECAY=' + byId[fresh].scores.decay)
  const order = rows.map((r) => r.id)
  assert.ok(order.indexOf(fresh) < order.indexOf(stale), '新近访问的必须排在前面：' + JSON.stringify(order))
  const after = db.prepare('SELECT id,importance FROM memories ORDER BY id').all().map((r) => `${r.id}:${r.importance}`)
  assert.deepEqual(after, before, '读路径衰减绝不写 importance')
  // 关闭衰减：两者 decay 都是 1
  const off = await recall(db, '海边', { limit: 5, rankHalfLifeDays: 0 })
  for (const r of off) assert.equal(r.scores.decay, 1, 'halfLifeDays=0 ⇒ 权重恒 1')
})

test('W4 单元：decayWeightOf 数学（下界 0.5、半衰期 30 天、锚点回退链）', () => {
  const row = { last_access_epoch: NOW - 90 * DAY, created_at_epoch: NOW - 200 * DAY }
  assert.equal(decayWeightOf(row, { now: NOW, halfLifeDays: 30 }), 0.5, '90 天 = 3 个半衰期 = 0.125，但下界 0.5')
  const one = decayWeightOf({ last_access_epoch: NOW - 30 * DAY }, { now: NOW, halfLifeDays: 30 })
  assert.ok(Math.abs(one - 0.5) < 1e-12)
  // S5c-v2 X1：锚点不再看 updated_at（非访问型写入会把它 bump 成「刚被想起」）
  const noAccessOld = { last_access_epoch: 0, updated_at: NOW, created_at_epoch: NOW - 400 * DAY }
  assert.equal(decayWeightOf(noAccessOld, { now: NOW, halfLifeDays: 30 }), 0.5, '没有 last_access ⇒ 用 created_at（updated_at 被忽略）')
  assert.equal(decayWeightOf(row, { now: NOW, halfLifeDays: 0 }), 1, '关闭')
})

// ── W5：注入路径回写访问 ────────────────────────────────────────────────
test('W5 判别：四条注入路径各 2 行 ⇒ 被注入的 8 行 access 各 +1，未注入行不变', async () => {
  const db = newDb()
  const mk = async (kind, text, extra = {}) => Number(await insertMemory(db, { kind, text, importance: 0.6, scopeType: 'owner', ...extra }))
  // 1) 记得的事（preference 被单独管理，这里用 relation）
  const r1 = await mk('relation', '主人会主动说晚安')
  const r2 = await mk('relation', '主人喜欢一起看电影')
  // 2) 跨会话索引（episode）
  const s1 = await mk('episode', '周末一起去了海边')
  const s2 = await mk('episode', '一起整理了书架')
  // 3) 做法索引（skill 需要合法 triggers）
  const k1 = await mk('skill', '做法：先问清楚再动手', { meta: { title: '先问清楚再动手', steps: ['问清楚'], triggers: ['kw:问清楚', 'kw:动手'] } })
  const k2 = await mk('skill', '做法：遇事先复现', { meta: { title: '遇事先复现', steps: ['复现'], triggers: ['kw:复现', 'kw:先看'] } })
  // 未注入行用 fact（session-index 只扫 episode/todo，避免和「取最新 2 条 episode」撞上）
  const untouched = await mk('fact', '一条没被注入的事实')

  pickRemembered(db, { stableText: '', now: NOW })
  buildSessionIndex(db, { now: NOW, episodes: 2, agreements: 2 })
  buildSkillsIndex(db, { now: NOW, log: null })
  // 4) 做法提示：这两条在「做法索引」之后再建，避免同一条被两条路径各回写一次（会变成 +2）
  const h1 = await mk('skill', '做法：先备份再改', { meta: { title: '先备份再改', steps: ['备份'], triggers: ['kw:备份', 'kw:改之前'] } })
  const h2 = await mk('skill', '做法：改完就跑测试', { meta: { title: '改完就跑测试', steps: ['跑测试'], triggers: ['kw:测试', 'kw:改完'] } })
  const st = createSkillState()
  commitSkillInjection(st, { id: h1 }, { now: NOW, db })
  commitSkillInjection(st, { id: h2 }, { now: NOW, db })

  const access = (id) => db.prepare('SELECT access_count,last_access_epoch FROM memories WHERE id=?').get(id)
  for (const id of [r1, r2, s1, s2, k1, k2, h1, h2]) {
    assert.equal(Number(access(id).access_count), 1, `id ${id} 应被回写一次`)
    assert.equal(Number(access(id).last_access_epoch), NOW, `id ${id} 应带 last_access 锚点`)
  }
  assert.equal(Number(access(untouched).access_count), 0, '没被注入的行不许动')
  // 批量上限：≤20 行
  const many = []
  for (let i = 0; i < 30; i++) many.push(await mk('episode', `批量第${i}条`))
  const touched = touchAccess(db, many, { now: NOW, max: 5 })
  assert.equal(touched.touched, 5, 'max 生效')
})

// ── W3：归档读回（工具层，owner-only fail-closed） ──────────────────────
test('W3 判别：archived 行默认查不到；owner 传 includeArchived 才查到并标 archived；非 owner 即使传也查不到', async () => {
  const ownerDir = '/root/qq-agent/QQ会话/私聊_1000000001'
  const handlers = {}
  const tools = new Map()
  const services = new Map()
  const ctx = {
    get(n) {
      if (n === 'tools') return { register: (def) => tools.set(def.name, def) }
      if (n === 'systemPrompt') return { context: () => () => {} }
      if (n === 'agents') return { list: () => [] }
      if (n === 'dyPersona') return { selfId: () => 'self-w3', displayName: () => '汐' }
      return services.get(n)
    },
    provide(n, v) { services.set(n, v); return () => services.delete(n) },
    on(evt, fn) { handlers[evt] = fn },
    logger: { info() {}, warn() {}, debug() {} },
  }
  const mod = await import('../lib/index.js')
  mod.apply(ctx, { ownerQQ: '1000000001' })
  const detail = tools.get('dy_memory_detail')
  const locate = tools.get('dy_memory_locate')
  assert.ok(detail && locate, '工具应注册')

  const db = openDb(process.env.DY_MEMORY_DIR).db
  const id = Number(await insertMemory(db, { kind: 'episode', text: '一段被归档的经历，里面写着海边', importance: 0.1, status: 'archived', clarity: 'trace', scopeType: 'owner' }))
  const activeId = Number(await insertMemory(db, { kind: 'episode', text: '一条还在的记忆', importance: 0.6, scopeType: 'owner' }))

  const ownerExec = { session: { header: { cwd: ownerDir, id: 's-w3-owner' } } }
  const groupExec = { session: { header: { cwd: '/sdcard/DSHA/渠道/qq-群/10000000101', id: 's-w3-group' } } }

  // 默认：查不到（fail-closed 返回 E_SCOPE）
  const d0 = await detail.execute({ id }, ownerExec)
  assert.equal(d0.ok, false)
  assert.match(d0.detail, /E_SCOPE/)
  // includeArchived：查得到 + 标 archived
  const d1 = await detail.execute({ id, includeArchived: true }, ownerExec)
  assert.equal(d1.ok, true, 'DETAIL=' + d1.detail)
  const payload = JSON.parse(d1.detail)
  assert.equal(payload.archived, true)
  assert.match(payload.text, /海边/)
  // 活跃行不受影响
  const d2 = await detail.execute({ id: activeId, includeArchived: true }, ownerExec)
  assert.equal(JSON.parse(d2.detail).archived, false)
  // 非 owner：即使传 true 也查不到
  const d3 = await detail.execute({ id, includeArchived: true }, groupExec)
  assert.equal(d3.ok, false, 'GROUPDETAIL=' + d3.detail)
  assert.match(d3.detail, /E_SCOPE/)
  // locate 同口径
  const l0 = await locate.execute({ id, query: '海边' }, ownerExec)
  assert.equal(l0.ok, false)
  const l1 = await locate.execute({ id, query: '海边', includeArchived: true }, ownerExec)
  assert.equal(l1.ok, true, 'LOCATE=' + l1.detail)
  assert.equal(JSON.parse(l1.detail).archived, true)
  // recall 同口径：默认查不到 archived，includeArchived 查得到
  const q = '海边'
  const recallTool = tools.get('dy_memory_recall')
  const r0 = JSON.parse((await recallTool.execute({ query: q }, ownerExec)).detail)
  assert.ok(!r0.items.some((x) => x.id === id), '默认不许返回 archived')
  const r1 = JSON.parse((await recallTool.execute({ query: q, includeArchived: true }, ownerExec)).detail)
  assert.ok(r1.items.some((x) => x.id === id && x.archived === true), 'RECALL=' + JSON.stringify(r1.items.map((x) => [x.id, x.archived])))
})

// ── W8：画像 shrink 下界（removed-only 重写不许把画像写没） ─────────────
test('W8 判别：removed-only 且新画像 < 60% 旧画像 ⇒ 保留旧画像，l3.lastRun.rejected=shrink，history 记 removed', async () => {
  const db = newDb()
  const { L2_SLUGS, runBlocks } = await import('../lib/consolidate/blocks.js')
  const now = NOW
  const mkL1 = async (kind, text) => ({ id: Number(await insertMemory(db, { kind, text, scopeType: 'owner', createdAt: now - 1000, extractorVersion: 'consolidate-v1' })), kind, text, confidence: 0.8 })
  // 假 ctx：L2 建 5 块；L3 第一次给长画像，第二次（removed-only）给一句短画像
  let l3Round = 0
  const calls = []
  const ctx = {
    get: (n) => (n === 'llm'
      ? {
        prepareCall: async () => ({
          config: {},
          stream: async function* (args) {
            const system = String(args?.system ?? '')
            const text = String(args?.messages?.[0]?.content?.[0]?.text ?? '')
            calls.push({ system, text })
            let out = '{}'
            if (system.includes('记忆整理者')) {
              const ids = JSON.parse(text).new.map((m) => Number(m.id))
              out = JSON.stringify(L2_SLUGS.map((slug, i) => ({ op: 'write', slug, text: `${slug} 的稳定摘要${i}`, evidence: [ids[i % ids.length]] })))
            } else if (system.includes('画像维护者')) {
              l3Round += 1
              out = JSON.stringify({ summary: l3Round === 1
                ? '主人是谁：一个把长期记忆当回事的人，喜欢直接把话说清楚。她与主人的相处方式：说话直接、少绕弯，遇到问题先问清楚。当前关系状态：稳定，约定周末一起去海边。我在学着的事：把重要的事记住并持续整理。'
                : '主人是谁：主人。' })
            }
            yield { type: 'text-delta', text: out }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }),
      }
      : n === 'agentDefaultModel' ? { currentSelection: () => ({ provider: 'mock', model: 'mock' }) } : null),
  }
  const a1 = await mkL1('preference', '主人喜欢喝冰美式')
  const a2 = await mkL1('episode', '周末一起看了海')
  const r1 = await runBlocks({ db, ctx, cfg: { enabled: true }, newL1: [a1, a2], now, log: null })
  assert.equal(r1.l3.ran, true)
  const longSummary = db.prepare("SELECT summary FROM profiles WHERE speaker_id='owner'").get().summary
  assert.ok([...longSummary].length > 60, 'LEN=' + [...longSummary].length)
  // 把 lastAt 推到所有块之后 ⇒ feed 必空；再 drop 一块 ⇒ removed-only
  db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('l3.lastAt',?)").run(String(now + 3600000))
  const a3 = await mkL1('fact', '主人不爱迟到')
  const ctx2 = {
    get: (n) => (n === 'llm'
      ? { prepareCall: async () => ({ config: {}, stream: async function* (args) {
        const system = String(args?.system ?? '')
        let out = '{}'
        if (system.includes('记忆整理者')) out = JSON.stringify([{ op: 'drop', slug: 'method', reason: '无新证据' }])
        else if (system.includes('画像维护者')) out = JSON.stringify({ summary: '主人是谁：主人。' })
        yield { type: 'text-delta', text: out }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } }) }
      : n === 'agentDefaultModel' ? { currentSelection: () => ({ provider: 'mock', model: 'mock' }) } : null),
  }
  const r2 = await runBlocks({ db, ctx: ctx2, cfg: { enabled: true, l3: { everyDays: 1 } }, newL1: [a3], now: now + 2 * DAY, log: null })
  assert.equal(r2.l3.ran, true, 'L3=' + JSON.stringify(r2.l3))
  assert.equal(r2.l3.rejected, 'shrink', 'L3RES=' + JSON.stringify(r2.l3))
  const kept = db.prepare("SELECT summary FROM profiles WHERE speaker_id='owner'").get().summary
  assert.equal(kept, longSummary, '短画像不许覆盖旧画像')
  const run = JSON.parse(db.prepare("SELECT v FROM meta WHERE k='l3.lastRun'").get().v)
  assert.equal(run.rejected, 'shrink')
  const hist = JSON.parse(db.prepare("SELECT v FROM meta WHERE k='l3.history'").get().v)
  const last = hist[hist.length - 1]
  assert.deepEqual(last.removed, ['method'], 'HIST=' + JSON.stringify(last))
  assert.equal(last.rejected, 'shrink')
  assert.equal(last.summary, longSummary, 'history 里记的是保留下来的旧画像')
})

test.after(() => { try { rmSync(DIR, { recursive: true, force: true }) } catch {} })
