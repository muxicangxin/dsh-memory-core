/**
 * 契约 §18.9：`dyMemory.channelEvents`（只读渠道 episode）—— Step2b 的权限矩阵与 fail-closed 口径。
 *
 * 这个文件存在的理由：人格层原来**直开生产 memory.db** 读 `source_channel='douyin'`（§15.5 #2）。
 * 把读收进服务后，「能不能读」从「有没有那个文件的读权限」变成「身份 + scope 两道闸」，
 * 于是必须逐条钉住**拒绝**的方向 —— 因为这类方法写错的方式几乎都是「多给了」：
 *
 *   ① 无 header / 子智能体 ⇒ 拒（不许把 `undefined` 当"本机受信"）；
 *   ② 插件身份只认 `servicePluginChannelReadAllowlist`（默认 `['dsh-persona-core']`）——
 *      写白名单成员 / 日记读白名单成员**都不该**顺带被放进来；
 *   ③ 用户会话只认 owner；scope 解析抛错 ⇒ `E_SCOPE`（**不许**退化成无谓词全表）；
 *   ④ 数据面三道收窄：渠道白名单 / `kind='episode' AND status='active'` / scope 守卫；
 *      任何一道去掉，本文件都要红（反向控制见报告）。
 *   ⑤ 拒绝与异常都**不抛**到调用方：回 `{ok:false, code}` + 空集 + 一条 warn。
 *
 * 装置纪律：只在 `DY_MEMORY_DIR` 临时目录建库；不碰生产 memory.db（也不打开它）。
 */
import assert from 'node:assert'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

// 名字刻意不叫 DATA_DIR：`tests/test-isolation-gate.test.mjs` 规则 C 把「裸 DATA_DIR 直接喂 openDb」
// 当作「生产兜底」拦下（那是从 lib/config.js 取到的生产目录）。这里是本文件自己的临时目录。
const TMP_DIR = `/tmp/dy-channel-events-${process.pid}`
process.env.DY_MEMORY_DIR = TMP_DIR
rmSync(TMP_DIR, { recursive: true, force: true })
mkdirSync(TMP_DIR, { recursive: true })

const { openDb } = await import('../lib/store/db.js')
const { insertMemory } = await import('../lib/store/memories.js')
const { createMemoryService, CHANNEL_READ_CHANNELS } = await import('../lib/service.js')
const { scopeForSession } = await import('../lib/scope.js')

const OWNER_CWD = '/sdcard/DSHA/生活/数据/home'
const GROUP_CWD = '/sdcard/DSHA/渠道/qq-群/70000000001'
const PEER_CWD = '/sdcard/DSHA/渠道/qq-私聊/20000000003'
const DOUYIN_ROOM = '/sdcard/DSHA/渠道/douyin'

const { db } = openDb(TMP_DIR)

const warns = []
const log = { info() {}, warn: (m) => warns.push(String(m)) }

const make = (over = {}) => createMemoryService({
  db,
  cfg: {},
  log,
  dataDir: TMP_DIR,
  isOwnerHeader: (h) => String(h?.cwd ?? '') === OWNER_CWD,
  scopeForHeader: (h) => scopeForSession({ cwd: String(h?.cwd ?? ''), sessionId: String(h?.id ?? ''), isOwner: String(h?.cwd ?? '') === OWNER_CWD }),
  hasColumn: () => true,
  insertMemory,
  recallFn: async () => [],
  getVectors: () => new Map(),
  getMonitor: () => null,
  getPersona: () => null,
  lastUserMessageAt: () => null,
  now: () => Date.now(),
  ...over,
})
const svc = make()

const OWNER = { cwd: OWNER_CWD, id: 's-owner' }
const PLUGIN = { origin: 'plugin', plugin: 'dsh-persona-core' }

/** 造一条记忆（可控 kind / status / scope / channel）。 */
async function seed({ text, channel = 'douyin', kind = 'episode', scopeType = 'owner', scopeId = '', status = 'active', at = 1795000000000, source = '' }) {
  const id = await insertMemory(db, {
    kind,
    text,
    layer: 'auto',
    scopeType,
    scopeId,
    status,
    sourceChannel: channel,
    sourceTs: at,
    extractorVersion: 'test-v1',
    confidence: 1,
    createdAt: at,
    // K7：来源白名单读的是 `memories.meta.source`
    meta: source ? { source } : {},
  })
  // insertMemory 的列清单不一定带 status / source_ts（依阶段而定）：这里显式补齐
  try { db.prepare('UPDATE memories SET status=?, source_ts=?, source_channel=?, scope_type=?, scope_id=? WHERE id=?').run(status, at, channel, scopeType, scopeId, id) } catch {}
  return Number(id)
}

const out = { ok: true, test: 'channel-events' }
const ids = (r) => r.items.map((x) => x.id)

/* ── 0. 渠道白名单常量 ───────────────────────────────────────────── */

assert.deepEqual([...CHANNEL_READ_CHANNELS], ['douyin'], '可读渠道当前只允许 douyin')
out.channels = [...CHANNEL_READ_CHANNELS]

/* ── 1. 数据集收窄：渠道 / kind+status / scope 三道 ───────────────── */

const idOk1 = await seed({ text: '看过抖音视频《洱海日落》今天太开心了', source: 'douyin_watch' })
const idOk2 = await seed({ text: '看过抖音视频《日常》好喜欢', source: 'douyin_download' })
const idComment = await seed({ text: '抖音评论：这个视频里有人夸你「你真好」', source: 'douyin_comment' })
// 没有 meta.source 的行：按来源读时**不返回**（fail-closed —— 不给来源就不猜它是观看还是评论）
const idNoSource = await seed({ text: '抖音渠道但没有 meta.source 的 episode' })
const idQq = await seed({ text: '看过 qq 频道的东西（不该出现）', channel: 'qq' })
const idGroupScope = await seed({ text: '抖音渠道但群 scope（不该出现）', scopeType: 'group', scopeId: 'qq:70000000001' })
const idOtherContact = await seed({ text: '抖音渠道但别联系人 scope（不该出现）', scopeType: 'contact', scopeId: 'qq:20000000003' })
const idDouyinRoom = await seed({ text: '抖音渠道、抖音房 scope（应出现）', scopeType: 'contact', scopeId: 'douyin:others', source: 'douyin_watch' })
const idArchived = await seed({ text: '已归档（不该出现）', status: 'archived' })
const idFact = await seed({ text: '抖音渠道但不是 episode（不该出现）', kind: 'fact' })

// 不带 sources ⇒ 不按来源过滤（含评论行），这条锁住「白名单是可选的、不是隐式收窄」
const rNoSrc = await svc.channelEvents({ channel: 'douyin', afterId: 0, limit: 50, header: OWNER })
assert.equal(rNoSrc.ok, true, `应成功：${JSON.stringify(rNoSrc)}`)
assert.equal(ids(rNoSrc).includes(idComment), true, '不给 sources 时评论行应在集合里（不隐式收窄）')
assert.equal(ids(rNoSrc).includes(idNoSource), true, '不给 sources 时无来源行也在集合里（白名单是可选的）')

const r1 = await svc.channelEvents({ channel: 'douyin', afterId: 0, limit: 50, header: OWNER })
assert.equal(r1.ok, true, `应成功：${JSON.stringify(r1)}`)
assert.deepEqual(ids(r1), [idOk1, idOk2, idComment, idNoSource, idDouyinRoom], `只返回「douyin 渠道 + episode + active + owner/抖音房 scope」，实际 ${JSON.stringify(r1.items)}`)
assert.equal(r1.maxId, idDouyinRoom, `maxId = 数据集内最大 id，实际 ${r1.maxId}`)
assert.equal(ids(r1).includes(idQq), false, 'qq 渠道不得出现')
assert.equal(ids(r1).includes(idGroupScope), false, '群 scope 行不得出现')
assert.equal(ids(r1).includes(idOtherContact), false, '别的联系人 scope 行不得出现')
assert.equal(ids(r1).includes(idArchived), false, 'archived 行不得出现')
assert.equal(ids(r1).includes(idFact), false, '非 episode 行不得出现')
out.dataset = ids(r1)

/* ── 2. 插件身份：只认自己的白名单 ───────────────────────────────── */

const rPlugin = await svc.channelEvents({ channel: 'douyin', header: PLUGIN })
assert.equal(rPlugin.ok, true, '白名单插件应可读')
assert.deepEqual(ids(rPlugin), ids(r1), '插件读到与 owner 同一份数据集（同一道 scope 守卫）')

// 写白名单成员（dsh-autonomy 也在日记读白名单里）**不该**顺带获得渠道读
for (const plugin of ['dsh-autonomy', 'dsh-channel-bridge', 'dsh-douyin', '']) {
  const r = await svc.channelEvents({ channel: 'douyin', header: { origin: 'plugin', plugin } })
  assert.equal(r.ok, false, `插件 ${plugin || '(空)'} 不该可读`)
  assert.equal(r.code, 'E_PERMISSION', `插件 ${plugin || '(空)'} 应 E_PERMISSION，实际 ${r.code}`)
  assert.deepEqual(r.items, [], '拒绝时不得返回任何条目')
  assert.equal(r.maxId, 0, '拒绝时不得泄露数据集规模')
}
out.pluginAllowlist = 'ok'

/* ── 3. 身份判不出来 ⇒ 空集 + warn（fail-closed）──────────────────── */

for (const [label, header] of [
  ['无 header', undefined],
  ['子智能体 origin', { ...OWNER, origin: 'subagent' }],
  ['子智能体 parentSession', { ...OWNER, parentSession: 's-parent' }],
  ['子智能体 delegationDepth', { ...OWNER, delegationDepth: 1 }],
  ['群房会话', { cwd: GROUP_CWD, id: 's-g' }],
  ['他人私聊会话', { cwd: PEER_CWD, id: 's-p' }],
  ['未知 cwd', { cwd: '/tmp/whatever', id: 's-u' }],
]) {
  const before = warns.length
  const r = await svc.channelEvents({ channel: 'douyin', header })
  assert.equal(r.ok, false, `${label} 不该可读`)
  assert.equal(r.code, 'E_PERMISSION', `${label} 应 E_PERMISSION，实际 ${r.code}`)
  assert.deepEqual(r.items, [], `${label} 拒绝时必须空集`)
  assert.ok(warns.length > before, `${label} 拒绝必须留 warn（不许静默）`)
}
out.failClosed = 'ok'

/* ── 4. scope 解析抛错 ⇒ E_SCOPE（不许退化成无谓词全表）───────────── */

const brokenSvc = make({
  scopeForHeader: () => { throw new Error('scope-boom') },
})
const rScope = await brokenSvc.channelEvents({ channel: 'douyin', header: OWNER })
assert.equal(rScope.ok, false, 'scope 解析失败不许继续读')
assert.equal(rScope.code, 'E_SCOPE', `应 E_SCOPE，实际 ${rScope.code}`)
assert.deepEqual(rScope.items, [], 'E_SCOPE 必须空集')

const brokenOwner = make({ isOwnerHeader: () => { throw new Error('owner-boom') } })
const rOwner = await brokenOwner.channelEvents({ channel: 'douyin', header: OWNER })
assert.equal(rOwner.code, 'E_SCOPE', `身份判定抛错也应 E_SCOPE（同样不许继续读），实际 ${rOwner.code}`)
out.scope = 'ok'

/* ── 5. 渠道白名单：缺省/未知 ⇒ E_INVALID_ARG，绝不「读全部渠道」─── */

for (const channel of ['', 'qq', 'qq-group', 'consolidate', '*']) {
  const r = await svc.channelEvents({ channel, header: OWNER })
  assert.equal(r.ok, false, `channel=${channel || '(空)'} 不该可读`)
  assert.equal(r.code, 'E_INVALID_ARG', `channel=${channel || '(空)'} 应 E_INVALID_ARG，实际 ${r.code}`)
  assert.deepEqual(r.items, [], '非法渠道必须空集')
}
assert.equal((await svc.channelEvents({ header: OWNER })).code, 'E_INVALID_ARG', '不给 channel 也必须拒')
out.channelGate = 'ok'

/* ── 6. 不接受路径 / scope 参数：传了也不改变数据面 ───────────────── */

const rPath = await svc.channelEvents({
  channel: 'douyin',
  header: OWNER,
  // 下面这些键**全部**不该被理会：本方法没有路径参数，也没有调用方可控的 scope
  path: '/sdcard/DSHA/记忆/数据/memory.db',
  dbPath: '/tmp/evil.db',
  scope: 'owner',
  scopeType: 'group',
  scopeId: 'qq:70000000001',
})
assert.deepEqual(ids(rPath), ids(r1), '路径/scope 参数必须被忽略（数据面不受调用方影响）')
out.noPathParam = 'ok'

/* ── 7. 窗口：afterId / limit / maxId ─────────────────────────────── */

const rWin = await svc.channelEvents({ channel: 'douyin', afterId: idOk1, limit: 1, header: OWNER })
assert.deepEqual(ids(rWin), [idOk2], `afterId 窗口应从第 2 条开始，实际 ${JSON.stringify(ids(rWin))}`)
assert.equal(rWin.maxId, idDouyinRoom, 'maxId 是数据集最大 id，与窗口无关')
const rAfterAll = await svc.channelEvents({ channel: 'douyin', afterId: 999999, header: OWNER })
assert.deepEqual(rAfterAll.items, [], '窗口越过末尾 ⇒ 空集')
assert.equal(rAfterAll.maxId, idDouyinRoom, '越过末尾时 maxId 仍要给（首轮建基线需要）')
const rLim0 = await svc.channelEvents({ channel: 'douyin', limit: 0, header: OWNER })
assert.equal(rLim0.items.length, 1, `limit=0 ⇒ 夹到下限 1（不是「不限」），实际 ${rLim0.items.length}`)
const rLimDefault = await svc.channelEvents({ channel: 'douyin', header: OWNER })
assert.equal(rLimDefault.items.length, 5, `不给 limit ⇒ 默认 5，数据集 5 条（含评论行与无来源行），实际 ${rLimDefault.items.length}`)
out.window = 'ok'

/* ── 7b. K7：来源白名单（观看 ≠ 评论，同渠道不同来源）────────────────── */

const rWatch = await svc.channelEvents({ channel: 'douyin', sources: ['douyin_watch', 'douyin_download'], header: OWNER })
assert.equal(rWatch.ok, true, `带 sources 应成功：${JSON.stringify(rWatch)}`)
assert.deepEqual(ids(rWatch), [idOk1, idOk2, idDouyinRoom], `观看白名单应排除评论行，实际 ${JSON.stringify(ids(rWatch))}`)
assert.equal(ids(rWatch).includes(idComment), false, '评论行（douyin_comment）不得进观看读')
assert.equal(rWatch.maxId, idDouyinRoom, 'maxId 与 items 必须用同一套谓词（F5）')
assert.equal(ids(rWatch).includes(idNoSource), false, '没有 meta.source 的行在按来源读时不返回（fail-closed，不猜）')

const rComment = await svc.channelEvents({ channel: 'douyin', sources: ['douyin_comment'], header: OWNER })
assert.deepEqual(ids(rComment), [idComment], `评论白名单只该给评论行，实际 ${JSON.stringify(ids(rComment))}`)
const rAllSrc = await svc.channelEvents({ channel: 'douyin', sources: ['douyin_watch', 'douyin_download', 'douyin_comment'], header: OWNER })
assert.deepEqual(ids(rAllSrc), [idOk1, idOk2, idComment, idDouyinRoom], `全来源白名单应给 4 条（仍排除无来源行），实际 ${JSON.stringify(ids(rAllSrc))}`)

for (const sources of [['qq'], ['douyin_watch', 'qq'], [''], 'douyin_watch', []]) {
  const r = await svc.channelEvents({ channel: 'douyin', sources, header: OWNER })
  assert.equal(r.ok, false, `sources=${JSON.stringify(sources)} 不该被接受`)
  assert.equal(r.code, 'E_INVALID_ARG', `sources=${JSON.stringify(sources)} 应 E_INVALID_ARG，实际 ${r.code}`)
  assert.deepEqual(r.items, [], '非法 sources 必须空集')
}
out.sources = 'ok'

/* ── 7c. F1：afterId 非法不许静默归 0（否则＝从第一条重放）；类型严格 ────────── */

for (const bad of ['abc', -5, '-1', NaN, Infinity]) {
  const r = await svc.channelEvents({ channel: 'douyin', afterId: bad, header: OWNER })
  assert.equal(r.ok, false, `afterId=${String(bad)} 不该被接受`)
  assert.equal(r.code, 'E_INVALID_ARG', `afterId=${String(bad)} 应 E_INVALID_ARG，实际 ${r.code}`)
  assert.deepEqual(r.items, [], `afterId=${String(bad)} 非法时不得返回任何行（静默归 0 会把存量重放）`)
}
assert.equal((await svc.channelEvents({ channel: 'douyin', afterId: undefined, header: OWNER })).ok, true, '缺省 afterId 仍是有效调用（=0）')
assert.equal((await svc.channelEvents({ channel: 'douyin', afterId: null, header: OWNER })).ok, true, 'afterId=null 仍等价于缺省（=0）')
assert.equal((await svc.channelEvents({ channel: 'douyin', afterId: 0, header: OWNER })).ok, true, 'afterId=0（数字）合法')
// 口径变更（本包裁定）：数字字符串**不再**被聪明转换 —— 水位线是类型化状态，写成字符串说明上游已坏，
// 这里猜成 0/83 就等于替上游掩饰；一律 E_INVALID_ARG。故旧断言「"0" 照旧接受」改为「必须拒」。
const strZero = await svc.channelEvents({ channel: 'douyin', afterId: '0', header: OWNER })
assert.equal(strZero.ok, false, '数字字符串 afterId 不再接受（"0" 也不做转换）')
assert.equal(strZero.code, 'E_INVALID_ARG', `数字字符串应 E_INVALID_ARG，实际 ${strZero.code}`)
const str83 = await svc.channelEvents({ channel: 'douyin', afterId: '83', header: OWNER })
assert.equal(str83.ok, false, '数字字符串 afterId "83" 必须拒（不许当成 83）')
assert.equal(str83.code, 'E_INVALID_ARG', `"83" 应 E_INVALID_ARG，实际 ${str83.code}`)
out.afterId = 'ok'

/* ── 8. 空数据集：maxId=0（首轮基线的口径） ────────────────────────── */

const emptyDir = `${TMP_DIR}-empty`
rmSync(emptyDir, { recursive: true, force: true })
mkdirSync(emptyDir, { recursive: true })
const { db: emptyDb } = openDb(emptyDir)
const emptySvc = createMemoryService({
  db: emptyDb,
  cfg: {},
  log,
  dataDir: emptyDir,
  isOwnerHeader: (h) => String(h?.cwd ?? '') === OWNER_CWD,
  scopeForHeader: (h) => scopeForSession({ cwd: String(h?.cwd ?? ''), sessionId: '', isOwner: String(h?.cwd ?? '') === OWNER_CWD }),
  hasColumn: () => true,
  insertMemory,
  recallFn: async () => [],
  getVectors: () => new Map(),
  getMonitor: () => null,
  getPersona: () => null,
  lastUserMessageAt: () => null,
  now: () => Date.now(),
})
const rEmpty = await emptySvc.channelEvents({ channel: 'douyin', header: OWNER })
assert.equal(rEmpty.ok, true, '空库仍应 ok:true（不是错误）')
assert.deepEqual(rEmpty.items, [], '空库 ⇒ 空集')
assert.equal(rEmpty.maxId, 0, '空库 ⇒ maxId=0')
emptyDb.close()
out.empty = 'ok'

/* ── 9. 异常不抛到调用方 ──────────────────────────────────────────── */

const badSvc = createMemoryService({
  db: { prepare: () => { throw new Error('db-broken') } },
  cfg: {},
  log,
  dataDir: TMP_DIR,
  isOwnerHeader: () => true,
  scopeForHeader: () => ({ level: 'owner' }),
  hasColumn: () => true,
  insertMemory,
  recallFn: async () => [],
  getVectors: () => new Map(),
  getMonitor: () => null,
  getPersona: () => null,
  lastUserMessageAt: () => null,
  now: () => Date.now(),
})
const rBad = await badSvc.channelEvents({ channel: 'douyin', header: OWNER })
assert.equal(rBad.ok, false, '查询异常不许抛出，要回 ok:false')
assert.equal(rBad.code, 'E_QUERY', `应 E_QUERY，实际 ${rBad.code}`)
assert.deepEqual(rBad.items, [], '异常必须空集')
out.errorPath = 'ok'

/* ── 10. api 面：方法已注册（人格层经 ctx.get('dyMemory') 拿到的就是它）── */

assert.equal(typeof svc.channelEvents, 'function', 'channelEvents 必须在服务 api 上')
assert.equal(typeof svc.listDiary, 'function', '既有方法不受影响')
out.api = 'ok'

db.close()
console.log('channel-events:', JSON.stringify(out))
