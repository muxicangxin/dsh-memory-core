/**
 * C-1 / B：`dyMemory.listByPerson` —— **按人取记忆的只读视图**（2026-11-29，D18=C）
 *
 * 这条路径的定位（很重要，别用错）：
 *   - 给「关系轴 / 后续功能」这类**内部消费方**按稳定身份读一批记忆；
 *   - **不是**面向模型的工具，**不许**接进摘要 / 画像 / 注入（契约 §14.4/§14.9）；
 *   - **不做权限判定**：调用方自己已受 scope 约束。
 *
 * 本文件钉住：
 *   ① `person_id` **精确相等**（大小写/子串都不行，NULL 行永远不命中）；
 *   ② 只要 `status='active'`；`sinceDays` 能收窄；
 *   ③ 非法 id（空/控制字符/超长）⇒ 空数组、不抛错；
 *   ④ 返回值只有最小字段（id / subject / kind / text / created_at）。
 *
 * 隔离：/tmp 临时库，不打开生产库；样例值用占位号。
 */
import test from 'node:test'
import assert from 'node:assert'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const DIR = '/tmp/dy-list-by-person-' + process.pid
rmSync(DIR, { recursive: true, force: true })
mkdirSync(DIR, { recursive: true })

const { openDb } = await import('../lib/store/db.js')
const { insertMemory } = await import('../lib/store/memories.js')
const { createMemoryService } = await import('../lib/service.js')
const { setPersonIdContext } = await import('../lib/store/person-id.js')
const { scopeForSession } = await import('../lib/scope.js')
const OWNER_SCOPE = scopeForSession({ cwd: '/sdcard/DSHA/生活/数据/home', sessionId: 's-c1', isOwner: true })
const GROUP_SCOPE = scopeForSession({ cwd: '/sdcard/DSHA/渠道/qq-群/10000000101', sessionId: 'g-c1', isOwner: false })
// 写侧 self 归一要有 selfId 才写 self:<uuid>（否则按设计写 NULL）——测试里显式给上下文
setPersonIdContext(() => ({ ownerQQ: OWNER_QQ, ownerEmails: [], selfId: SELF }))

const OWNER_QQ = '1000000001'
const SELF_UUID = '11111111-2222-3333-4444-555555555555'
const SELF = `self:${SELF_UUID}`

const mkService = (db, warns = null) => createMemoryService({
  db,
  recallFn: async () => [],
  getVectors: () => new Map(),
  getMonitor: () => null,
  getPersona: () => ({ selfId: () => SELF }),
  isOwnerHeader: () => true,
  lastUserMessageAt: () => 0,
  now: () => Date.now(),
  hasColumn: (t, c) => { try { return db.prepare(`PRAGMA table_info(${t})`).all().some((x) => String(x.name) === c) } catch { return false } },
  insertMemory,
  cfg: {},
  log: { info() {}, warn: (m) => { if (warns) warns.push(String(m)) } },
})

test('B listByPerson：按 person_id 精确取、只要 active、非法 id 空返回', async () => {
  const { db } = openDb(join(DIR, 'db'))
  const now = Date.now()
  const put = (text, personId, opts = {}) => insertMemory(db, {
    kind: opts.kind ?? 'fact',
    text,
    speakerId: opts.speakerId ?? '',
    ...(personId ? { personId } : {}),
    extractorVersion: 't',
    scopeType: 'owner',
    createdAt: opts.at ?? now,
    status: opts.status,
    subject: opts.subject,
  })
  // 主人 3 行（其中 1 行 archived 不该出现）、她自己 2 行、NULL 2 行
  await put('主人-甲', 'person:owner', { subject: '喜好', at: now - 1000 })
  await put('主人-乙', 'person:owner', { at: now - 2000 })
  await put('主人-丙-归档', 'person:owner', { at: now - 3000, status: 'archived' })
  await put('她自己-甲', SELF, { at: now - 4000 })
  await put('她自己-乙', SELF, { at: now - 5 * 86400000 })   // 5 天前
  await put('没身份-甲', '', { at: now - 5000 })
  await put('没身份-乙', '', { at: now - 6000 })

  const svc = mkService(db)
  assert.equal(typeof svc.listByPerson, 'function', 'dyMemory 服务必须暴露 listByPerson')

  // ① 精确 + active
  const owner = svc.listByPerson({ personId: 'person:owner', scope: OWNER_SCOPE })
  assert.deepEqual(owner.map((x) => x.text), ['主人-甲', '主人-乙'], `主人只该 2 行（归档不算），实际 ${JSON.stringify(owner.map((x) => x.text))}`)
  assert.deepEqual(Object.keys(owner[0]).sort(), ['created_at', 'id', 'kind', 'subject', 'text'], '返回字段必须是最小集')
  assert.equal(owner[0].subject, '喜好', 'subject 要带出来')

  // ② 她自己 2 行
  const self = svc.listByPerson({ personId: SELF, scope: OWNER_SCOPE })
  assert.deepEqual(self.map((x) => x.text), ['她自己-甲', '她自己-乙'])

  // ③ NULL 行永远不命中（空 personId 也不行）
  assert.deepEqual(svc.listByPerson({ personId: '', scope: OWNER_SCOPE }), [], '空 personId ⇒ 空')
  // ④ 非法 id 不抛错
  for (const bad of ['   ', 'x\u0000y', 'z'.repeat(200)]) {
    assert.deepEqual(svc.listByPerson({ personId: bad, scope: OWNER_SCOPE }), [], `非法 id 必须空返回：${JSON.stringify(bad.slice(0, 12))}`)
  }
  // ⑤ 子串/大小写都不该命中（精确相等）
  assert.deepEqual(svc.listByPerson({ personId: 'owner', scope: OWNER_SCOPE }), [], '旧写法 owner 不该命中（memories 里存的是规范值）')
  assert.deepEqual(svc.listByPerson({ personId: 'person:OWNER', scope: OWNER_SCOPE }), [], '大小写不同不该命中')
  assert.deepEqual(svc.listByPerson({ personId: 'person:own', scope: OWNER_SCOPE }), [], '前缀不该命中')

  // ⑥ sinceDays 收窄
  const recent = svc.listByPerson({ personId: SELF, sinceDays: 2, scope: OWNER_SCOPE })
  assert.deepEqual(recent.map((x) => x.text), ['她自己-甲'], 'sinceDays=2 只留最近那条')
  // ⑦ limit 夹紧
  assert.equal(svc.listByPerson({ personId: 'person:owner', limit: 1, scope: OWNER_SCOPE }).length, 1, 'limit 生效')
  assert.ok(svc.listByPerson({ personId: 'person:owner', limit: 99999, scope: OWNER_SCOPE }).length <= 500, 'limit 上限 500，不炸')
  db.close()
  console.log('[c1-B] listByPerson：精确匹配 / 只要 active / NULL 不命中 / 非法空返回 / sinceDays / limit ✔')
})

test('B listByPerson 不接进任何注入面（静态自查：目录全扫）', async () => {
  // RT-60 P3③：不再扫固定 7 个文件 —— 改成**目录全扫**，以后新增文件也绕不过去
  const { readdirSync, readFileSync } = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  const roots = ['lib/inject', 'lib/consolidate']
  const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((x) => {
    const q = join(d, x.name)
    if (x.isDirectory()) return x.name === 'node_modules' ? [] : walk(q)
    return x.isFile() && (x.name.endsWith('.js') || x.name.endsWith('.mjs')) ? [q] : []
  })
  const hits = []
  let scanned = 0
  const base = fileURLToPath(new URL('..', import.meta.url))
  for (const r of roots) {
    let files = []
    try { files = walk(join(base, r)) } catch { files = [] }
    for (const f of files) {
      scanned += 1
      if (readFileSync(f, 'utf8').includes('listByPerson')) hits.push(f.slice(base.length))
    }
  }
  assert.ok(scanned >= 10, `目录全扫应扫到足够多文件（实际 ${scanned}），否则路径写错了`)
  assert.deepEqual(hits, [], `listByPerson 不许出现在注入/画像/日结路径：${JSON.stringify(hits)}`)
  console.log(`[c1-B] 静态自查（目录全扫）：${roots.join(' + ')} 共 ${scanned} 个文件，0 命中 ✔`)
})

test('B-负向① 群房 scope 取不到 scope_type=owner 的行（fail-closed：跨房不外泄）', async () => {
  const { db } = openDb(join(DIR, 'db-neg1'))
  const now = Date.now()
  const put = (text, scopeType, scopeId, at) => insertMemory(db, {
    kind: 'fact', text, personId: 'person:owner', speakerId: '', extractorVersion: 't',
    scopeType, scopeId, createdAt: at,
  })
  // 同一个人（person:owner），两条不同可见范围的行：owner 房一条、群房一条
  await put('主人房-只有主人能看', 'owner', '', now - 1000)
  await put('群房-群里能看', 'group', GROUP_SCOPE.groupId, now - 2000)   // 群的 scope_id 是 `qq:<群号>`（不是裸群号）

  const svc = mkService(db)
  // owner scope：两条都能看
  const asOwner = svc.listByPerson({ personId: 'person:owner', scope: OWNER_SCOPE })
  assert.deepEqual(asOwner.map((x) => x.text).sort(), ['主人房-只有主人能看', '群房-群里能看'].sort(), `owner 房应两条都看得到，实际 ${JSON.stringify(asOwner.map((x) => x.text))}`)
  // 群房 scope：**只**能看到 scope_type='group' 那条，owner 行必须被挡住
  const asGroup = svc.listByPerson({ personId: 'person:owner', scope: GROUP_SCOPE })
  assert.deepEqual(asGroup.map((x) => x.text), ['群房-群里能看'], `群房只该看到 group 那条，实际 ${JSON.stringify(asGroup.map((x) => x.text))}`)
  assert.ok(!asGroup.some((x) => x.text === '主人房-只有主人能看'), 'owner 行绝不许从群房漏出')
  db.close()
  console.log('[c1-B] 负向①：群房 scope 只看到 group 行，owner 行被挡 ✔')
})

test('B-负向② 不给 scope ⇒ 空 + warn（fail-closed，绝不默认全库）', async () => {
  const { db } = openDb(join(DIR, 'db-neg2'))
  const now = Date.now()
  await insertMemory(db, { kind: 'fact', text: '主人-有 scope 才该看到', personId: 'person:owner', speakerId: '', extractorVersion: 't', scopeType: 'owner', createdAt: now - 1000 })
  const warns = []
  const svc = mkService(db, warns)

  // ① 完全不传 scope
  assert.deepEqual(svc.listByPerson({ personId: 'person:owner' }), [], '不给 scope 必须空返回')
  // ② 传 null / 非对象
  assert.deepEqual(svc.listByPerson({ personId: 'person:owner', scope: null }), [], 'scope=null 必须空返回')
  assert.deepEqual(svc.listByPerson({ personId: 'person:owner', scope: 'owner' }), [], 'scope 非对象必须空返回')
  // ③ level 为空的壳
  assert.deepEqual(svc.listByPerson({ personId: 'person:owner', scope: { level: '' } }), [], 'level 为空必须空返回')
  // ④ 未知 scope（unknown = 无归属会话）
  assert.deepEqual(svc.listByPerson({ personId: 'person:owner', scope: scopeForSession({ cwd: '/tmp/unknown-workspace-x', sessionId: 'u', isOwner: false }) }), [], 'unknown scope 必须空返回')
  // 而且每一次都要留 warn（可观测，不是静默）
  const refused = warns.filter((m) => m.includes('listByPerson') && m.includes('fail-closed'))
  assert.equal(refused.length, 5, `5 次拒绝应留 5 条 warn，实际 ${refused.length} 条：${JSON.stringify(warns)}`)
  // 对照：给了合法 scope 就能看到（证明上面是"闸门"而不是"数据没写进去"）
  assert.deepEqual(svc.listByPerson({ personId: 'person:owner', scope: OWNER_SCOPE }).map((x) => x.text), ['主人-有 scope 才该看到'])
  db.close()
  console.log(`[c1-B] 负向②：5 种无 scope 形态全部空返回 + 5 条 warn；给 scope 后正常取到 ✔`)
})
