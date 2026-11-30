/**
 * AUDIT-01 修复回归（memory 侧）：A1 / A4 / A5 / A6 / A8 / A9 / A11 / A12。
 * A7（锁 release / 拿不到锁不挂载）在 audit-fix-memory-lock.test.mjs。
 * 全部用隔离 DY_MEMORY_DIR，不碰生产库。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const DIR = mkdtempSync(join(tmpdir(), 'dy-audit-fix-'))
process.env.DY_MEMORY_DIR = DIR

const { openDb } = await import('../lib/store/db.js')
const { RawArchive } = await import('../lib/ingest/archive.js')
const { insertMemory } = await import('../lib/store/memories.js')
const { createMemoryService } = await import('../lib/service.js')
const { scopeForSession, resolveExternalContact } = await import('../lib/scope.js')
const { gatherWindow } = await import('../lib/consolidate/daily.js')
const { computeStyle } = await import('../lib/style.js')
const { groupMemoryConfig, provenanceConfig, num } = await import('../lib/config.js')
const { snapshotNow, listSnapshots } = await import('../lib/maintain/snapshot.js')

const HOME = '/sdcard/DSHA/生活/数据/home'
const GROUP_ROOT = '/sdcard/DSHA/渠道/qq-群'
const OWNER = { ownerQQ: '1000000001', ownerPrivateDir: '/root/qq-agent/QQ会话/私聊_1000000001' }
const log = { info() {}, warn() {} }

const { db } = openDb(DIR)
const raw = new RawArchive({
  db, dir: join(DIR, 'raw'),
  cwdPrefixes: ['/sdcard/DSHA/渠道', '/root/qq-agent/QQ会话', HOME],
  log, owner: { ...OWNER, ownerDirs: [HOME] },
})
db.exec("ALTER TABLE raw_meta ADD COLUMN speaker_id TEXT DEFAULT ''")

let seq = 0
const put = (cwd, text) => raw.onEvent(
  { header: { id: `s${++seq}`, cwd } },
  { type: 'user/message', seq, time: Date.now() + seq, data: { message: { source: { kind: 'user' } }, content: [{ type: 'text', text }] } },
)

// 挂载工具（锁 / 定时器都走真实 apply）
const tools = {}
const ctx = {
  get(n) {
    if (n === 'tools') return { register: (d) => { tools[d.name] = d } }
    if (n === 'systemPrompt') return { context: () => () => '' }
    if (n === 'agents') return { list: () => [] }
    return undefined
  },
  on() {}, provide() { return () => {} }, logger: log,
}
const indexMod = await import('../lib/index.js')
indexMod.apply(ctx, { ...OWNER, trustedDirs: [HOME] })

const execOf = (cwd, id = 'e1') => ({ agent: { session: { header: { id, cwd } } } })
const ownerExec = execOf(HOME, 'owner')
const groupExec = execOf(`${GROUP_ROOT}/999999`, 'grp')
const strangerExec = execOf('/sdcard/DSHA/渠道/qq-私聊/123456', 'stranger')

test('A4 personOfUser：qq-群/<gid> 归 group；qq-群根不再冒充 owner', () => {
  assert.equal(raw.personOfUser(`${GROUP_ROOT}/123456`), 'person:contact:qq:group:123456')
  assert.equal(raw.personOfUser(GROUP_ROOT), '', '群根推不出群号 → 空，不能当 owner')
  assert.equal(raw.personOfUser(`${GROUP_ROOT}/123456`, ''), 'person:contact:qq:group:123456')
  assert.equal(raw.personOfUser('/sdcard/DSHA/渠道/qq-私聊/654321'), 'person:contact:qq:654321')
  assert.equal(raw.personOfUser('/sdcard/DSHA/渠道/qq'), 'person:owner', '统一投递房间仍是 owner')
})

test('A4 saveGroupTranscript：落库 person_id 是群而不是主人', async () => {
  const svc = createMemoryService({
    db, cfg: {}, log, recallFn: () => [], getVectors: () => new Map(), getMonitor: () => null,
    getPersona: () => null, isOwnerHeader: () => false, insertMemory, rawArchive: raw,
  })
  const r = await svc.saveGroupTranscript(
    { groupId: '987654321', messages: [{ speaker: '阿岚', text: '潜水艇回归句', at: Date.now() }], at: Date.now() },
    { header: { id: 'h-gt', cwd: '/sdcard/DSHA/渠道/qq' } },
  )
  assert.equal(r.ok, true)
  assert.equal(r.archived, 1)
  const row = db.prepare("SELECT person_id, cwd FROM raw_meta WHERE raw_text LIKE '%潜水艇回归句%'").get()
  assert.ok(row, '群全文应落库')
  assert.equal(row.person_id, 'person:contact:qq:group:987654321')
})

test('A5 qq-私聊 / qq-* 目录 channel 规范成 qq，scopeId 统一', () => {
  const a = scopeForSession({ cwd: '/sdcard/DSHA/渠道/qq-私聊/123456', isOwner: false })
  assert.equal(a.channel, 'qq')
  assert.equal(a.contactId, 'qq:123456')
  assert.equal(a.scopeId, 'qq:123456')
  const b = resolveExternalContact('/sdcard/DSHA/渠道/qq-群/888888')
  assert.equal(b.channel, 'qq')
  assert.equal(b.scopeId, 'qq:888888')
  // 非 qq 渠道不受影响
  assert.equal(scopeForSession({ cwd: '/sdcard/DSHA/渠道/douyin/7777', isOwner: false }).channel, 'douyin')
})

test('A6 group_archive：群根 + 房间两种落点都能拿到；gid 只筛该群；非 owner 仍 denied', async () => {
  put(GROUP_ROOT, '群根里的消息A')
  put(`${GROUP_ROOT}/888888`, '房间888888消息B')
  const all = JSON.parse((await tools.dy_memory_group_archive.execute({ limit: 50 }, ownerExec)).detail)
  assert.equal(all.denied, undefined, 'owner 可读')
  assert.ok(all.items.some((r) => r.text.includes('群根里的消息A')), '群根行要能拿到')
  assert.ok(all.items.some((r) => r.text.includes('房间888888消息B')), '房间行要能拿到')
  const one = JSON.parse((await tools.dy_memory_group_archive.execute({ groupId: '888888', limit: 50 }, ownerExec)).detail)
  assert.equal(one.items.length, 1, 'gid 只返回该群房间')
  assert.ok(one.items[0].text.includes('房间888888消息B'))
  const denied = JSON.parse((await tools.dy_memory_group_archive.execute({ limit: 5 }, groupExec)).detail)
  assert.equal(denied.denied, true)
  assert.equal(denied.items.length, 0)
})

test('A1 person_archive：非 owner（陌生私聊/群）空 + scopeBlocked，owner 可读', async () => {
  const s = JSON.parse((await tools.dy_memory_person_archive.execute({ limit: 10 }, strangerExec)).detail)
  assert.equal(s.scopeBlocked, true)
  assert.deepEqual(s.items, [])
  assert.deepEqual(s.persons, [])
  const g = JSON.parse((await tools.dy_memory_person_archive.execute({ limit: 10 }, groupExec)).detail)
  assert.equal(g.scopeBlocked, true, '群会话也不能按人横跨房间读原话')
  const o = JSON.parse((await tools.dy_memory_person_archive.execute({ limit: 10 }, ownerExec)).detail)
  assert.equal(o.scopeBlocked, undefined, 'owner 不应被拦')
  // 审计必须留痕
  const audit = existsSync(join(DIR, 'logs', 'scope-audit.log'))
    ? String(await import('node:fs').then((m) => m.readFileSync(join(DIR, 'logs', 'scope-audit.log'), 'utf8'))) : ''
  assert.ok(audit.includes('dy_memory_person_archive'), '越权要写审计')
})

test('A9 num("") 回落默认，不再被 Number("")=0 夹成下限', () => {
  const gm = groupMemoryConfig({ groupMemory: { ttlDays: '', maxPerHour: '' } })
  assert.equal(gm.ttlDays, 90)
  assert.equal(gm.maxPerHour, 12)
  assert.equal(provenanceConfig({ provenance: { maxChars: '' } }).maxChars, 1680)
  assert.equal(num('', 5, 1, 10), 5)
  assert.equal(num('  ', 5, 1, 10), 5)
  assert.equal(num('7', 5, 1, 10), 7)
  assert.equal(num(null, 5, 1, 10), 5)
})

test('A11 gatherWindow：ownerCwds 白名单只收主人目录；不传时群根与群房间都排除', () => {
  put(HOME, 'home 里的主人消息H')
  put(`${GROUP_ROOT}/666666`, '群房间666666消息C')
  const since = 0
  const until = Date.now() + 100000
  const home = gatherWindow(db, { since, until, limit: 300, ownerCwds: [HOME] })
  assert.ok(home.length >= 1)
  assert.ok(home.every((r) => r.cwd === HOME || r.cwd.startsWith(`${HOME}/`)), `只应有 home 行：${JSON.stringify(home.map((r) => r.cwd))}`)
  const legacy = gatherWindow(db, { since, until, limit: 300 })
  assert.equal(legacy.filter((r) => r.cwd.includes('qq-群')).length, 0, `群根/群房间都要排除：${JSON.stringify(legacy.map((r) => r.cwd))}`)
  assert.ok(legacy.some((r) => r.cwd === HOME), '非白名单模式仍要收主人目录')
})

test('A11 日结工具透传 ownerCwds：群原话不占窗口（只剩 home → too-few）', async () => {
  for (let i = 0; i < 6; i++) put(`${GROUP_ROOT}/666666`, `群刷屏消息${i}`)
  const r = JSON.parse((await tools.dy_memory_consolidate.execute({ mode: 'daily' }, ownerExec)).detail)
  assert.equal(r.ok, false)
  assert.equal(r.code, 'too-few', `群消息不应进日结窗口：${JSON.stringify(r)}`)
  assert.ok(r.rows < 5, `rows=${r.rows}`)
})

test('A12 computeStyle：cwdPrefixes 过滤后 samples 只计主人目录', () => {
  const all = computeStyle(db, { limit: 1000 })
  const only = computeStyle(db, { limit: 1000, cwdPrefixes: [HOME] })
  const homeRows = db.prepare("SELECT count(*) c FROM raw_meta WHERE role='user' AND cwd=?").get(HOME).c
  assert.ok(homeRows >= 1)
  assert.equal(only.samples, homeRows, '白名单后样本数 = home 行数')
  assert.ok(all.samples > only.samples, '不过滤时群行会混进来')
})

test('A8 snapshotNow：同一 now 两次得到两份文件；失败不写指纹', () => {
  const snapDir = mkdtempSync(join(tmpdir(), 'snap-a8-'))
  openDb(snapDir).db.close()
  const now = new Date('2026-11-17T01:02:03')
  const a = snapshotNow(snapDir, { now, skipIfUnchanged: false })
  const b = snapshotNow(snapDir, { now, skipIfUnchanged: false })
  assert.notEqual(a.path, b.path, '同一 now 不能覆盖同一份快照')
  assert.equal(listSnapshots(snapDir).length, 2)
  // 失败路径：memory.db 不存在的目录 → VACUUM 抛错 → 指纹绝不能先写
  const badDir = mkdtempSync(join(tmpdir(), 'snap-a8-bad-'))
  assert.throws(() => snapshotNow(badDir, { now, skipIfUnchanged: true }))
  assert.equal(existsSync(join(badDir, '备份', '.fingerprint')), false, '失败不能写指纹')
})

test('A8 内容不变仍会跳过（旧行为不回退）', () => {
  const d = mkdtempSync(join(tmpdir(), 'snap-a8-skip-'))
  openDb(d).db.close()
  const now = new Date('2026-11-17T02:00:00')
  assert.equal(snapshotNow(d, { now }).skipped, false)
  assert.equal(snapshotNow(d, { now: new Date('2026-11-17T02:30:00') }).skipped, true)
})
