/**
 * D15：身份读取侧统一（2026-11-29）
 *
 * 三块各自钉住：
 *  A 命名单一真源：`lib/person/id.js` 只是薄适配层，拼法与白名单只由 `lib/store/person-id.js` 决定；
 *    邮箱唯一拼法是 `contact:email:`（历史 `contact:mail:` 只能出现在**读侧归一**里）。
 *  B 脏形态判定：`raw_meta.person_id` 的 14 种非白名单形态里，**没有任何一种**会被判成 `person:owner`；
 *    但「可安全归一」的（邮箱塞进 qq 位）必须归一后仍按邮箱身份认主 —— 不许把主人降级成陌生人。
 *  C 首个读者：`dy_memory_recall` 的 `contactId` 收窄支持按 `person_id` 精确点名；**老行（NULL）行为零变化**。
 *
 * 隔离：全部 /tmp 临时库；不打开生产库；样例值一律用占位号（真号只以 `<主人QQ>` 出现在文档里）。
 */
import test from 'node:test'
import assert from 'node:assert'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

const DIR = '/tmp/dy-person-unified-' + process.pid
rmSync(DIR, { recursive: true, force: true })
mkdirSync(DIR, { recursive: true })

const OWNER_QQ = '1000000001'                      // 占位号（真号不落源码）
const OWNER_MAIL = `${OWNER_QQ}@qq.com`
const cfg = { ownerQQ: OWNER_QQ }

const store = await import('../lib/store/person-id.js')
const legacy = await import('../lib/person/id.js')
const ownerPerson = await import('../lib/owner-person.js')
const openDbMod = await import('../lib/store/db.js')
const digestMod = await import('../lib/inject/digest.js')

test('A 单一真源：person/id.js 只做适配，邮箱拼法唯一是 contact:email:', () => {
  // 1) 邮箱：mail 与 email 两种输入都产同一种拼法
  assert.equal(legacy.resolvePersonId({ channel: 'mail', contactId: 'a@b.com' }), 'person:contact:email:a@b.com', 'mail 输入必须产 email 拼法')
  assert.equal(legacy.resolvePersonId({ channel: 'email', contactId: 'a@b.com' }), 'person:contact:email:a@b.com', 'email 输入同拼法')
  assert.equal(legacy.resolvePersonId({ channel: 'mail', contactId: 'a@b.com' }), store.buildContactPersonId({ channel: 'mail', contactId: 'a@b.com' }), '适配层必须与 store 的唯一真源逐字一致')
  // 2) QQ：与 store 一致；主人号回归 person:owner
  assert.equal(legacy.resolvePersonId({ channel: 'qq', contactId: '2000000002' }), 'person:contact:qq:2000000002')
  assert.equal(legacy.resolvePersonId({ channel: 'qq', contactId: OWNER_QQ, owner: { ownerQQ: OWNER_QQ } }), 'person:owner')
  assert.equal(legacy.resolvePersonId({ channel: 'email', contactId: OWNER_MAIL, owner: { ownerEmail: OWNER_MAIL } }), 'person:owner')
  // 3) 旧 cwd 推断分支保留
  assert.equal(legacy.resolvePersonId({ cwd: '/root/qq-agent/QQ会话/私聊_2000000002' }), 'person:contact:qq:2000000002')
  // 4) 不再产出 mail 拼法（全库扫描式断言：适配层的三个出口都不该出现 contact:mail:）
  for (const out of [
    legacy.resolvePersonId({ channel: 'mail', contactId: 'x@y.com' }),
    legacy.resolvePersonId({ channel: 'email', contactId: 'x@y.com' }),
    legacy.resolvePersonId({ channel: 'qq', contactId: '2000000002' }),
  ]) assert.ok(!String(out).includes('contact:mail:'), `不许再产出 contact:mail:，实际 ${out}`)
  // 5) parsePersonId 直通（调用方零改动）
  assert.deepEqual(legacy.parsePersonId('person:contact:qq:group:10000000101'), store.parsePersonId('person:contact:qq:group:10000000101'))
  assert.equal(legacy.normalizeChannel('mail'), 'email', 'normalizeChannel 保留旧名、输出统一 email')
  console.log('[d15-A] 适配层与唯一真源逐字一致；邮箱唯一拼法 contact:email: ✔')
})

test('B1 脏形态：14 种非白名单形态，一种都不许判成 owner', () => {
  // 生产实测的 14 种形态（真实号一律替换成占位号；形态逐条保留）
  // 其中 `qq:<邮箱>` 那条（生产 3 行）单独在 B2 处理：它可安全归一成 email，
  // 归一后按「主人邮箱身份集」判 —— 那是**正面命中**，不是"看着像"。这里只钉"不许凭形态认主"的 13 种。
  const samples = [
    'person:contact:qq:dmc_8588b83db302',            // 抖音会话 id
    'person:contact:qq:dmc_1f70438dfd57',
    'person:contact:qq:样例主号',                        // 名称类（显示名）
    'person:contact:qq:半夏动漫',
    'person:contact:qq:douyin',
    'person:contact:qq:notify:ntf_1518052cf213',       // 互动通知 ×8
    'person:contact:qq:notify:ntf_159184cec9d0',
    'person:contact:qq:notify:ntf_d2741f9d0abc',
    'person:contact:qq:notify:ntf_44ed12fd118b',
    'person:contact:qq:notify:ntf_615206d795ab',
    'person:contact:qq:notify:ntf_7246052459ad',
    'person:contact:qq:notify:ntf_7891b53c13da',
    'person:contact:qq:notify:ntf_8ef0e0cea818',
  ]
  assert.equal(samples.length, 13, '不许认主的 13 种（第 14 种=qq:<邮箱> 在 B2）')
  for (const pid of samples) {
    const cls = ownerPerson.classifyPersonRow({ role: 'user', person_id: pid }, cfg)
    assert.notEqual(cls.kind, 'owner', `脏形态绝不许判成 owner：${pid}（实际 ${cls.kind}）`)
    assert.notEqual(cls.kind, 'self', `脏形态也不许判成 self：${pid}`)
    const shape = store.classifyPersonIdShape(pid)
    assert.notEqual(shape.shape, 'owner', `形态分类不许是 owner：${pid}`)
  }
  // 硬身份（可配进 cfg 白名单）也不许收这些 —— 名称类 / 会话 id / 通知 id 都不是"某个人"
  for (const pid of samples) assert.equal(ownerPerson.isHardPersonId(pid), false, `不许是硬身份：${pid}`)
  console.log(`[d15-B1] ${samples.length} 种脏形态：owner=0、self=0，全部 isHardPersonId=false ✔（第 14 种见 B2）`)
})

test('B2 可安全归一：qq:<邮箱> 归一成 email，归属不变（不把主人降级）', () => {
  const dirty = `person:contact:qq:${OWNER_MAIL}`
  const shape = store.classifyPersonIdShape(dirty)
  assert.equal(shape.shape, 'email-in-qq', '形态应是「邮箱塞进 qq 位」')
  assert.equal(shape.normalized, `person:contact:email:${OWNER_MAIL}`, '归一目标必须是 email 拼法')
  // 行级判定：归一后命中「主人邮箱身份集」→ 仍是 owner（这正是"不降级"）
  const cls = ownerPerson.classifyPersonRow({ role: 'user', person_id: dirty }, cfg)
  assert.equal(cls.kind, 'owner', '主人自己的 QQ 邮箱行，归一后必须仍判 owner')
  assert.equal(cls.personId, `person:contact:email:${OWNER_MAIL}`, '返回的 personId 应是归一后的规范值')
  // 别人的邮箱塞进 qq 位 → 归一成 email，但**不是**主人
  const other = ownerPerson.classifyPersonRow({ role: 'user', person_id: 'person:contact:qq:stranger@example.com' }, cfg)
  assert.equal(other.kind, 'third', '别人邮箱塞 qq 位 → 归一后仍是第三方')
  // 历史 mail 拼法：等价 email，命中主人邮箱就仍认主
  const legacyOwner = ownerPerson.classifyPersonRow({ role: 'user', person_id: `person:contact:mail:${OWNER_MAIL}` }, cfg)
  assert.equal(legacyOwner.kind, 'owner', '历史 contact:mail: 拼法必须等价于 email（老数据判定不变）')
  // 对外的主人身份集**不变**（仍是 ['person:owner'] + 配置的硬身份）—— 邮箱身份是 classifyPersonRow 内部认的，
  // 这样不会改启动日志的「硬身份 N」计数，也不会让 ownerPersonSql 的 IN 列表变长。
  assert.deepEqual(ownerPerson.ownerPersonIdsOf(cfg), ['person:owner'], '不配置时不预置任何别名（对外清单不变）')
  // 但「主人自己的邮件行」必须仍判 owner（内部邮箱身份）
  assert.equal(ownerPerson.classifyPersonRow({ role: 'user', person_id: `person:contact:email:${OWNER_MAIL}` }, cfg).kind, 'owner', '主人邮箱行必须判 owner（否则等于把主人降级）')
  assert.equal(ownerPerson.classifyPersonRow({ role: 'user', person_id: `person:contact:email:stranger@example.com` }, cfg).kind, 'third', '别人的邮箱行仍是 third')
  console.log('[d15-B2] qq:<邮箱> → email 归一：主人仍认主、别人仍第三方、历史 mail 等价 ✔')
})

test('B3 群与第三人：群永远不是人，第三方 person:* 仍是 third', () => {
  const g = ownerPerson.classifyPersonRow({ role: 'user', person_id: 'person:contact:qq:group:10000000101' }, cfg)
  assert.equal(g.kind, 'group', '群级 person → group')
  assert.equal(g.groupId, '10000000101', '群号要取出来')
  assert.equal(ownerPerson.isHardPersonId('person:contact:qq:group:10000000101'), false, '群不是硬身份')
  const third = ownerPerson.classifyPersonRow({ role: 'user', person_id: 'person:contact:qq:2000000002' }, cfg)
  assert.equal(third.kind, 'third', '第三方 QQ 仍是 third')
  assert.equal(ownerPerson.isHardPersonId('person:contact:qq:2000000002'), true, '纯数字号可以是硬身份（可配）')
  console.log('[d15-B3] 群/第三方判定不变 ✔')
})

test('C person_id 首个读者：dy_memory_recall 的 contactId 支持精确点名，老行零变化', () => {
  // 子进程隔离（apply() 会起定时器/锁；DY_MEMORY_DIR 必须在 import 前生效）
  const toolDir = join(DIR, 'tool')
  mkdirSync(toolDir, { recursive: true })
  const childPath = join(DIR, 'child.mjs')
  const indexPath = new URL('../lib/index.js', import.meta.url).href
  const memoriesPath = new URL('../lib/store/memories.js', import.meta.url).href
  writeFileSync(childPath, `
const registered = {}
const ctx = {
  get(n) {
    if (n === 'tools') return { register: (d) => { registered[d.name] = d } }
    if (n === 'systemPrompt') return { context: () => () => {} }
    if (n === 'agents') return {}
    return undefined
  },
  on() {},
  logger: { info() {}, warn() {} },
}
const mod = await import(${JSON.stringify(indexPath)})
mod.apply(ctx, { ownerQQ: '${OWNER_QQ}' })
const { insertMemory } = await import(${JSON.stringify(memoriesPath)})
const { DatabaseSync } = await import('node:sqlite')
const db = new DatabaseSync(process.env.DY_MEMORY_DIR + '/memory.db')
const put = (text, speakerId, personId) => insertMemory(db, { kind: 'fact', text, speakerId, ...(personId ? { personId } : {}), extractorVersion: 't', scopeType: 'owner' })
// 新行：同一人三种 speaker 写法都落 person:owner（按插入顺序 = FTS 同分时的 rowid 顺序）
await put('qifora A', '${OWNER_QQ}', 'person:owner')
await put('qifora B', 'owner', 'person:owner')
await put('qifora C', 'contact:owner', 'person:owner')
await put('qifora D', 'contact:2000000002', 'person:contact:qq:2000000002')
await put('qifora X', 'contact:3000000003', 'person:contact:qq:3000000003')
// 老行：D14 之前的数据（person_id 为 NULL），speaker 用旧写法
await put('kalamu E', 'owner')
await put('kalamu F', 'contact:2000000002')
db.prepare("UPDATE memories SET person_id=NULL WHERE text LIKE 'kalamu%'").run()
const nullRows = Number(db.prepare('SELECT count(*) c FROM memories WHERE person_id IS NULL').get().c)
db.close()
const call = async (query, contactId) => {
  const res = await registered.dy_memory_recall.execute({ query, contactId, limit: 20 }, { agent: { session: { header: { cwd: '/root/qq-agent/QQ会话/私聊_${OWNER_QQ}', id: 's-d15' } } } })
  const obj = JSON.parse(String(res?.detail ?? '{}'))
  return (obj.items ?? []).map((x) => x.text).sort()
}
console.log('CHILD ' + JSON.stringify({
  nullRows,
  oldNone: await call('kalamu', ''),
  oldByWord: await call('kalamu', 'owner'),
  oldByPerson: await call('kalamu', 'person:owner'),
  newByPerson: await call('qifora', 'person:owner'),
  newByThird: await call('qifora', 'person:contact:qq:2000000002'),
  newByGhost: await call('qifora', 'person:nonexistent'),
}))
`, 'utf8')
  const out = spawnSync(process.execPath, [childPath], { encoding: 'utf8', timeout: 120_000, env: { ...process.env, DY_MEMORY_DIR: toolDir } })
  const line = String(out.stdout ?? '').split('\n').find((l) => l.startsWith('CHILD '))
  assert.ok(line, `子进程应输出 CHILD；stdout=${String(out.stdout).slice(-800)} stderr=${String(out.stderr).slice(-800)}`)
  const got = JSON.parse(line.slice(6))
  assert.equal(got.nullRows, 2, '夹具应有 2 条 person_id 为 NULL 的老行')

  // 注意：recall 自己的关键词门禁会按名次砍尾部（与本次改动无关），所以老行那几条用「包含」断言，
  // 关键的新分支用「精确包含/排除」断言 —— 两种都不依赖召回名次。
  // ① 老行：不带 contactId 时照旧可见（零变化基线）
  for (const t of ['kalamu E', 'kalamu F']) assert.ok(got.oldNone.includes(t), `老行必须照旧可见：${t}（实际 ${JSON.stringify(got.oldNone)}）`)
  // ② 老用法 contactId='owner'：仍按 speaker_id includes 命中（旧分支逐字保留）
  assert.ok(got.oldByWord.includes('kalamu E'), `旧 includes 分支必须保留：speaker 写着 owner 的老行仍被命中（实际 ${JSON.stringify(got.oldByWord)}）`)
  // ③ 老行 person_id 为 NULL ⇒ 新分支绝不误配
  for (const t of ['kalamu E', 'kalamu F']) assert.ok(!got.oldByPerson.includes(t), `person_id IS NULL 的老行不能被新分支命中：${t}`)
  // ④ 新行：三种 speaker 写法（主人QQ / owner / contact:owner）靠 person_id 一次收齐
  for (const t of ['qifora A', 'qifora B', 'qifora C']) assert.ok(got.newByPerson.includes(t), `person_id 精确点名必须收到：${t}（实际 ${JSON.stringify(got.newByPerson)}）`)
  assert.ok(!got.newByPerson.includes('qifora D'), '第三方行不该被 person:owner 收走')
  assert.ok(!got.newByPerson.includes('qifora X'), '第三方行不该被 person:owner 收走')
  // ⑤ 第三方 person_id 也能精确点名
  assert.ok(got.newByThird.includes('qifora D'), `第三方 person_id 精确点名（实际 ${JSON.stringify(got.newByThird)}）`)
  // ⑥ 不存在的 person_id：0 条（精确相等，不会拿 NULL 兜底）
  assert.deepEqual(got.newByGhost, [], 'cid 不存在时必须 0 条')
  console.log('[d15-C] recall 收窄：三种写法靠 person_id 收齐 / 旧 includes 不变 / NULL 老行不误配 ✔')
})

test('B4 共享摘要（buildSharedDigest）与 buildDigest 同口径：主人邮箱行算 ownerLines', () => {
  // 背景：`buildSharedDigest` 原来用字面 `pid === 'person:owner'`，于是主人自己的邮箱行
  // （`person:contact:email:<主人邮箱>` 与归一后的 `qq:<主人邮箱>`）在群/共享摘要里被当成第三方。
  const { openDb } = openDbMod
  const { buildSharedDigest } = digestMod
  const dir = join(DIR, 'shared')
  mkdirSync(dir, { recursive: true })
  const { db } = openDb(dir)
  db.exec(`CREATE TABLE IF NOT EXISTS raw_meta (
    id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT, file TEXT, line_no INTEGER,
    seq INTEGER, role TEXT, speaker TEXT, channel TEXT, tombstone INTEGER DEFAULT 0,
    chars INTEGER DEFAULT 0, raw_text TEXT DEFAULT '', at INTEGER, extra TEXT DEFAULT '{}', cwd TEXT DEFAULT '',
    person_id TEXT DEFAULT '', speaker_id TEXT DEFAULT '')`)
  const HOME = '/sdcard/DSHA/生活/数据/home'
  const now = Date.now()
  const put = (person, text, at) => db.prepare('INSERT INTO raw_meta(cwd,role,person_id,raw_text,at,tombstone) VALUES(?,?,?,?,?,0)').run(HOME, 'user', person, text, at)
  put(`person:contact:email:${OWNER_MAIL}`, '哨兵-主人邮箱行', now - 1000)
  put(`person:contact:qq:${OWNER_MAIL}`, '哨兵-主人邮箱塞qq位', now - 2000)
  put('person:contact:qq:2000000002', '哨兵-第三方', now - 3000)

  const sd = buildSharedDigest(db, { now, hours: 12, cfg })
  assert.ok(sd.ownerLines >= 2, `主人邮箱两行必须算 ownerLines，实际 ownerLines=${sd.ownerLines}`)
  assert.ok(String(sd.text).includes('哨兵-主人邮箱行'), '主人邮箱行必须在共享摘要正文里：' + sd.text)
  assert.ok(String(sd.text).includes('哨兵-主人邮箱塞qq位'), '归一后的主人邮箱行也必须在正文里：' + sd.text)
  assert.ok(!String(sd.text).includes('哨兵-第三方'), '第三方行不许进正文：' + sd.text)
  db.close()
  console.log(`[d15-B4] 共享摘要：主人邮箱 2 行全进正文（ownerLines=${sd.ownerLines}），第三方被挡 ✔`)
})

