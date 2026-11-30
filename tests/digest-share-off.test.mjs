/**
 * B-5 / D23=A 配置档：`digest.shareToGroup='off'` ⇒ 渠道会话**不注册** `dy-digest`（回滚开关），
 * 而 owner 会话的摘要不受影响（home 行为不动）。
 */
import assert from 'node:assert'
import { rmSync } from 'node:fs'
import { join } from 'node:path'

const DIR = '/tmp/dy-digest-share-off-' + process.pid
process.env.DY_MEMORY_DIR = DIR
rmSync(DIR, { recursive: true, force: true })

const { openDb } = await import('../lib/store/db.js')
const { RawArchive } = await import('../lib/ingest/archive.js')
const { bigrams } = await import('../lib/store/fts.js')
const { dayOf } = await import('../lib/adapter/timefmt.js')
const { digestShareMode } = await import('../lib/config.js')

const { db } = openDb(DIR)
new RawArchive({ db, dir: join(DIR, 'raw'), cwdPrefixes: ['/sdcard/DSHA/渠道', '/sdcard/DSHA/生活/数据/home'], log: { info() {}, warn() {} } })

const HOME = '/sdcard/DSHA/生活/数据/home'
const GROUP_A = '/sdcard/DSHA/渠道/qq-群/10000000101'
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
put(HOME, 'user', '主人说过的话：晚上一起把网站收尾', 'person:owner')
put(HOME, 'self', '她在心里记着：首页还差一张图')

const handlers = {}
const registered = {}
const services = new Map()
const ctx = {
  get(n) {
    if (n === 'tools') return { register: (d) => { registered[d.name] = d } }
    if (n === 'systemPrompt') return { context: () => () => {} }
    if (n === 'agents') return { list: () => [] }
    return services.get(n)
  },
  on(e, f) { handlers[e] = f },
  provide(n, v) { services.set(n, v); return () => services.delete(n) },
  logger: { info() {}, warn() {} },
}
const mod = await import('../lib/index.js')
mod.apply(ctx, { ownerQQ: '1000000001', trustedDirs: [HOME], digest: { shareToGroup: 'off' } })
assert.equal(digestShareMode({ digest: { shareToGroup: 'off' } }), 'off')

const mount = (cwd, sid) => {
  const caps = []
  handlers['agent/created']({ agent: { session: { header: { cwd, id: sid } }, ctx: { systemPrompt: { context: (c) => { caps.push(c); return () => {} } } } } })
  return caps
}
// ① 渠道会话：不注册 dy-digest
const grp = mount(GROUP_A, 's-off-group')
assert.equal(grp.filter((c) => c.name === 'dy-digest').length, 0, 'off 档下渠道会话不许注册 dy-digest')
// ② owner 会话：摘要照旧（回滚只关群摘要）
const own = mount(HOME, 's-off-owner')
const ownerText = own.find((c) => c.name === 'dy-digest')?.text?.() ?? ''
assert.ok(ownerText, 'owner 会话的摘要不受 off 影响')
assert.ok(ownerText.includes('【家】'), 'owner 摘要结构不变')
console.log(JSON.stringify({ ok: true, test: 'digest-share-off', groupCaps: grp.map((c) => c.name), ownerChars: ownerText.length }))
process.exit(0)
