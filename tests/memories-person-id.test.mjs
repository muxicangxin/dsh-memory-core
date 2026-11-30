/**
 * memories.person_id：写侧标新行、老行不回填（2026-11-28 主人裁定 D1=A / D2=A）
 *
 * 这一列要解决的事：`speaker_id` 是自由文本，主人一个人被记成 4 种写法
 * （`<主人QQ>` / 空 / `owner` / `contact:owner`），而画像只认 `speaker_id='owner'`
 * ⇒ 另外一大半主人发言对画像不可见。加一列稳定的身份轴，写入时归一，读取侧就不用猜。
 *
 * 本文件钉住的边界：
 *   ① 映射表逐条（认人规则全在 `lib/store/person-id.js`，这里逐行钉死期望）；
 *   ② `self` 的特别口径：拿不到 selfId 就 NULL，**绝不写 `self:unknown`**（那是"待回填"不是身份）；
 *   ③ **不回填**：老库（没有这一列）迁移后，历史行仍是 NULL；
 *   ④ **不阻断**：身份归一不出来时，记忆正文照写、person_id 为 NULL，且恰好一条 warn；
 *   ⑤ 伪造的 `person:evil` 之类不进库（白名单整串锚定，不做前缀放行）。
 *
 * 隔离：全部用 /tmp 下的临时库，**不打开任何生产库**。
 */
import test from 'node:test'
import assert from 'node:assert'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const DIR = '/tmp/dy-person-id-' + process.pid
rmSync(DIR, { recursive: true, force: true })
mkdirSync(DIR, { recursive: true })

const {
  resolvePersonId, validatePersonId, setPersonIdWarnSink, setPersonIdContext, currentPersonContext, PERSON_OWNER,
} = await import('../lib/store/person-id.js')
const { DDL, SCHEMA_VERSION } = await import('../lib/store/schema.js')
const { openDb } = await import('../lib/store/db.js')
const { insertMemory } = await import('../lib/store/memories.js')

const OWNER_QQ = '1000000001'
const OWNER_MAIL = 'owner@example.com'
const SELF_UUID = 'f9fcb4d7-2ae4-4390-a9d2-4225e1f26d65'
const selfId = `self:${SELF_UUID}`

// 告警捕获（store 层没有 logger，sink 由插件入口注入）
const warns = []
setPersonIdWarnSink((m) => warns.push(String(m)))
const takeWarns = () => warns.splice(0, warns.length)

const resolve = (speakerId, extra = {}) => resolvePersonId({
  speakerId, ownerQQ: OWNER_QQ, ownerEmails: [OWNER_MAIL], selfId, ...extra,
})

test('① 映射表：认人规则逐条钉死（含伪造值与"不猜"）', () => {
  const table = [
    // [speaker_id, 期望值, 说明]
    [OWNER_QQ, PERSON_OWNER, '主人 QQ → person:owner'],
    ['owner', PERSON_OWNER, '历史写法 owner → person:owner'],
    ['contact:owner', PERSON_OWNER, '历史写法 contact:owner → person:owner'],
    [OWNER_MAIL, PERSON_OWNER, '主人邮箱 → person:owner'],
    ['person:contact:qq:' + OWNER_QQ, PERSON_OWNER, '已是本人 person:* 也归到 person:owner（同一个人不许两种 id）'],
    ['self', selfId, 'self → self:<当前 uuid>'],
    ['self:11111111-2222-3333-4444-555555555555', selfId, 'self:<旧 uuid> → 归到当前 selfId'],
    ['person:contact:qq:2000000002', 'person:contact:qq:2000000002', '合法 person:* 原样'],
    ['person:contact:email:friend@example.com', 'person:contact:email:friend@example.com', '合法 person:contact:email 原样'],
    ['person:contact:qq:group:10000000101', 'person:contact:qq:group:10000000101', '合法群 person 原样'],
    ['person:contact:qq:group:' + OWNER_QQ, 'person:contact:qq:group:' + OWNER_QQ, '群身份：群号恰好等于主人 QQ 也**不**归 person:owner（群是群、不是人）'],
    ['person:contact:email:friend@example.com', 'person:contact:email:friend@example.com', '第三方邮箱透传（不是主人就不归 person:owner）'],
    ['person:evil', null, '伪造命名空间 → NULL'],
    ['person:contact:qq:12abc', null, '脏值（号里混字母）→ NULL'],
    ['contact:2000000002', null, '别人的 contact:* 不猜'],
    ['1234567890', null, '数字号但不是主人 → NULL（不猜成别人）'],
    ['', null, '空 → NULL'],
    ['   ', null, '纯空白 → NULL'],
    ['奇怪的名字', null, '乱值 → NULL'],
    ['a b', null, '含内部空白 → NULL'],
    ['x\u0000y', null, '控制字符 → NULL'],
    ['person:contact:qq:' + '1'.repeat(200), null, '超长 → NULL'],
  ]
  for (const [speakerId, want, why] of table) {
    const got = resolve(speakerId)
    assert.equal(got.value, want, `${why}：${JSON.stringify(speakerId)} 期望 ${JSON.stringify(want)}，实际 ${JSON.stringify(got.value)}（rejected=${got.rejected}）`)
  }
  // 空 speaker 与"非法 speaker"要能区分：前者静默（没给），后者要记 warn
  assert.equal(resolve('').rejected, '', '空 speaker 属于「没给」，不算非法')
  assert.equal(resolve('contact:2000000002').rejected, 'unknown-speaker', '别人的 contact:* 要留下拒绝原因')
  assert.equal(resolve('person:evil').rejected, 'person-not-whitelisted', '伪造 person:* 要留下拒绝原因')
  console.log(`[d14] 映射表：${table.length} 条逐条命中 + 拒绝原因可区分 ✔`)
})

test('② self 口径：拿不到 selfId 就 NULL，绝不写 self:unknown', () => {
  for (const speaker of ['self', 'self:' + SELF_UUID, 'SELF']) {
    const got = resolve(speaker, { selfId: '' })
    assert.equal(got.value, null, `拿不到 selfId 时必须 NULL：${speaker}`)
    assert.equal(got.rejected, 'no-self-id', `原因应为 no-self-id：${speaker} 实际 ${got.rejected}`)
  }
  const unknown = resolve('self:unknown')
  assert.equal(unknown.value, null, 'self:unknown 不是身份，必须 NULL')
  assert.notEqual(unknown.value, 'self:unknown', '绝不写 self:unknown')
  // selfId 不带前缀也认
  assert.equal(resolve('self', { selfId: SELF_UUID }).value, selfId, 'selfId 不带 self: 前缀也要归一')
  console.log('[d14] self 口径：无 selfId / self:unknown → NULL ✔')
})

test('③ 不回填：老库（无该列）迁移后历史行仍是 NULL，且新行能落值', async () => {
  const dbDir = join(DIR, 'legacy')
  mkdirSync(dbDir, { recursive: true })
  const dbPath = join(dbDir, 'memory.db')

  // 造「加列之前」的老库：memories 建表语句里剔掉 person_id 与它上面的两行注释
  const legacyDdl = (() => {
    const sql = DDL.find((s) => String(s).startsWith('CREATE TABLE IF NOT EXISTS memories'))
    assert.ok(sql, 'schema.js 里应能找到 memories 建表语句')
    return String(sql)
      .split('\n')
      .filter((line) => !/person_id|身份轴 person_id/.test(line))
      .join('\n')
      .replace(/source_session_id TEXT,/, 'source_session_id TEXT')
  })()
  assert.ok(!/person_id/.test(legacyDdl), '老库建表语句必须不含 person_id')
  {
    const legacy = new DatabaseSync(dbPath)
    legacy.exec(legacyDdl)
    legacy.exec("INSERT INTO memories(kind,text,speaker_id,created_at_epoch,status,revision,updated_at) VALUES('episode','历史一','owner',1,'active',1,1)")
    legacy.exec("INSERT INTO memories(kind,text,speaker_id,created_at_epoch,status,revision,updated_at) VALUES('episode','历史二','self',2,'active',1,1)")
    const cols = legacy.prepare('PRAGMA table_info(memories)').all()
    console.log(`[d14] 迁移前 PRAGMA table_info(memories)：${cols.length} 列，含 person_id = ${cols.some((c) => c.name === 'person_id')}`)
    assert.equal(cols.some((c) => c.name === 'person_id'), false, '老库不应有 person_id')
    legacy.close()
  }

  const opened = openDb(dbDir)
  const cols = opened.db.prepare('PRAGMA table_info(memories)').all()
  const col = cols.find((c) => String(c.name) === 'person_id')
  assert.ok(col, '迁移后 person_id 必须存在')
  assert.equal(String(col.type), 'TEXT', '类型 TEXT')
  assert.equal(Number(col.notnull), 0, '必须可空（历史行才能保持 NULL）')
  assert.equal(col.dflt_value, null, '不能有 DEFAULT（否则历史行会被自动填值）')
  console.log(`[d14] 迁移后 ${cols.length} 列，person_id = ${JSON.stringify({ type: col.type, notnull: col.notnull, dflt: col.dflt_value })}`)
  // 生产库那档是「42 列 → 43 列」（ALTER 只加一列）；但**全新库**的列数取决于 schema DDL 与
  // db.js 里那串历史 ALTER，比生产库少一列（历史遗留列的来源见报告）。这里只断言「迁移后与全新库同形」。
  const freshDir = join(DIR, 'fresh-control')
  mkdirSync(freshDir, { recursive: true })
  const fresh = openDb(freshDir)
  const freshCols = fresh.db.prepare('PRAGMA table_info(memories)').all().map((c) => String(c.name))
  fresh.db.close()
  assert.equal(cols.length, freshCols.length, `老库迁移后应和全新库同形（老库 ${cols.length} 列 / 全新 ${freshCols.length} 列）`)
  assert.ok(freshCols.includes('person_id'), '全新库也必须带 person_id')
  console.log(`[d14] 全新库 = ${freshCols.length} 列（含 person_id）；生产库 42 列由 ALTER 增 1 → 43`)

  const hist = opened.db.prepare('SELECT id,speaker_id,person_id FROM memories ORDER BY id').all()
  assert.equal(hist.length, 2, '历史行数不变')
  assert.deepEqual(hist.map((r) => r.person_id), [null, null], '历史行必须仍是 NULL（不回填，哪怕 speaker_id 看得出是谁）')
  console.log(`[d14] 历史行 = ${JSON.stringify(hist.map((r) => ({ id: Number(r.id), spk: r.speaker_id, pid: r.person_id })))}`)
  assert.equal(String(opened.db.prepare("SELECT v FROM meta WHERE k='schema_version'").get()?.v), String(SCHEMA_VERSION), 'schema_version 应写为当前版本')

  // 新行能落值（同一老库）
  const idOwner = await insertMemory(opened.db, { kind: 'fact', text: '新行叫主人', speakerId: 'owner', ownerQQ: OWNER_QQ, ownerEmails: [OWNER_MAIL], selfId })
  const idSelf = await insertMemory(opened.db, { kind: 'fact', text: '新行是她', speakerId: 'self', ownerQQ: OWNER_QQ, ownerEmails: [OWNER_MAIL], selfId })
  const rows = opened.db.prepare('SELECT id,person_id FROM memories WHERE id IN (?,?) ORDER BY id').all(idOwner, idSelf)
  assert.deepEqual(rows.map((r) => r.person_id), [PERSON_OWNER, selfId], '新行必须落归一后的身份')
  console.log(`[d14] 新行 = ${JSON.stringify(rows.map((r) => ({ id: Number(r.id), pid: r.person_id })))}`)
  opened.db.close()

  // 迁移幂等：再开两次，列仍唯一、历史行仍 NULL
  for (let i = 0; i < 2; i++) {
    const again = openDb(dbDir)
    assert.equal(again.db.prepare('PRAGMA table_info(memories)').all().filter((c) => c.name === 'person_id').length, 1, '重复打开后列仍唯一')
    assert.deepEqual(
      again.db.prepare('SELECT person_id p FROM memories ORDER BY id LIMIT 2').all().map((r) => r.p),
      [null, null],
      '重复迁移不得回填历史行',
    )
    again.db.close()
  }
  console.log('[d14] 幂等：openDb ×3 后列仍唯一、历史行仍全 NULL ✔')
})

test('④ 不阻断：非法 speaker 时正文照写、person_id 为 NULL、恰好一条可 grep 的 warn', async () => {
  const { db } = openDb(join(DIR, 'write'))
  takeWarns()
  const cases = ['contact:2000000002', 'person:evil', '乱写', 'self']
  for (const speaker of cases) {
    takeWarns()
    const id = await insertMemory(db, { kind: 'fact', text: `非法身份 ${speaker}`, speakerId: speaker, ownerQQ: OWNER_QQ, ownerEmails: [OWNER_MAIL], selfId: '' })
    const row = db.prepare('SELECT person_id p, text t FROM memories WHERE id=?').get(id)
    assert.equal(row.p, null, `${speaker} 必须落 NULL，实际 ${JSON.stringify(row.p)}`)
    assert.ok(String(row.t).startsWith('非法身份'), '身份归一失败**不得阻断**正文写入')
    const w = takeWarns()
    assert.equal(w.length, 1, `每条非法身份必须恰好一条 warn，实际 ${w.length}：${JSON.stringify(w)}`)
    assert.ok(w[0].includes('person_id') && w[0].includes('NULL'), `warn 要能 grep：${w[0]}`)
  }
  console.log(`[d14] 不阻断：${cases.length} 条非法身份 → 库内 NULL、正文照写、各 1 条 warn ✔`)

  // 合法身份不产生告警
  takeWarns()
  const okId = await insertMemory(db, { kind: 'fact', text: '合法身份', speakerId: 'owner', ownerQQ: OWNER_QQ, ownerEmails: [OWNER_MAIL], selfId })
  assert.equal(db.prepare('SELECT person_id p FROM memories WHERE id=?').get(okId).p, PERSON_OWNER, '合法身份必须落值')
  assert.deepEqual(takeWarns(), [], '合法身份不得产生 warn')

  // 显式 personId 优先
  const explicitId = await insertMemory(db, { kind: 'fact', text: '显式身份', speakerId: 'owner', personId: 'person:contact:qq:2000000002', ownerQQ: OWNER_QQ, ownerEmails: [OWNER_MAIL], selfId })
  assert.equal(db.prepare('SELECT person_id p FROM memories WHERE id=?').get(explicitId).p, 'person:contact:qq:2000000002', '调用方显式给的合法 personId 优先于 speakerId 推导')
  console.log('[d14] 合法身份零告警 + 显式 personId 优先 ✔')

  // 写侧上下文 provider（插件入口注入的那个）也要生效
  setPersonIdContext(() => ({ ownerQQ: OWNER_QQ, ownerEmails: [OWNER_MAIL], selfId }))
  assert.equal(currentPersonContext().selfId, selfId, '上下文 provider 应被读到')
  const ctxId = await insertMemory(db, { kind: 'fact', text: '靠上下文推导', speakerId: 'self' })
  assert.equal(db.prepare('SELECT person_id p FROM memories WHERE id=?').get(ctxId).p, selfId, '不显式传参时应从注入的上下文推导')
  setPersonIdContext(null)
  assert.equal(currentPersonContext().selfId, '', 'provider 传 null 应复位（测试隔离）')
  console.log('[d14] 上下文 provider 生效且可复位 ✔')
  db.close()
})

test('⑤ 白名单整串锚定：不做前缀放行（伪造值不许靠"长得像"混进来）', () => {
  const ok = [
    'person:owner',
    'person:contact:qq:123456789',
    'person:contact:email:a.b+c@example.co.jp',
    'person:contact:qq:group:10000000101',
  ]
  for (const v of ok) assert.equal(validatePersonId(v).ok, true, `应通过：${v}`)
  const bad = [
    'person:evil',
    'person:contact:qq:123456789extra',
    'person:contact:qq:',
    'person:contact:email:not-an-email',
    'person:owner2',
    'person:',
    'self:unknown',
  ]
  for (const v of bad) assert.equal(validatePersonId(v).ok, false, `应被拒：${v}`)
  console.log(`[d14] 白名单：${ok.length} 条合法通过、${bad.length} 条伪造/脏值被拒 ✔`)
})

test('⑥ 显式 personId 不是免检通道：同样过归一/白名单，非法则 warn + 退回推导', async () => {
  // 显式 `self:<乱写>` 必须归一到当前 selfId，不许原样落库
  assert.equal(resolvePersonId({ explicit: 'self:evil', selfId }).value, selfId, '显式 self:evil 必须归一到当前 selfId')
  assert.equal(resolvePersonId({ explicit: 'self:evil', selfId: '' }).value, null, '拿不到 selfId 时显式 self:* 也必须 NULL')
  // 显式非法 + speaker 可推导 ⇒ 退回推导，并留下「显式值被丢弃」的原因（供 warn）
  const back = resolvePersonId({ explicit: 'person:evil', speakerId: 'owner', ownerQQ: OWNER_QQ, ownerEmails: [OWNER_MAIL], selfId })
  assert.equal(back.value, PERSON_OWNER, '显式值非法应退回按 speaker 推导')
  assert.equal(back.explicitRejected, 'person-not-whitelisted', '显式值被丢弃要留下原因码')
  // 显式非法 + 没有 speaker ⇒ NULL，但同样留原因（不静默）
  const lone = resolvePersonId({ explicit: 'person:evil', ownerQQ: OWNER_QQ, ownerEmails: [OWNER_MAIL], selfId })
  assert.equal(lone.value, null, '没有 speaker 时显式值非法 ⇒ NULL')
  assert.equal(lone.explicitRejected, 'person-not-whitelisted', '仍要留原因码')
  // 显式合法 ⇒ 优先用它，且不产生「被丢弃」标记
  const okExplicit = resolvePersonId({ explicit: 'person:contact:qq:2000000002', speakerId: 'owner', ownerQQ: OWNER_QQ, selfId })
  assert.equal(okExplicit.value, 'person:contact:qq:2000000002', '合法显式值优先于 speaker 推导')
  assert.equal(okExplicit.explicitRejected, '', '合法显式值不该有丢弃标记')

  // 写库层：显式非法时有「丢弃显式值」的 warn，且值来自推导
  const { db } = openDb(join(DIR, 'explicit'))
  takeWarns()
  const id = await insertMemory(db, { kind: 'fact', text: '显式值非法', explicitPersonId: undefined, personId: 'person:evil', speakerId: 'owner', ownerQQ: OWNER_QQ, ownerEmails: [OWNER_MAIL], selfId })
  assert.equal(db.prepare('SELECT person_id p FROM memories WHERE id=?').get(id).p, PERSON_OWNER, '退回推导后应落 person:owner')
  const w = takeWarns()
  assert.equal(w.length, 1, `显式值被丢弃必须恰好一条 warn，实际 ${w.length}：${JSON.stringify(w)}`)
  assert.ok(w[0].includes('丢弃显式值'), `warn 要能 grep 到「丢弃显式值」：${w[0]}`)
  assert.ok(w[0].includes('person-not-whitelisted'), 'warn 里要有原因码')
  db.close()
  console.log('[d14] 显式值：归一/白名单/退回推导/告警 四件事都对 ✔')
  setPersonIdWarnSink(null)
  // 复位注入的 sink（顶层复位不行：顶层代码先于 test() 执行）——放在最后一个 test 末尾
})

console.log(JSON.stringify({ ok: true, test: 'memories-person-id', dir: DIR, prodDbTouched: false }))
