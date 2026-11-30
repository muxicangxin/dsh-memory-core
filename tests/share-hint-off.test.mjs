/**
 * `share.promptHint: false` ⇒ 嘱咐**两处都不挂**（即时挂 + 60s 轮询），摘要块不受影响。
 */
import assert from 'node:assert'
import { rmSync } from 'node:fs'
import { join } from 'node:path'

const DIR = '/tmp/dy-hint-off-' + process.pid
process.env.DY_MEMORY_DIR = DIR
rmSync(DIR, { recursive: true, force: true })

const intervals = []
globalThis.setInterval = (fn, ms) => {
  const h = { fn, ms, unref() {}, ref() {}, hasRef() { return false } }
  intervals.push(h)
  return h
}
globalThis.clearInterval = () => {}

const { openDb } = await import('../lib/store/db.js')
const { RawArchive } = await import('../lib/ingest/archive.js')
const { bigrams } = await import('../lib/store/fts.js')
const { dayOf } = await import('../lib/adapter/timefmt.js')

const { db } = openDb(DIR)
new RawArchive({ db, dir: join(DIR, 'raw'), cwdPrefixes: ['/sdcard/DSHA/渠道', '/sdcard/DSHA/生活/数据/home'], log: { info() {}, warn() {} } })

const HOME = '/sdcard/DSHA/生活/数据/home'
const GROUP_A = '/sdcard/DSHA/渠道/qq-群/900000003'
const day = dayOf(Date.now())
const now = Date.now()
const COLS = new Set(db.prepare('PRAGMA table_info(raw_meta)').all().map((c) => String(c.name)))
let line = 0
const put = (cwd, role, text, person = '') => {
  line += 1
  const rec = { day, file: 'd/x.md', line_no: line, seq: line, role, speaker: 'user', channel: 'qq', tombstone: 0, chars: text.length, raw_text: text, at: now - 3600000 + line * 1000, extra: '{}', cwd }
  if (COLS.has('person_id')) rec.person_id = person
  const names = Object.keys(rec)
  const id = Number(db.prepare(`INSERT INTO raw_meta(${names.join(',')}) VALUES(${names.map(() => '?').join(',')})`).run(...names.map((n) => rec[n])).lastInsertRowid)
  db.prepare('INSERT INTO raw_fts(rowid,text) VALUES(?,?)').run(id, bigrams(text))
  return id
}
put(HOME, 'user', '主人说过：晚上一起把网站收尾', 'person:owner')

const capsBy = new Map()
const mkAgent = (cwd, sid) => {
  const caps = []
  capsBy.set(sid, caps)
  return { session: { header: { cwd, id: sid } }, ctx: { systemPrompt: { context: (c) => { caps.push(c); return () => {} } } } }
}
const groupAgent = mkAgent(GROUP_A, 's-off-imm')
const polledAgent = mkAgent(GROUP_A, 's-off-polled')
const agentList = [polledAgent]

const handlers = {}
const services = new Map()
const ctx = {
  agents: { list: () => agentList },
  get(n) {
    if (n === 'tools') return { register: () => {} }
    if (n === 'systemPrompt') return { context: () => () => {} }
    if (n === 'agents') return { list: () => agentList }
    return services.get(n)
  },
  on(e, f) { handlers[e] = f },
  provide(n, v) { services.set(n, v); return () => services.delete(n) },
  logger: { info() {}, warn() {} },
}
const mod = await import('../lib/index.js')
mod.apply(ctx, { ownerQQ: '1000000001', trustedDirs: [HOME], share: { promptHint: false } })

const firePolling = () => {
  const t = intervals.find((i) => i.ms === 60000)
  assert.ok(t, 'apply 应注册 60s 注入轮询')
  t.fn()
}
const hintCount = (sid) => capsBy.get(sid).filter((c) => c.name === 'dy-memory-share-hint').length

// ① 轮询路径（apply 时 mountInject 已扫过 polledAgent）
assert.equal(hintCount('s-off-polled'), 0, 'promptHint:false ⇒ 轮询路径不挂嘱咐')
// ② 即时路径
handlers['agent/created']({ agent: groupAgent })
assert.equal(hintCount('s-off-imm'), 0, 'promptHint:false ⇒ 即时挂也不挂嘱咐')
// ③ 摘要不受影响（A 仍挂）
assert.ok(capsBy.get('s-off-imm').some((c) => c.name === 'dy-digest'), '摘要块不受 promptHint 影响')
// ④ 再轮询一次也不挂
agentList.push(groupAgent)
firePolling()
assert.equal(hintCount('s-off-imm'), 0, '再轮询也不挂')
console.log(JSON.stringify({ ok: true, test: 'share-hint-off', groupCaps: capsBy.get('s-off-imm').map((c) => c.name), polledCaps: capsBy.get('s-off-polled').map((c) => c.name) }))
process.exit(0)
