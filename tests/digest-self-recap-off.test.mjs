/**
 * 配置档：`digest.selfRecap: false` ⇒ 不挂 `dy-self-recap`（回滚一行），摘要不受影响。
 */
import assert from 'node:assert'
import { rmSync } from 'node:fs'
import { join } from 'node:path'

const DIR = '/tmp/dy-self-recap-off-' + process.pid
process.env.DY_MEMORY_DIR = DIR
rmSync(DIR, { recursive: true, force: true })

const { openDb } = await import('../lib/store/db.js')
const { RawArchive } = await import('../lib/ingest/archive.js')
const { bigrams } = await import('../lib/store/fts.js')
const { dayOf } = await import('../lib/adapter/timefmt.js')
const { digestSelfRecapOn } = await import('../lib/config.js')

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
put(HOME, 'self', '我刚才在想网站首页的配色要不要换')   // 只有她自己的行 ⇒ 本该触发 C

const handlers = {}
const services = new Map()
const ctx = {
  agents: { list: () => [] },
  get(n) {
    if (n === 'tools') return { register: () => {} }
    if (n === 'systemPrompt') return { context: () => () => {} }
    if (n === 'agents') return { list: () => [] }
    return services.get(n)
  },
  on(e, f) { handlers[e] = f },
  provide(n, v) { services.set(n, v); return () => services.delete(n) },
  logger: { info() {}, warn() {} },
}
const mod = await import('../lib/index.js')
mod.apply(ctx, { ownerQQ: '1000000001', trustedDirs: [HOME], digest: { selfRecap: false } })
assert.equal(digestSelfRecapOn({ digest: { selfRecap: false } }), false)
assert.equal(digestSelfRecapOn({}), true, '默认 true')
assert.equal(digestSelfRecapOn({ digest: {} }), true, '没写键也按开')

const caps = []
handlers['agent/created']({ agent: { session: { header: { cwd: GROUP_A, id: 's-recap-off' } }, ctx: { systemPrompt: { context: (c) => { caps.push(c); return () => {} } } } } })
const names = caps.map((c) => c.name)
assert.ok(names.includes('dy-digest'), 'A（群摘要）仍要挂')
assert.ok(!names.includes('dy-self-recap'), 'selfRecap:false 时不许挂 dy-self-recap')
console.log(JSON.stringify({ ok: true, test: 'digest-self-recap-off', caps: names }))
process.exit(0)
