/**
 * D7-B2：`readArchive` 的房间白名单必须是「房间根」清单，且匹配按 `/` 边界。
 *
 * 回归背景（2026-11-28）：旧白名单只有 `/sdcard/DSHA/渠道/qq`，新布局房间是
 * `/渠道/qq-群/<号>` / `/渠道/qq-私聊/<号>`，`'/…/qq-群/x'.startsWith('/…/qq/')` 恒 false，
 * 群房/私聊房的原话被整仓过滤 → `dy_archive_read` 恒 0 条（她"失忆"）。
 *
 * 本测试钉住四件事：
 *   1) 四类房间各自（cwd=房间, channel='qq'）都能读到自己的 2 条；
 *   2) 撞名目录 `/渠道/qq-群foo` **不**被 `/渠道/qq-群` 吞掉（边界匹配，不是宽松 startsWith）；
 *   3) home 不受影响（channel='home' 只出 home）；
 *   4) channel=''（owner 视图）行为不变：不做房间过滤、全量可见。
 */
import assert from 'node:assert'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const DIR = '/tmp/dy-rw-' + process.pid
process.env.DY_MEMORY_DIR = DIR
rmSync(DIR, { recursive: true, force: true })
mkdirSync(DIR, { recursive: true })

const { openDb } = await import('../lib/store/db.js')
const { RawArchive } = await import('../lib/ingest/archive.js')
const { readArchive } = await import('../lib/archive/tools.js')
const { dayOf } = await import('../lib/adapter/timefmt.js')

const day = dayOf(Date.now())
const { db } = openDb(DIR)
new RawArchive({
  db,
  dir: join(DIR, 'raw'),
  cwdPrefixes: ['/sdcard/DSHA/渠道', '/root/qq-agent/QQ会话', '/sdcard/DSHA/生活/数据/home'],
  log: { info() {}, warn() {} },
})

// 列可能随迁移增减（speaker_id 是后加的）：按实际存在的列插，避免这里先红
const cols = new Set(db.prepare('PRAGMA table_info(raw_meta)').all().map((c) => String(c.name)))
let seq = 0
const put = (cwd, text) => {
  seq += 1
  const names = ['day', 'file', 'line_no', 'seq', 'role', 'speaker', 'channel', 'tombstone', 'chars', 'raw_text', 'at', 'extra', 'cwd']
  const vals = [day, 'd/room.md', seq, seq, 'user', '', 'qq', 0, text.length, text, Date.now(), '{}', cwd]
  if (cols.has('speaker_id')) { names.push('speaker_id'); vals.push('') }
  db.prepare(`INSERT INTO raw_meta(${names.join(',')}) VALUES(${names.map(() => '?').join(',')})`).run(...vals)
  const id = Number(db.prepare('SELECT last_insert_rowid() id').get().id)
  db.prepare('INSERT INTO raw_fts(rowid,text) VALUES(?,?)').run(id, text)
}

const QQ_ROOT = '/sdcard/DSHA/渠道/qq'
const GROUP_ROOM = '/sdcard/DSHA/渠道/qq-群/10000000101'
const PRIVATE_ROOM = '/sdcard/DSHA/渠道/qq-私聊/9100000001'
const LEGACY_ROOM = '/root/qq-agent/QQ会话/私聊_1000000009'
const NEIGHBOR = '/sdcard/DSHA/渠道/qq-群foo'
const HOME = '/sdcard/DSHA/生活/数据/home'

put(QQ_ROOT, 'qq根房第1句')
put(QQ_ROOT, 'qq根房第2句')
put(GROUP_ROOM, '群房第1句')
put(GROUP_ROOM, '群房第2句')
put(PRIVATE_ROOM, '私聊第1句')
put(PRIVATE_ROOM, '私聊第2句')
put(LEGACY_ROOM, '老布局私聊第1句')
put(LEGACY_ROOM, '老布局私聊第2句')
put(NEIGHBOR, '撞名目录第1句')
put(NEIGHBOR, '撞名目录第2句')
put(HOME, '家里的第1句')
put(HOME, '家里的第2句')

const read = (opts) => readArchive(db, { kind: 'dialog', days: 1, limit: 40, ...opts })

// 1) 四类房间：cwd=房间 + channel='qq'（dy_archive_read 在外部房间实际传的形状）各读回 2 条
const fourRooms = [
  ['qq 根房', QQ_ROOT, 'qq根房'],
  ['qq-群/<号>', GROUP_ROOM, '群房'],
  ['qq-私聊/<号>', PRIVATE_ROOM, '私聊第'],
  ['老布局 私聊_<号>', LEGACY_ROOM, '老布局私聊'],
]
const got = {}
for (const [label, cwd, marker] of fourRooms) {
  const r = read({ cwd, channel: 'qq' })
  got[label] = r.count
  assert.equal(r.ok, true, `${label}：readArchive 必须 ok`)
  assert.equal(r.count, 2, `${label}：应读回 2 条，实际 ${r.count}`)
  assert.ok(r.text.includes(marker), `${label}：正文应包含自己的原话（${marker}）`)
}

// 2) 撞名目录不被吞：
//    a. 自己作 cwd 读自己 → 只能是它自己的行，且在 qq 白名单下应为 0（它与任何房间根都不是 `/` 边界关系）
//    b. 更严格的钉法：不传 cwd 的宽读（channel='qq'）里不能出现它的行 —— 这正是宽松 startsWith(p) 会犯的错
const neighborOwn = read({ cwd: NEIGHBOR, channel: 'qq' })
assert.equal(neighborOwn.count, 0, `撞名目录 /渠道/qq-群foo 不得被 qq-群 纳入，实际 ${neighborOwn.count}`)
assert.ok(!neighborOwn.text.includes('撞名目录'), '撞名目录正文不得出现在 qq 房间视图里')
const wideQq = read({ channel: 'qq' })
assert.ok(!wideQq.text.includes('撞名目录'), 'qq 宽读（cwd=\'\'）不得把 /渠道/qq-群foo 算进 qq 房间')
assert.ok(!wideQq.text.includes('家里的第'), 'qq 宽读不得把 home 行算进来')
assert.equal(wideQq.count, 8, `qq 宽读应只见四类房间各 2 条 = 8，实际 ${wideQq.count}`)

// 3) home 不受影响
const homeOwn = read({ cwd: HOME, channel: 'home' })
assert.equal(homeOwn.count, 2, `home 房间应读回 2 条，实际 ${homeOwn.count}`)
assert.ok(homeOwn.text.includes('家里的第'), 'home 正文应包含家里原话')
assert.ok(!homeOwn.text.includes('群房'), 'home 视图不得混入群房原话')

// 4) channel=''（owner 视图）：不做房间过滤，全量可见（12 条）
const ownerView = read({ cwd: '', channel: '' })
assert.equal(ownerView.count, 12, `owner 视图（channel=''）应全量 12 条，实际 ${ownerView.count}`)
for (const marker of ['qq根房', '群房', '私聊第', '老布局私聊', '撞名目录', '家里的第']) {
  assert.ok(ownerView.text.includes(marker), `owner 视图应含 ${marker}`)
}

// 5) 语义未被顺手改动：days 仍只接受 1；reasoning 仍只出思考
assert.equal(readArchive(db, { days: 7 }).ok, false, 'days 只接受 1（不得改动）')

console.log(JSON.stringify({ ok: true, test: 'archive-room-whitelist', day, rooms: got, neighbor: neighborOwn.count, wideQq: wideQq.count, home: homeOwn.count, ownerView: ownerView.count }))
