/**
 * D16：身份构造收敛（2026-11-29）
 *
 * A `RawArchive.personOfUser()` 不再自己拼 `person:contact:*`，改为调用 `lib/store/person-id.js`
 *   的构造器/主人口径 —— 产出必须与 D15 之后完全一致（含邮箱 `email:` 拼法、群 `group:`、主人号）。
 * B `dy_memory_recall` 的 `contactId` 正式进工具 schema；非 `person:` / `self:` 前缀的值
 *   **不报错**（收窄参数不是权限）：旧子串收窄照旧，person_id 分支跳过，并留一条可 grep 的 warn。
 * C `buildSelfRecap` 不再字面比较 `person:owner`：主人自己的邮箱行也属于「她的近况」，
 *   但群行/第三方行仍必须被跳过。
 *
 * 隔离：/tmp 临时库；不打开生产库；样例值用占位号（真号只以 `<主人QQ>` 出现在文档里）。
 */
import test from 'node:test'
import assert from 'node:assert'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

const DIR = '/tmp/dy-identity-tidy-' + process.pid
rmSync(DIR, { recursive: true, force: true })
mkdirSync(DIR, { recursive: true })

const OWNER_QQ = '1000000001'
const OWNER_MAIL = `${OWNER_QQ}@qq.com`
const owner = { ownerQQ: OWNER_QQ, ownerEmail: 'owner@example.invalid', ownerAddresses: ['owner@example.invalid', OWNER_MAIL], ownerDirs: ['/sdcard/DSHA/生活/数据/home'] }

const store = await import('../lib/store/person-id.js')
const { RawArchive } = await import('../lib/ingest/archive.js')
const { openDb } = await import('../lib/store/db.js')
const { buildSelfRecap } = await import('../lib/inject/digest.js')

const makeArchive = (ownerCfg = owner) => {
  const dir = join(DIR, 'arc-' + Math.random().toString(36).slice(2))
  mkdirSync(dir, { recursive: true })
  const { db } = openDb(dir)
  return { arc: new RawArchive({ db, dir: join(dir, 'raw'), log: { info() {}, warn() {} }, owner: ownerCfg }), db }
}

test('A archive 身份构造走单一真源：邮箱 / 群 / QQ / 主人 与 store 构造器逐字一致', () => {
  const { arc, db } = makeArchive()
  // 邮箱：他人 → email 拼法；主人邮箱（两种写法）→ person:owner
  assert.equal(arc.personOfUser('/sdcard/DSHA/渠道/email', 'friend@example.com'), store.buildContactPersonId({ channel: 'email', contactId: 'friend@example.com' }), '邮箱他人行必须与构造器一致')
  assert.equal(arc.personOfUser('/sdcard/DSHA/渠道/email', 'FRIEND@Example.com'), 'person:contact:email:friend@example.com', '邮箱要小写归一')
  assert.equal(arc.personOfUser('/sdcard/DSHA/渠道/email', 'owner@example.invalid'), 'person:owner', '主人邮箱（ownerEmail）→ person:owner')
  assert.equal(arc.personOfUser('/sdcard/DSHA/渠道/email', OWNER_MAIL), 'person:owner', '主人 QQ 邮箱 → person:owner')
  // QQ：他人 → qq 拼法；主人号 → person:owner
  assert.equal(arc.personOfUser('/sdcard/DSHA/渠道/qq-私聊/2000000002', '2000000002'), store.buildContactPersonId({ channel: 'qq', contactId: '2000000002' }), 'QQ 他人行必须与构造器一致')
  assert.equal(arc.personOfUser('/sdcard/DSHA/渠道/qq', OWNER_QQ), 'person:owner', '主人号 → person:owner')
  assert.equal(arc.personOfUser('/sdcard/DSHA/渠道/qq-私聊/2000000002', ''), 'person:contact:qq:2000000002', '目录解析出的 QQ 号同拼法')
  // 群：三种来源都产 group 拼法，且永远不是主人
  assert.equal(arc.personOfUser('/sdcard/DSHA/渠道/qq-群/10000000101', ''), store.buildContactPersonId({ channel: 'qq', contactId: '10000000101', group: true }), '群目录 → group 拼法')
  assert.equal(arc.personOfUser('/sdcard/DSHA/渠道/qq-群/群_900000003', ''), 'person:contact:qq:group:900000003', '旧群目录形态 → group 拼法')
  assert.equal(arc.personOfUser('/sdcard/DSHA/渠道/qq-群', '', { groupId: '10000000101' }), 'person:contact:qq:group:10000000101', 'srcMsg.groupId → group 拼法')
  assert.equal(arc.personOfUser('/sdcard/DSHA/渠道/qq-群', '', { groupId: OWNER_QQ }), `person:contact:qq:group:${OWNER_QQ}`, '群号恰等于主人号也不许变 person:owner')
  // 主人目录兜底
  assert.equal(arc.personOfUser('/sdcard/DSHA/生活/数据/home', ''), 'person:owner', '主人目录 → person:owner')
  db.close()
  console.log('[d16-A] archive 身份构造：邮箱/群/QQ/主人 四类全部与 store 构造器逐字一致 ✔')
})

test('B contactId 进 schema + 非法前缀"忽略并 warn 不报错"', () => {
  const toolDir = join(DIR, 'tool')
  mkdirSync(toolDir, { recursive: true })
  const childPath = join(DIR, 'child.mjs')
  const indexPath = new URL('../lib/index.js', import.meta.url).href
  const memoriesPath = new URL('../lib/store/memories.js', import.meta.url).href
  writeFileSync(childPath, `
const warnLines = []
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
const schema = registered.dy_memory_recall?.parameters
const { insertMemory } = await import(${JSON.stringify(memoriesPath)})
const { DatabaseSync } = await import('node:sqlite')
const db = new DatabaseSync(process.env.DY_MEMORY_DIR + '/memory.db')
const put = (text, speakerId, personId) => insertMemory(db, { kind: 'fact', text, speakerId, ...(personId ? { personId } : {}), extractorVersion: 't', scopeType: 'owner' })
await put('qifora A', 'owner', 'person:owner')
await put('qifora B', 'contact:2000000002', 'person:contact:qq:2000000002')
db.close()
const exec = { agent: { session: { header: { cwd: '/root/qq-agent/QQ会话/私聊_${OWNER_QQ}', id: 's-d16' } } } }
const call = async (contactId) => {
  const res = await registered.dy_memory_recall.execute({ query: 'qifora', contactId, limit: 20 }, exec)
  const obj = JSON.parse(String(res?.detail ?? '{}'))
  return { ok: obj.ok, count: obj.count, items: (obj.items ?? []).map((x) => x.text).sort() }
}
const prefixed = await call('person:owner')
const legacyWord = await call('owner')
const garbage = await call('随便写的词')
// warn 注入取证：contactId 里塞换行，日志里不许出现伪日志行
const injected = await call('x\\nFAKE-WARN-INJECT')
const { readFileSync, existsSync } = await import('node:fs')
const logFile = process.env.DY_MEMORY_DIR + '/logs/memory.log'
const lines = existsSync(logFile) ? readFileSync(logFile, 'utf8').split('\\n') : []
const contactWarns = lines.filter((l) => l.includes('contactId 非 person:/self: 前缀'))
console.log('CHILD ' + JSON.stringify({
  hasContactId: Boolean(schema?.properties?.contactId),
  contactIdType: schema?.properties?.contactId?.type ?? null,
  contactIdDesc: String(schema?.properties?.contactId?.description ?? '').slice(0, 60),
  required: schema?.required ?? [],
  prefixed, legacyWord, garbage,
  injectedOk: injected.ok,
  contactWarnCount: contactWarns.length,
  fakeLinePresent: lines.some((l) => l.startsWith('FAKE-WARN-INJECT')),
  warnSample: String(contactWarns[contactWarns.length - 1] ?? '').slice(0, 160),
}))
`, 'utf8')
  const out = spawnSync(process.execPath, [childPath], { encoding: 'utf8', timeout: 120_000, env: { ...process.env, DY_MEMORY_DIR: toolDir } })
  const line = String(out.stdout ?? '').split('\n').find((l) => l.startsWith('CHILD '))
  assert.ok(line, `子进程应输出 CHILD；stdout=${String(out.stdout).slice(-800)} stderr=${String(out.stderr).slice(-800)}`)
  const got = JSON.parse(line.slice(6))

  // ① schema 里正式声明
  assert.equal(got.hasContactId, true, 'dy_memory_recall.parameters.properties 必须有 contactId')
  assert.equal(got.contactIdType, 'string', 'contactId 类型应是 string')
  assert.ok(got.contactIdDesc.length > 0, 'contactId 要有描述')
  assert.deepEqual(got.required, ['query'], 'required 仍只有 query（contactId 是可选）')
  // ② 合法前缀：按 person_id 精确收窄
  assert.deepEqual(got.prefixed.items, ['qifora A'], `person:owner 只应收那一行（实际 ${JSON.stringify(got.prefixed)}）`)
  // ③ 旧用法（无前缀子串）：逐字保留，不报错
  assert.equal(got.legacyWord.ok, true, '无前缀的旧用法不许报错')
  assert.ok(got.legacyWord.items.includes('qifora A'), `旧子串收窄仍要命中 speaker_id=owner 的行（实际 ${JSON.stringify(got.legacyWord)}）`)
  // ④ 乱写的词：不报错、0 条（且 person_id 分支不参与 —— 不会因为"随便一个词"命中 person:owner）
  assert.equal(got.garbage.ok, true, '乱写的 contactId 不许报错（它是收窄参数不是权限）')
  assert.deepEqual(got.garbage.items, [], `乱写的词应收不到任何行（实际 ${JSON.stringify(got.garbage)}）`)
  // ⑤ warn 转义：值里含换行时，日志仍只有一行、不出现伪日志行
  assert.ok(got.contactWarnCount >= 1, `非前缀值必须留 warn（实际 ${got.contactWarnCount} 条）`)
  assert.equal(got.fakeLinePresent, false, '接触值里的换行不许在日志里造出伪日志行')
  assert.ok(got.warnSample.includes('\\n'), `warn 里应是被 JSON.stringify 转义过的值（实际 ${got.warnSample}）`)
  console.log('[d16-B] contactId：进 schema ✔ / 合法前缀按 person_id 收窄 ✔ / 旧子串保留 ✔ / 乱写词不报错 0 条 ✔ / warn 已转义（单行）✔')
})
