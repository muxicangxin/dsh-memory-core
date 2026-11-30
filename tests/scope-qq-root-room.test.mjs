/**
 * D21：qq 根房 `/sdcard/DSHA/渠道/qq` 是**普通 qq 房**，不是主人房。
 *
 * 背景：生产 profile 曾把它放进 `trustedDirs`，于是它靠 `classifyOwner` 的 trusted-dir 分支走进 owner
 * —— 读取侧不遮盖、出站闸门整条跳过；而闸门侧 `levelOfRow()` 一直判 external ⇒ 三处口径不一致。
 * 收窄办法不是「让它掉到 unknown」（unknown 会整条拦 + 写入降级 public，等于把这间房弄废），
 * 而是给它一个**明确房间身份**：`external / channel:'qq' / contactId:'qq:root'`。
 *
 * 本文件钉两件事（函数层 + 工具层各一组，配置用**改后 profile 形态**：`trustedDirs` 只有 home）：
 *   A. 函数层：`classifyOwner('/渠道/qq', {trustedDirs:[home]})` = false；`scopeForSession` = external
 *      （不是 owner、也不是 unknown），contactId/scopeId 恒为 `qq:root`；兄弟目录（`qq-群/…`、`qq-私聊/…`）
 *      不被这条吞掉。
 *   B. 工具层：该会话 `dy_archive_read` **有内容**（严格全局下能读全库），但**敏感值被遮盖**
 *      （证明它不是 owner 通道）；出站闸门 `checkOutbound` 对它**不跳过**（owner 会话才豁免），
 *      且闸门语料把根房行归到 `external`。
 */
import assert from 'node:assert'
import { rmSync } from 'node:fs'
import { join } from 'node:path'

const DIR = '/tmp/dy-qq-root-room-' + process.pid
process.env.DY_MEMORY_DIR = DIR
rmSync(DIR, { recursive: true, force: true })

const { openDb } = await import('../lib/store/db.js')
const { RawArchive } = await import('../lib/ingest/archive.js')
const { bigrams } = await import('../lib/store/fts.js')
const { dayOf } = await import('../lib/adapter/timefmt.js')
const { classifyOwner } = await import('../lib/owner.js')
const { scopeForSession, retrievalGate, QQ_ROOT_ROOM, QQ_ROOT_ROOM_ID } = await import('../lib/scope.js')

const { db } = openDb(DIR)
new RawArchive({
  db,
  dir: join(DIR, 'raw'),
  cwdPrefixes: ['/sdcard/DSHA/渠道', '/root/qq-agent/QQ会话', '/sdcard/DSHA/生活/数据/home'],
  log: { info() {}, warn() {} },
})

const HOME = '/sdcard/DSHA/生活/数据/home'
const GROUP_A = '/sdcard/DSHA/渠道/qq-群/10000000101'
const PRIVATE_OTHER = '/sdcard/DSHA/渠道/qq-私聊/9100000001'
const day = dayOf(Date.now())

// 敏感值（身份证 18 位 / 口令）：读取侧对**非 owner** 会话要整段遮成「〔已屏蔽·类别〕」
const ID_CARD = '110101199001011234'
const SENSITIVE = `主人身份证 ${ID_CARD} 别外传`

const COLS = new Set(db.prepare('PRAGMA table_info(raw_meta)').all().map((c) => String(c.name)))
const base = Date.now() - 60000
let line = 0
const put = (cwd, text, { person = '', at = null, file = 'd/room.md' } = {}) => {
  line += 1
  const rec = { day, file, line_no: line, seq: line, role: 'user', speaker: 'user', channel: 'qq', tombstone: 0, chars: text.length, raw_text: text, at: at ?? (base + line * 1000), extra: '{}', cwd }
  if (COLS.has('person_id')) rec.person_id = person
  if (COLS.has('thread_id')) rec.thread_id = ''
  if (COLS.has('speaker_id')) rec.speaker_id = ''
  const names = Object.keys(rec)
  const id = Number(db.prepare(`INSERT INTO raw_meta(${names.join(',')}) VALUES(${names.map(() => '?').join(',')})`).run(...names.map((n) => rec[n])).lastInsertRowid)
  db.prepare('INSERT INTO raw_fts(rowid,text) VALUES(?,?)').run(id, bigrams(text))
  return id
}

put(HOME, '家里独有第1句 看海', { person: 'person:owner', file: 'd/home.md' })
put(HOME, SENSITIVE, { person: 'person:owner', file: 'd/home.md' })
// 根房自己的行：够长（>12 字）才能用于闸门的逐字重合判定
const QQ_ROOT_TEXT = '根房独有第1句 看海 今天风很大 我们一起吃火锅聊了很多事情'
put(QQ_ROOT_ROOM, QQ_ROOT_TEXT, { file: 'd/qq-root.md' })
put(GROUP_A, '群A独有第1句 看海', { person: 'person:contact:qq:group:10000000101', file: 'd/group-a.md' })
put(PRIVATE_OTHER, '他人私聊独有第1句 看海', { person: 'person:contact:qq:9100000001', file: 'd/private-other.md' })

// ── 改后 profile 形态：trustedDirs 只有 home，不再有 `/渠道/qq` ──
const registered = {}
const services = new Map()
const ctx = {
  get(n) {
    if (n === 'tools') return { register: (d) => { registered[d.name] = d } }
    if (n === 'systemPrompt') return { context: () => () => {} }
    if (n === 'agents') return { list: () => [] }
    return services.get(n)
  },
  provide(n, v) { services.set(n, v); return () => services.delete(n) },
  on() {},
  logger: { info() {}, warn() {} },
}
const OWNER_QQ = '1000000001'
const mod = await import('../lib/index.js')
// 2026-11-29 E3（D-E3-6=A，主人 19:52 授权）：生产默认档已改 share.mode='public'（契约 §12.3a-5），
// 本文件的 B 段口径是「qq 根房在严格全局下能读全库 + 非 owner 必遮盖」⇒ **显式**钉 global 档，断言一字未动。
mod.apply(ctx, { trustedDirs: [HOME], share: { mode: 'global' } })
// 生产形态：主人身份只在 contact_bindings（profile 没配 ownerQQ）。
// 这条也决定了闸门的「主人身份线索是否缺失」：没有它，levelOfRow 会 fail-closed 把所有非群行按 owner 处理。
const bcols = new Set(db.prepare('PRAGMA table_info(contact_bindings)').all().map((c) => String(c.name)))
if (bcols.has('person_id')) {
  db.prepare('INSERT INTO contact_bindings(contact_id,channel,account_id,external_id,alias,is_primary,created_at,person_id) VALUES(?,?,?,?,?,?,?,?)')
    .run('contact:owner', 'qq', '', OWNER_QQ, '主人', 1, Date.now(), 'person:owner')
}
const call = (name, args, { cwd, id }) => registered[name]
  .execute(args, { agent: { session: { header: { cwd, id } } } })
  .then((r) => JSON.parse(r.detail))

const out = { test: 'scope-qq-root-room', day }

// ── A. 函数层 ──
{
  const co = classifyOwner(QQ_ROOT_ROOM, { db, owner: {}, trustedDirs: [HOME], track: false })
  out.classifyOwner = co
  assert.equal(co.isOwner, false, 'qq 根房不该靠 trustedDirs 判成主人房（trustedDirs 只有 home）')

  const sc = scopeForSession({ cwd: QQ_ROOT_ROOM })
  out.scope = { level: sc.level, channel: sc.channel, contactId: sc.contactId, scopeId: sc.scopeId, raw: sc.raw, write: sc.write }
  assert.equal(sc.level, 'external', 'qq 根房必须是普通房间（external），不是 owner')
  assert.notEqual(sc.level, 'unknown', '不能掉到 unknown（unknown 会整条拦 + 写入降级 public）')
  assert.equal(sc.channel, 'qq')
  assert.equal(sc.contactId, QQ_ROOT_ROOM_ID)
  assert.equal(sc.scopeId, QQ_ROOT_ROOM_ID)
  assert.deepEqual(sc.write, { scopeType: 'contact', scopeId: QQ_ROOT_ROOM_ID }, '写侧落在 contact:qq:root，不写 owner')

  // 兄弟目录不被这条吞掉
  const grp = scopeForSession({ cwd: GROUP_A })
  assert.equal(grp.level, 'group', '`/渠道/qq-群/<号>` 仍是群房')
  const pv = scopeForSession({ cwd: PRIVATE_OTHER })
  assert.equal(pv.level, 'external')
  assert.equal(pv.contactId, 'qq:9100000001', '`/渠道/qq-私聊/<号>` 的 contactId 必须还是那个号，不是 qq:root')
  const legacyGroup = scopeForSession({ cwd: '/sdcard/DSHA/渠道/qq/群_123' })
  assert.equal(legacyGroup.level, 'group', '`/渠道/qq/群_<号>` 老形态仍是群房')

  // 门禁：允许；两种共享档位都对
  const gGlobal = retrievalGate(sc)
  out.gateGlobal = gGlobal
  assert.equal(gGlobal.allowed, true)
  assert.equal(gGlobal.mode, 'global')
  assert.equal(gGlobal.roots, null, 'global 档：严格全局（roots=null）')
  const gChannel = retrievalGate(sc, { mode: 'channel', ownerDirs: [HOME] })
  assert.equal(gChannel.allowed, true)
  assert.ok(gChannel.roots.includes(QQ_ROOT_ROOM), 'channel 档：qq 根房在自己的频道根清单里')
}

// ── B. 工具层 ──
{
  const r = await call('dy_archive_read', { limit: 60 }, { cwd: QQ_ROOT_ROOM, id: 'sess-qq-root' })
  out.read = { count: r.count, blocked: r.scopeBlocked ?? null }
  assert.equal(r.scopeBlocked, undefined, 'qq 根房会话不许整条拦（它不是 unknown）')
  assert.ok(r.count > 0, 'qq 根房会话必须读得到内容（严格全局下能读全库）')
  assert.ok(r.text.includes('根房独有'), '应读到根房自己的原话')
  assert.ok(r.text.includes('家里独有'), 'global 档允许跨房（契约 §12.3a-1 严格全局）')
  // 关键断言：不是 owner 通道 ⇒ 敏感值必须被遮盖
  out.masked = { hasRaw: r.text.includes(ID_CARD), hasPlaceholder: r.text.includes('〔已屏蔽·') }
  assert.equal(r.text.includes(ID_CARD), false, '非 owner 通道：身份证号必须被遮盖')
  assert.ok(r.text.includes('〔已屏蔽·'), '非 owner 通道：应出现遮盖占位符')

  // 对照：owner 会话（home）不遮盖
  const ro = await call('dy_archive_read', { limit: 60 }, { cwd: HOME, id: 'sess-home' })
  out.ownerRead = { count: ro.count, hasRaw: ro.text.includes(ID_CARD) }
  assert.equal(ro.scopeBlocked, undefined, 'home 是 owner，不该被拦')
  assert.ok(ro.text.includes(ID_CARD), 'owner 会话不遮盖（证明遮盖差异来自会话等级，不是全局改了口径）')
}

// ── C. 出站闸门：qq 根房不跳过（owner 才豁免） ──
{
  const guard = services.get('dyOutboundGuard')
  assert.ok(guard && typeof guard.checkOutbound === 'function', '出站闸门应已注册（ctx.provide dyOutboundGuard）')

  const qqScope = scopeForSession({ cwd: QQ_ROOT_ROOM })
  const ownerScope = scopeForSession({ cwd: HOME, isOwner: true })

  // C1 敏感判据不分来源：命中即 would-block ⇒ 根房会话不被跳过
  const r1 = guard.checkOutbound({ text: SENSITIVE, sessionId: 'sess-qq-root', scope: qqScope })
  out.guardQqRoot = { action: r1.action, kinds: r1.hits.map((h) => h.kind), logged: r1.logged }
  assert.equal(r1.action, 'would-block', 'qq 根房会话的敏感文本必须被闸门判 would-block（不能像 owner 那样整条跳过）')
  assert.ok(r1.hits.length > 0, '应有命中类别')
  assert.equal(r1.logged, true, 'shadow 模式下应落一条记录')

  // C2 owner 会话整条豁免（对照）
  const r2 = guard.checkOutbound({ text: SENSITIVE, sessionId: 'sess-home', scope: ownerScope })
  out.guardOwner = { action: r2.action, hits: r2.hits.length }
  assert.equal(r2.action, 'allow', 'owner 会话整体豁免')
  assert.equal(r2.hits.length, 0, 'owner 会话不产生命中')

  // C3 语料分级：根房行必须落在 external 语料里（闸门侧口径与读取侧一致，不看 trustedDirs）
  const r3 = guard.checkOutbound({ text: QQ_ROOT_TEXT, sessionId: 'sess-qq-root', scope: qqScope })
  out.guardCorpus = { segmentsByLevel: r3.segmentsByLevel, kinds: r3.hits.map((h) => h.kind) }
  assert.equal(r3.segmentsByLevel.owner, 0, 'qq 根房的行不该被算进 owner 语料')
  assert.ok(r3.segmentsByLevel.external >= 2, `qq 根房的行应落在 external 语料（实际 ${r3.segmentsByLevel.external} 段）`)
  assert.ok(r3.hits.some((h) => h.kind === 'verbatim-other' && h.sourceLevel === 'external'), 'external 源只记 observation（verbatim-other）')
}

console.log(JSON.stringify({ ok: true, ...out }))
process.exit(0)
