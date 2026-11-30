/**
 * D21 半边：**闸门口径不跟着 `trustedDirs` 走**。
 *
 * 生产 profile（改前）把 `/sdcard/DSHA/渠道/qq` 放在 `trustedDirs` 里，读取侧因此把它当 owner；
 * 但出站闸门的房间等级判定 `levelOfRow()` **只认** `生活/数据/home` + 主人私聊房 + `contact_bindings`，
 * 不读 `trustedDirs` —— 所以 qq 根房的行在闸门语料里一直是 `external`。这就是「同一间房三处口径不一致」
 * 的闸门那一侧。本文件在**今天的 profile 形态**（`trustedDirs` 仍含 `/渠道/qq`）下把它钉住：
 * 即使配置里写着受信任目录，闸门也不会把根房的行算进 owner 语料。
 *
 * 读取侧的对齐在 `scope-qq-root-room.test.mjs`（改后 profile 形态：`trustedDirs` 只有 home）。
 */
import assert from 'node:assert'
import { rmSync } from 'node:fs'
import { join } from 'node:path'

const DIR = '/tmp/dy-outbound-qqroot-' + process.pid
process.env.DY_MEMORY_DIR = DIR
rmSync(DIR, { recursive: true, force: true })

const { openDb } = await import('../lib/store/db.js')
const { RawArchive } = await import('../lib/ingest/archive.js')
const { bigrams } = await import('../lib/store/fts.js')
const { dayOf } = await import('../lib/adapter/timefmt.js')
const { scopeForSession, QQ_ROOT_ROOM, QQ_ROOT_ROOM_ID } = await import('../lib/scope.js')

const { db } = openDb(DIR)
new RawArchive({
  db,
  dir: join(DIR, 'raw'),
  cwdPrefixes: ['/sdcard/DSHA/渠道', '/root/qq-agent/QQ会话', '/sdcard/DSHA/生活/数据/home'],
  log: { info() {}, warn() {} },
})

const HOME = '/sdcard/DSHA/生活/数据/home'
const day = dayOf(Date.now())
const COLS = new Set(db.prepare('PRAGMA table_info(raw_meta)').all().map((c) => String(c.name)))
const base = Date.now() - 60000
let line = 0
const put = (cwd, text, { person = '' } = {}) => {
  line += 1
  const rec = { day, file: 'd/room.md', line_no: line, seq: line, role: 'user', speaker: 'user', channel: 'qq', tombstone: 0, chars: text.length, raw_text: text, at: base + line * 1000, extra: '{}', cwd }
  if (COLS.has('person_id')) rec.person_id = person
  if (COLS.has('thread_id')) rec.thread_id = ''
  if (COLS.has('speaker_id')) rec.speaker_id = ''
  const names = Object.keys(rec)
  const id = Number(db.prepare(`INSERT INTO raw_meta(${names.join(',')}) VALUES(${names.map(() => '?').join(',')})`).run(...names.map((n) => rec[n])).lastInsertRowid)
  db.prepare('INSERT INTO raw_fts(rowid,text) VALUES(?,?)').run(id, bigrams(text))
  return id
}

// 两段互不相同的长文本：一段只在 home（owner 语料），一段只在 qq 根房（external 语料）
const HOME_TEXT = '家里独有的一句话 今天下午一起去了海边看日落然后吃了烤鱼很开心'
const QQ_ROOT_TEXT = '根房独有的一句话 昨晚风很大我们一起吃火锅聊了很多以前的事情'
put(HOME, HOME_TEXT, { person: 'person:owner' })
put(QQ_ROOT_ROOM, QQ_ROOT_TEXT)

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
// **今天的 profile 形态**：trustedDirs 里既有 home 也有 `/渠道/qq`
mod.apply(ctx, { trustedDirs: [HOME, QQ_ROOT_ROOM] })
// 主人身份线索（生产在 contact_bindings 里）：有它，闸门才不会走 fail-closed 把非群行全按 owner 处理
const bcols = new Set(db.prepare('PRAGMA table_info(contact_bindings)').all().map((c) => String(c.name)))
if (bcols.has('person_id')) {
  db.prepare('INSERT INTO contact_bindings(contact_id,channel,account_id,external_id,alias,is_primary,created_at,person_id) VALUES(?,?,?,?,?,?,?,?)')
    .run('contact:owner', 'qq', '', OWNER_QQ, '主人', 1, Date.now(), 'person:owner')
}

const guard = services.get('dyOutboundGuard')
assert.ok(guard && typeof guard.checkOutbound === 'function', '出站闸门应已注册')

const out = { test: 'outbound-qq-root-level', day }

// ① 语料分级：qq 根房的行进 external 语料（不是 owner），哪怕它在 trustedDirs 里
{
  const scope = { level: 'external', cwd: QQ_ROOT_ROOM, contactId: QQ_ROOT_ROOM_ID, channel: 'qq' }
  const r = guard.checkOutbound({ text: QQ_ROOT_TEXT, sessionId: 'sess-qq-root', scope })
  out.qqRootRow = { segmentsByLevel: r.segmentsByLevel, kinds: r.hits.map((h) => h.kind), hitLevels: [...new Set(r.hits.filter((h) => h.sourceLevel).map((h) => h.sourceLevel))] }
  assert.equal(r.segmentsByLevel.owner, 0, 'trustedDirs 里写着 /渠道/qq，闸门也不许把根房行算进 owner 语料')
  assert.ok(r.segmentsByLevel.external >= 2, `根房行应落在 external 语料（实际 ${r.segmentsByLevel.external} 段）`)
  assert.ok(r.hits.some((h) => h.kind === 'verbatim-other' && h.sourceLevel === 'external'), 'external 来源只记 verbatim-other 观察')
}

// ② 对照：home 的行确实在 owner 语料里（证明分级真的分开了，不是两边都空）
{
  const scope = { level: 'external', cwd: QQ_ROOT_ROOM, contactId: QQ_ROOT_ROOM_ID, channel: 'qq' }
  const r = guard.checkOutbound({ text: HOME_TEXT, sessionId: 'sess-qq-root', scope })
  out.homeRow = { segmentsByLevel: r.segmentsByLevel, action: r.action }
  assert.ok(r.segmentsByLevel.owner >= 2, `home 的行应落在 owner 语料（实际 ${r.segmentsByLevel.owner} 段）`)
  assert.equal(r.action, 'would-block', 'owner 源命中 ≥2 段即 would-block')
}

// ③ 房间身份：scope 侧的 qq 根房是 external（与闸门同口径）
{
  const sc = scopeForSession({ cwd: QQ_ROOT_ROOM })
  out.scope = { level: sc.level, contactId: sc.contactId }
  assert.equal(sc.level, 'external')
  assert.equal(sc.contactId, QQ_ROOT_ROOM_ID)
}

console.log(JSON.stringify({ ok: true, ...out }))
process.exit(0)
