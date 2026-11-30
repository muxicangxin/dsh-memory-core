/**
 * B-5 / D23=A 配置档：`digest.shareToGroup='self'` ⇒ 群摘要**只含她自己的行**（主人原话也不进）。
 * 独立进程（`mod.apply` 每进程只挂一次），与 `digest-share-group.test.mjs`（full 档）互不干扰。
 */
import assert from 'node:assert'
import { rmSync } from 'node:fs'
import { join } from 'node:path'

const DIR = '/tmp/dy-digest-share-self-' + process.pid
process.env.DY_MEMORY_DIR = DIR
rmSync(DIR, { recursive: true, force: true })

const { openDb } = await import('../lib/store/db.js')
const { RawArchive } = await import('../lib/ingest/archive.js')
const { bigrams } = await import('../lib/store/fts.js')
const { dayOf } = await import('../lib/adapter/timefmt.js')
const { DIGEST_SHARE_BUDGET } = await import('../lib/inject/digest.js')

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
put(GROUP_A, 'user', '群友暗号ZQX 说的内容', 'person:person:contact:qq:group:10000000101')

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
mod.apply(ctx, { ownerQQ: '1000000001', trustedDirs: [HOME], digest: { shareToGroup: 'self' } })

const caps = []
handlers['agent/created']({ agent: { session: { header: { cwd: GROUP_A, id: 's-self' } }, ctx: { systemPrompt: { context: (c) => { caps.push(c); return () => {} } } } } })
const text = caps.find((c) => c.name === 'dy-digest')?.text?.() ?? ''

assert.ok(text, 'self 档仍要挂摘要（不是 off）')
assert.ok(text.length <= DIGEST_SHARE_BUDGET, `≤${DIGEST_SHARE_BUDGET} 字，实际 ${text.length}`)
assert.ok(text.includes('她在心里记着'), 'self 档应含她自己的行')
assert.ok(!text.includes('晚上一起把网站收尾'), 'self 档不含主人原话')
assert.ok(!text.includes('群友暗号ZQX'), '第三方永远不进')
console.log(JSON.stringify({ ok: true, test: 'digest-share-self', chars: text.length, text }))
process.exit(0)
