/**
 * 跨房发送镜像（契约 §16，D-X1=Y，主人 2026-11-29 20:45）—— 记忆侧验收。
 *
 * 覆盖（逐条对应任务卡「必做 5」）：
 * 1. 跨房发送 ⇒ 目标房间出现 **1 条**镜像行（`role=self` + `【异地发出·来自X】` + `extra.crossRoom`）；
 * 2. 同 `messageId` 再发一次 ⇒ **不重复**（行数不变，返回 duplicate）；
 * 3. **不跨房**（来源=目标）⇒ 不产生镜像（`skipped`，目标房间 0 行）；
 * 4. 镜像行**不含主人原话**（只含她发出去的那句）；
 * 5. `self` 档摘要：非 owner 会话能看到她自己的行（含镜像行），**看不到主人行**；
 * 6. 权限：白名单插件放行 / 非白名单拒 / 无 header 拒 / 子智能体拒 / owner 会话放行；
 * 7. fail-closed：来源或目标房间认不出 ⇒ 一行都不写；
 * 8. 房间名与检索侧 `roomSourceLabel()` 同口径（去括号后逐字相同）；
 * 9. **不回填**：本次只写这一条，目标房间的历史行数不变。
 *
 * 隔离：只用临时 `DY_MEMORY_DIR`，不碰生产库（`lib/store/db.js` 的腰带仍生效）。
 */
import assert from 'node:assert'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const DIR = '/tmp/dy-xroom-mirror-' + process.pid
process.env.DY_MEMORY_DIR = DIR
rmSync(DIR, { recursive: true, force: true })

const { openDb } = await import('../lib/store/db.js')
const { insertMemory } = await import('../lib/store/memories.js')
const { RawArchive } = await import('../lib/ingest/archive.js')
const { createMemoryService } = await import('../lib/service.js')
const { roomSourceLabel } = await import('../lib/archive/tools.js')
const { buildSharedDigest } = await import('../lib/inject/digest.js')
const { digestShareMode } = await import('../lib/config.js')
const { dayOf, clockOf } = await import('../lib/adapter/timefmt.js')
const { db } = openDb(DIR)
const logLines = { info: [], warn: [] }
const log = { info: (m) => logLines.info.push(String(m)), warn: (m) => logLines.warn.push(String(m)) }

// 夹具全部用**合成**号（真实 QQ / 群号一律不写进仓库，见 tests/desensitize.test.mjs）
const HOME = '/sdcard/DSHA/生活/数据/home'              // 家（owner 级房间）
const PRIV = '/sdcard/DSHA/渠道/qq-私聊/800000002'       // 第三方私聊房（合成号）
const GROUP = '/sdcard/DSHA/渠道/qq-群/800000003'        // 群房（合成群号）

// `self` 行需要 speaker_id：生产库由 stage3 迁移加过这一列（`scripts/migrate-stage3.mjs`），
// 而 `raw_meta` 表本身是 `RawArchive` 构造时建的 ⇒ 先建表、再补列、再重建（列探测在构造函数里做）。
{
  const boot = new RawArchive({ db, dir: join(DIR, 'raw'), cwdPrefixes: ['/sdcard/DSHA/渠道', HOME], log })
  void boot
}
try { db.exec("ALTER TABLE raw_meta ADD COLUMN speaker_id TEXT DEFAULT ''") } catch {}

const raw = new RawArchive({
  db,
  dir: join(DIR, 'raw'),
  cwdPrefixes: ['/sdcard/DSHA/渠道', HOME],
  log,
  getSelfId: () => 'self:11112222-3333-4444-5555-666677778888',
})

const svc = createMemoryService({
  db,
  cfg: {},                                  // 不给 servicePluginWriteAllowlist ⇒ 走 DEFAULTS 的白名单
  log,
  dataDir: DIR,
  rawArchive: raw,
  isOwnerHeader: (h) => String(h?.cwd ?? '') === HOME,
  hasColumn: () => false,
  insertMemory,
  recallFn: async () => [],
  getVectors: () => new Map(),
  getMonitor: () => null,
  getPersona: () => null,
  lastUserMessageAt: () => null,
  now: () => Date.now(),
})

const plugin = { origin: 'plugin', plugin: 'dsh-channel-bridge', id: 'bridge-1' }
const rowsIn = (cwd) => Number(db.prepare('SELECT count(*) c FROM raw_meta WHERE cwd=?').get(cwd)?.c ?? 0)
const allRowsIn = (cwd) => db.prepare('SELECT * FROM raw_meta WHERE cwd=? ORDER BY id').all(cwd)

// ── 0. 房间名与检索侧同口径（两套写法不许漂） ─────────────────────
for (const [cwd, want] of [[HOME, '家'], [PRIV, `私聊·${PRIV.split('/').pop()}`], [GROUP, `群·${GROUP.split('/').pop()}`]]) {
  const label = roomSourceLabel({ cwd })
  assert.equal(label, `[${want}]`, `${cwd} 的来源前缀应与房间名同口径（实际 ${label}）`)
}

// ── 1. 跨房发送 ⇒ 目标房间 1 条镜像行 ────────────────────────────
const beforeEmpty = rowsIn(PRIV)
assert.equal(beforeEmpty, 0, '目标房间初始应为 0 行')
const at = Date.now()
const r1 = await svc.mirrorCrossRoomSend(
  { messageId: 'mid-xroom-1', fromCwd: HOME, toCwd: PRIV, text: '嗯，那就冷漠吧', at },
  { header: plugin },
)
assert.equal(r1.ok, true)
assert.equal(r1.written, true, `第一次应写入（实际 ${JSON.stringify(r1)}）`)
assert.equal(rowsIn(PRIV), 1, '目标房间应恰好新增 1 行')

const row = allRowsIn(PRIV)[0]
assert.equal(row.role, 'self', '镜像行 role 必须是 self')
assert.equal(row.speaker, 'self')
assert.equal(row.speaker_id, 'self:11112222-3333-4444-5555-666677778888', 'speaker_id 取人格层 selfId')
assert.equal(row.cwd, PRIV, '镜像行必须落在目标房间 cwd')
// 行格式与 onEvent 写出的档案行一致：`HH:MM:SS [seq] 汐：<正文>`
assert.match(row.raw_text, /^\d{2}:\d{2}:\d{2} \[0\] 汐：【异地发出·来自家】嗯，那就冷漠吧$/)
const extra = JSON.parse(row.extra)
assert.equal(extra.crossRoom, true, 'extra.crossRoom 必须是 true（审计/回滚的唯一判据）')
assert.equal(extra.messageId, 'mid-xroom-1')
assert.equal(extra.fromCwd, HOME, 'extra.fromCwd 记来源房间')
assert.equal(row.tombstone, 0)
// 原话文件也真的写了（不是只写索引）
assert.ok(existsSync(join(DIR, 'raw', row.file)), `原话文件应存在：${row.file}`)
const fileLine = readFileSync(join(DIR, 'raw', row.file), 'utf8').trim()
assert.ok(fileLine.includes('【异地发出·来自家】嗯，那就冷漠吧'), `文件行应含镜像正文（实际 ${fileLine}）`)
// 检索侧能搜到（raw_fts 一起写）
const hit = db.prepare("SELECT count(*) c FROM raw_fts WHERE raw_fts MATCH ?").get('冷漠').c
assert.ok(Number(hit) >= 1, '镜像行必须进 raw_fts（检索得到）')

// ── 2. 幂等：同 messageId 再发 ⇒ 不重复 ──────────────────────────
const r2 = await svc.mirrorCrossRoomSend(
  { messageId: 'mid-xroom-1', fromCwd: HOME, toCwd: PRIV, text: '嗯，那就冷漠吧', at: at + 5 },
  { header: plugin },
)
assert.equal(r2.ok, true)
assert.equal(r2.duplicate, true, `第二次应判重复（实际 ${JSON.stringify(r2)}）`)
assert.equal(r2.written, false)
assert.equal(rowsIn(PRIV), 1, '同 messageId 再发不许新增行')

// ── 3. 不跨房（来源=目标）⇒ 0 行 ────────────────────────────────
const r3 = await svc.mirrorCrossRoomSend(
  { messageId: 'mid-xroom-2', fromCwd: PRIV, toCwd: PRIV, text: '在目标房间里回一句', at: at + 10 },
  { header: plugin },
)
assert.equal(r3.ok, true)
assert.equal(r3.skipped, true, `同房间应 skipped（实际 ${JSON.stringify(r3)}）`)
assert.equal(r3.written, false)
assert.equal(r3.reason, 'same-room')
assert.equal(rowsIn(PRIV), 1, '同房间不许产生镜像行（避免与她自己的记录重复）')

// 带尾斜杠的同一房间也算同房间（归一化后再比）
const r3b = await svc.mirrorCrossRoomSend(
  { messageId: 'mid-xroom-2b', fromCwd: `${PRIV}/`, toCwd: PRIV, text: '尾斜杠', at: at + 11 },
  { header: plugin },
)
assert.equal(r3b.skipped, true, '尾斜杠不应让同房间判定失效')
assert.equal(rowsIn(PRIV), 1)

// ── 4. 镜像行不含主人原话 ───────────────────────────────────────
const OWNER_SECRET = '主人原话暗号ZQXV'
raw.onEvent(
  { header: { id: 'sess-home-x', cwd: HOME } },
  {
    type: 'user/message',
    seq: 1,
    time: at - 1000,
    data: { message: { source: { kind: 'user' } }, content: [{ type: 'text', text: OWNER_SECRET }] },
  },
)
assert.equal(rowsIn(HOME), 1, '家应有一条主人行（对照用）')
const r4 = await svc.mirrorCrossRoomSend(
  { messageId: 'mid-xroom-3', fromCwd: HOME, toCwd: PRIV, text: '我只说我这句', at: at + 20 },
  { header: plugin },
)
assert.equal(r4.written, true)
const privRows = allRowsIn(PRIV).map((r) => String(r.raw_text))
assert.equal(privRows.length, 2)
assert.ok(!privRows.some((t) => t.includes(OWNER_SECRET)), '镜像行里绝不许出现主人原话')
assert.ok(privRows.some((t) => t.includes('我只说我这句')), '镜像行只装她发出去的那句')

// ── 5. self 档摘要：非 owner 会话能看到她的行，看不到主人行 ─────────
assert.equal(digestShareMode({ digest: { shareToGroup: 'self' } }), 'self', "shareConfig 必须认 'self' 档")
const sd = buildSharedDigest(db, { now: at + 1000, hours: 12, mode: 'self', selfId: 'self:11112222-3333-4444-5555-666677778888' })
assert.ok(sd.text.length > 0, 'self 档摘要不应为空')
assert.equal(sd.ownerLines, 0, 'self 档不许有主人行')
assert.ok(sd.selfLines >= 2, `self 档应含她自己的行（实际 ${sd.selfLines}）`)
assert.ok(sd.text.includes('【异地发出·来自家】我只说我这句'), `摘要应带出跨房镜像那句（实际 ${sd.text}）`)
assert.ok(!sd.text.includes(OWNER_SECRET), 'self 档摘要里绝不许出现主人原话')

// ── 6. 权限 ───────────────────────────────────────────────────
const expectPerm = async (label, header, input) => {
  await assert.rejects(
    () => svc.mirrorCrossRoomSend(input, header ? { header } : {}),
    (e) => e?.code === 'E_PERMISSION',
    `${label} 应被拒（E_PERMISSION）`,
  )
}
const permInput = { messageId: 'mid-perm', fromCwd: HOME, toCwd: PRIV, text: '不该写' }
await expectPerm('无 header', null, permInput)
await expectPerm('非白名单插件', { origin: 'plugin', plugin: 'dsh-douyin' }, permInput)
await expectPerm('子智能体', { origin: 'plugin', plugin: 'dsh-channel-bridge', parentSession: 'p' }, permInput)
// owner 会话 header 放行
const rOwner = await svc.mirrorCrossRoomSend({ ...permInput, messageId: 'mid-perm-owner', at: at + 30 }, { header: { cwd: HOME, id: 's-owner' } })
assert.equal(rOwner.written, true, '主人会话应放行')

// ── 7. fail-closed：房间认不出 ⇒ 不写 ──────────────────────────
const rowsBeforeBad = Number(db.prepare('SELECT count(*) c FROM raw_meta').get().c)
const bad = [
  ['来源不是房间', { messageId: 'mid-bad-1', fromCwd: '/tmp/not-a-room', toCwd: PRIV, text: 'x' }],
  ['来源为空', { messageId: 'mid-bad-2', fromCwd: '', toCwd: PRIV, text: 'x' }],
  ['目标不是房间', { messageId: 'mid-bad-3', fromCwd: HOME, toCwd: '/tmp/not-a-room', text: 'x' }],
  ['目标为空', { messageId: 'mid-bad-4', fromCwd: HOME, toCwd: '', text: 'x' }],
]
for (const [label, input] of bad) {
  const r = await svc.mirrorCrossRoomSend(input, { header: plugin })
  assert.equal(r.ok, false, `${label} 应 fail-closed（实际 ${JSON.stringify(r)}）`)
  assert.equal(r.written, false)
  assert.equal(r.code, 'E_XROOM_ROOM', `${label} 应回 E_XROOM_ROOM`)
}
// `toOwner` 但「家」解析不出来（两个候选都像家 ⇒ 不猜）⇒ fail-closed
const svcAmbig = createMemoryService({
  db,
  cfg: { trustedDirs: ['/tmp/xroom-home-a/home', '/tmp/xroom-home-b/home'] },
  log,
  dataDir: DIR,
  rawArchive: raw,
  isOwnerHeader: (h) => String(h?.cwd ?? '') === HOME,
  hasColumn: () => false,
  insertMemory,
  recallFn: async () => [],
  getVectors: () => new Map(),
  getMonitor: () => null,
  getPersona: () => null,
  lastUserMessageAt: () => null,
  now: () => Date.now(),
})
const rAmbig = await svcAmbig.mirrorCrossRoomSend({ messageId: 'mid-bad-5', fromCwd: PRIV, toCwd: '', toOwner: true, text: 'x' }, { header: plugin })
assert.equal(rAmbig.ok, false, `toOwner 缺 toCwd 时应 fail-closed（实际 ${JSON.stringify(rAmbig)}）`)
assert.equal(rAmbig.code, 'E_XROOM_ROOM')

// 缺幂等键 / 空正文 ⇒ 直接拒（不许写"不知从哪来"的行）
await assert.rejects(() => svc.mirrorCrossRoomSend({ fromCwd: HOME, toCwd: PRIV, text: 'x' }, { header: plugin }), (e) => e?.code === 'E_INVALID_ARG')
await assert.rejects(() => svc.mirrorCrossRoomSend({ messageId: 'm', fromCwd: HOME, toCwd: PRIV, text: '  ' }, { header: plugin }), (e) => e?.code === 'E_INVALID_ARG')
assert.equal(Number(db.prepare('SELECT count(*) c FROM raw_meta').get().c), rowsBeforeBad, 'fail-closed 与非法入参都不许写行')

// ── 8. 群房 → 私聊房（全方向，D-X2/X3） ────────────────────────
const rGroup = await svc.mirrorCrossRoomSend(
  { messageId: 'mid-xroom-4', fromCwd: GROUP, toCwd: PRIV, text: '群里也能给别处发', at: at + 40 },
  { header: plugin },
)
assert.equal(rGroup.written, true, '群 → 私聊也是跨房')
const lastPriv = allRowsIn(PRIV).map((r) => String(r.raw_text)).pop()
assert.ok(lastPriv.includes(`【异地发出·来自群·${GROUP.split('/').pop()}】`), `群来源的房间名要对（实际 ${lastPriv}）`)

// toOwner ①（lead 三审 C1）：`toOwner:true` 但**没传 toCwd** ⇒ 不写 + warn（记忆层不再自己猜主人房）
const warnsBefore1 = logLines.warn.length
const rOwnerNoCwd = await svc.mirrorCrossRoomSend(
  { messageId: 'mid-xroom-5a', toOwner: true, fromCwd: GROUP, text: '没传目标房就不许写', at: at + 45 },
  { header: plugin },
)
assert.equal(rOwnerNoCwd.ok, false, `toOwner 缺 toCwd 必须 fail-closed（实际 ${JSON.stringify(rOwnerNoCwd)}）`)
assert.equal(rOwnerNoCwd.code, 'E_XROOM_ROOM')
assert.equal(rOwnerNoCwd.reason, 'owner-room-missing')
assert.equal(rowsIn(HOME), 1, '缺 toCwd 时家不许新增任何行（只有先前那条主人行）')

// toOwner ②（C3）：`toOwner:true` 但 toCwd **不是 owner 级房间** ⇒ 不写 + warn（含 messageId 与候选列表）
const privRowsBeforeOwner = rowsIn(PRIV)
const rOwnerWrongRoom = await svc.mirrorCrossRoomSend(
  { messageId: 'mid-xroom-5b', toOwner: true, toCwd: PRIV, fromCwd: GROUP, text: '不是主人房就不许写', at: at + 46 },
  { header: plugin },
)
assert.equal(rOwnerWrongRoom.ok, false, `toCwd 不是 owner 房必须 fail-closed（实际 ${JSON.stringify(rOwnerWrongRoom)}）`)
assert.equal(rOwnerWrongRoom.code, 'E_XROOM_ROOM')
assert.equal(rOwnerWrongRoom.reason, 'owner-room-invalid')
assert.equal(rowsIn(PRIV), privRowsBeforeOwner, '非 owner 房不许因为 toOwner 被写')
// C3：解析/校验失败必须留痕（warn 带 messageId + 候选列表），不许静默
const newWarns = logLines.warn.slice(warnsBefore1)
const warn5a = newWarns.find((w) => w.includes('mid-xroom-5a'))
const warn5b = newWarns.find((w) => w.includes('mid-xroom-5b'))
assert.ok(warn5a, `缺 toCwd 时必须有 warn 且带 messageId（实际 ${JSON.stringify(newWarns)}）`)
assert.ok(warn5b, `非 owner 房必须有 warn 且带 messageId（实际 ${JSON.stringify(newWarns)}）`)
assert.ok(warn5a.includes('owner-room-missing') && warn5b.includes('owner-room-invalid'), 'warn 要带原因码')
assert.ok(warn5b.includes('候选=') && warn5b.includes(HOME), `warn 要带候选列表（实际 ${warn5b}）`)

// toOwner ③：桥把目标房传进来（家）⇒ 校验通过并写入
const rOwnerAmbigOld = null
void rOwnerAmbigOld

// toOwner ③：配置了 `trustedDirs: [家]` ⇒ 解析出「家」并写入（unified 下主人私聊 = 家）
const svcHome = createMemoryService({
  db,
  cfg: { trustedDirs: [HOME] },
  log,
  dataDir: DIR,
  rawArchive: raw,
  isOwnerHeader: (h) => String(h?.cwd ?? '') === HOME,
  hasColumn: () => false,
  insertMemory,
  recallFn: async () => [],
  getVectors: () => new Map(),
  getMonitor: () => null,
  getPersona: () => null,
  lastUserMessageAt: () => null,
  now: () => Date.now(),
})
const rToOwner = await svcHome.mirrorCrossRoomSend(
  { messageId: 'mid-xroom-5', toOwner: true, toCwd: HOME, fromCwd: GROUP, text: '给主人的话', at: at + 50 },
  { header: plugin },
)
assert.equal(rToOwner.written, true, `toOwner + toCwd=家 应校验通过并写入（实际 ${JSON.stringify(rToOwner)}）`)
const homeRows = allRowsIn(HOME)
assert.ok(homeRows.some((r) => String(r.raw_text).includes(`【异地发出·来自群·${GROUP.split('/').pop()}】给主人的话`)), '家应收到镜像行')
assert.equal(homeRows.filter((r) => JSON.parse(r.extra || '{}').crossRoom === true).length, 1, '家只该有 1 条跨房镜像行（0 候选 / 多候选那两次都不许写）')

// ── 9. 字面闸：每房最多 5 条跨房记录（D-X6，与 250 字预算是两道闸） ─────
// 造 8 条跨房镜像行（都来自「家」→ 同一个目标房间，正文很短 ⇒ 字数预算一定不是瓶颈）
const CAP_ROOM = '/sdcard/DSHA/渠道/qq-私聊/800000009'
const capBase = at + 10 * 60 * 1000
for (let i = 1; i <= 8; i += 1) {
  const r = await svc.mirrorCrossRoomSend(
    { messageId: `mid-cap-${i}`, fromCwd: HOME, toCwd: CAP_ROOM, text: `cap-${i}`, at: capBase + i * 1000 },
    { header: plugin },
  )
  assert.equal(r.written, true, `第 ${i} 条镜像应写入（实际 ${JSON.stringify(r)}）`)
}
assert.equal(rowsIn(CAP_ROOM), 8, '应真的写进 8 条镜像行')
const sdCap = buildSharedDigest(db, {
  now: capBase + 3600 * 1000,
  hours: 12,
  maxChars: 2000,             // 预算放宽：让"5 条闸"成为唯一约束
  mode: 'self',
  selfId: 'self:11112222-3333-4444-5555-666677778888',
})
const capLines = sdCap.text.split('\n').filter((l) => l.includes(`[私聊·800000009]`))
assert.equal(capLines.length, 5, `每房最多 5 条跨房记录（实际 ${capLines.length} 行：\n${sdCap.text}）`)
assert.ok(capLines.every((l) => l.includes('【异地发出·来自家】')), '这 5 行都应是跨房镜像行')
// 取的是"最新的 5 条"（ORDER BY at DESC）：cap-8..cap-4，最早的 cap-1..3 被字面闸挡住
assert.ok(capLines.some((l) => l.includes('cap-8')) && capLines.some((l) => l.includes('cap-4')), '应保留最新 5 条')
assert.ok(!capLines.some((l) => l.includes('cap-3')), '第 6 条起（更早的 cap-3）不许进摘要')

// ── 9b. 字面闸按房计数（lead 三审 C2）：2 个房各 8 条 ⇒ 每房各出 5 条 ─────
// 全局单计数器会让「房 A 被房 B 挤掉」（实测 B 有 5 条时 A 只剩 2 条），与「每房最多 5 条」不符。
const CAP_ROOM_B = '/sdcard/DSHA/渠道/qq-私聊/800000012'
for (let i = 1; i <= 8; i += 1) {
  const r = await svc.mirrorCrossRoomSend(
    { messageId: `mid-capb-${i}`, fromCwd: GROUP, toCwd: CAP_ROOM_B, text: `capb-${i}`, at: capBase + 200 + i * 1000 },
    { header: plugin },
  )
  assert.equal(r.written, true, `B 房第 ${i} 条镜像应写入（实际 ${JSON.stringify(r)}）`)
}
assert.equal(rowsIn(CAP_ROOM), 8)
assert.equal(rowsIn(CAP_ROOM_B), 8)
const sdTwo = buildSharedDigest(db, {
  now: capBase + 3600 * 1000,
  hours: 12,
  maxChars: 4000,             // 预算放宽：两房 10 行也不会撞字数闸
  mode: 'self',
  selfId: 'self:11112222-3333-4444-5555-666677778888',
})
const linesA = sdTwo.text.split('\n').filter((l) => l.includes('[私聊·800000009]') && l.includes('【异地发出·来自家】'))
const linesB = sdTwo.text.split('\n').filter((l) => l.includes('[私聊·800000012]') && l.includes('capb-'))
assert.equal(linesA.length, 5, `A 房应各出 5 条（实际 ${linesA.length}）—— 全局计数器会让它被 B 房挤掉`)
assert.equal(linesB.length, 5, `B 房应各出 5 条（实际 ${linesB.length}）`)

// 字面闸只数跨房行：另造 3 条普通 self 行（更新的时间）⇒ 它们照样进，且不被 5 条闸吞掉
const PLAIN_ROOM = '/sdcard/DSHA/渠道/qq-私聊/800000010'
const PLAIN_CWD = PLAIN_ROOM
const day = dayOf(capBase)
for (let i = 1; i <= 3; i += 1) {
  const t = capBase + 100000 + i * 1000
  const rawText = `${clockOf(t)} [0] 汐：plain-${i}`
  db.prepare(`INSERT INTO raw_meta(day,file,line_no,seq,role,speaker,speaker_id,channel,tombstone,chars,raw_text,at,extra,cwd,person_id)
    VALUES(?,?,?,?,?,?,?,?,0,?,?,?,?,?,?)`)
    .run(day, `${day}/s-plain.md`, i, 0, 'self', 'self', 'self:x', 'qq', rawText.length, rawText, t, '{}', PLAIN_CWD, '')
}
const sdCap2 = buildSharedDigest(db, {
  now: capBase + 3600 * 1000,
  hours: 12,
  maxChars: 2000,
  mode: 'self',
  selfId: 'self:11112222-3333-4444-5555-666677778888',
})
const plainLines = sdCap2.text.split('\n').filter((l) => l.includes('[私聊·800000010]'))
assert.equal(plainLines.length, 3, `普通 self 行不该被 5 条闸影响（实际 ${plainLines.length}）`)
const capLines2 = sdCap2.text.split('\n').filter((l) => l.includes('[私聊·800000009]'))
assert.equal(capLines2.length, 5, '加了普通行之后跨房仍是 5 条')

// ── 10. 回归锁：字面闸是 `continue` 不是 `break`（lead 2026-11-29 裁定） ──────
// 造 8 条跨房镜像行（较新）+ 2 条**更早**的普通行（self 1 条 + owner 1 条），走 `full` 档：
// 用 `continue` ⇒ 超额的 3 条跨房行被跳过，但那 2 条普通行**必须仍在**；
// 若有人把这行改回 `break`，这 2 条会被一起吞掉 ⇒ 本组立刻红（这就是防回归的那条）。
const GUARD_ROOM = '/sdcard/DSHA/渠道/qq-私聊/800000011'
const guardBase = capBase + 20 * 60 * 1000
for (let i = 1; i <= 8; i += 1) {
  const r = await svc.mirrorCrossRoomSend(
    { messageId: `mid-guard-${i}`, fromCwd: HOME, toCwd: GUARD_ROOM, text: `guard-${i}`, at: guardBase + 10000 + i * 1000 },
    { header: plugin },
  )
  assert.equal(r.written, true, `第 ${i} 条跨房镜像应写入（实际 ${JSON.stringify(r)}）`)
}
// 两条「更早」的普通行（时间比 8 条跨房行都旧 ⇒ 迭代时排在它们之后）
const guardDay = dayOf(guardBase)
const putRow = (i, role, speaker, text, person = '') => {
  const t = guardBase + i * 1000
  const rawText = `${clockOf(t)} [0] ${role === 'user' ? '主人' : '汐'}：${text}`
  db.prepare(`INSERT INTO raw_meta(day,file,line_no,seq,role,speaker,speaker_id,channel,tombstone,chars,raw_text,at,extra,cwd,person_id)
    VALUES(?,?,?,?,?,?,?,?,0,?,?,?,?,?,?)`)
    .run(guardDay, `${guardDay}/s-guard.md`, i, 0, role, speaker, '', 'qq', rawText.length, rawText, t, '{}', GUARD_ROOM, person)
}
putRow(1, 'self', 'self', '更早的一句她自己的话')
putRow(2, 'user', 'user', '更早的一句主人原话', 'person:owner')
assert.equal(rowsIn(GUARD_ROOM), 10, '该房间应有 8 条跨房 + 2 条普通行')

const sdGuard = buildSharedDigest(db, {
  now: guardBase + 3600 * 1000,
  hours: 12,
  maxChars: 2000,
  mode: 'full',              // ← full 档：这条断言专防"改回 full 才炸"
  selfId: 'self:11112222-3333-4444-5555-666677778888',
})
const guardCross = sdGuard.text.split('\n').filter((l) => l.includes('[私聊·800000011]') && l.includes('【异地发出·来自家】'))
assert.equal(guardCross.length, 5, `full 档下跨房镜像仍只出 5 条（实际 ${guardCross.length}）`)
const guardPlainSelf = sdGuard.text.split('\n').filter((l) => l.includes('[私聊·800000011]') && l.includes('更早的一句她自己的话'))
const guardPlainOwner = sdGuard.text.split('\n').filter((l) => l.includes('[私聊·800000011]') && l.includes('更早的一句主人原话'))
assert.equal(guardPlainSelf.length, 1, `字面闸用 continue ⇒ 更早的普通 self 行必须仍在（actual=${guardPlainSelf.length}）\n全文：\n${sdGuard.text}`)
assert.equal(guardPlainOwner.length, 1, `字面闸用 continue ⇒ 更早的主人行必须仍在（actual=${guardPlainOwner.length}）\n全文：\n${sdGuard.text}`)
// 且这 2 条确实排在 8 条跨房行之后（更早）：确认闸真的触发过
assert.equal(sdGuard.text.split('\n').filter((l) => l.includes('guard-')).length, 5, 'guard-1..3 应被闸挡掉')
assert.ok(!sdGuard.text.includes('guard-3'), '第 6 条起的跨房行（guard-3 更早）不许进摘要')

console.log('xroom-mirror: 全部断言通过', JSON.stringify({ privRows: rowsIn(PRIV), homeRows: homeRows.length, warnings: logLines.warn.length }))
rmSync(DIR, { recursive: true, force: true })
