/**
 * P0 scope：原话/档案不跨房间（2026-11-06）
 * external 只读自己 cwd 的 raw；group 不给 raw；owner 全量。
 */
import assert from 'node:assert'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const DIR = '/tmp/dy-scope-raw-' + process.pid
process.env.DY_MEMORY_DIR = DIR
rmSync(DIR, { recursive: true, force: true })

const { openDb } = await import('../lib/store/db.js')
const { RawArchive } = await import('../lib/ingest/archive.js')
const { readArchive, searchArchive } = await import('../lib/archive/tools.js')
const { bigrams } = await import('../lib/store/fts.js')
const { dayOf } = await import('../lib/adapter/timefmt.js')

const { db } = openDb(DIR)
const log = { info() {}, warn() {} }
const raw = new RawArchive({ db, dir: join(DIR, 'raw'), cwdPrefixes: ['/sdcard/DSHA/渠道/douyin', '/root/qq-agent/QQ会话'], log })

const OWNER_QQ = '1000000001'
const ownerDir = `/root/qq-agent/QQ会话/私聊_${OWNER_QQ}`
const cwdA = '/sdcard/DSHA/渠道/douyin/123'
const cwdB = '/sdcard/DSHA/渠道/douyin/456'
const groupDir = '/root/qq-agent/QQ会话/群_123456'
const day = dayOf(Date.now())
const at = Date.now()
let line = 0
const ins = (cwd, text) => {
  line += 1
  const id = Number(db.prepare(`INSERT INTO raw_meta(day,file,line_no,seq,role,channel,raw_text,at,tombstone,cwd)
    VALUES(?,?,?,?,?,?,?,?,0,?)`).run(day, 'x.md', line, line, 'user', 'douyin', text, at, cwd).lastInsertRowid)
  db.prepare('INSERT INTO raw_fts(rowid,text) VALUES(?,?)').run(id, bigrams(text))
  return id
}
const rowA = ins(cwdA, '本房间原话：今天看海')
const rowB = ins(cwdB, '别的房间原话：昨天看海')

// 1) 函数层 cwd 过滤
{
  const r = readArchive(db, { days: 1, limit: 40, cwd: cwdA })
  assert.ok(r.text.includes('本房间原话')); assert.ok(!r.text.includes('别的房间原话'))
  const s = searchArchive(db, { question: '看海', cwd: cwdA })
  assert.ok(s.text.includes('本房间原话')); assert.ok(!s.text.includes('别的房间原话'))
  const q = raw.search('看海', { cwd: cwdA, channel: 'douyin', limit: 5 })
  assert.equal(q.length, 1); assert.equal(q[0].id, rowA)
  const qb = raw.search('看海', { cwd: cwdB, channel: 'douyin', limit: 5 })
  assert.equal(qb.length, 1); assert.equal(qb[0].id, rowB)
}

// 2) 工具层：external 只读自己房间；group 空 + 审计；owner 全量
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
const mod = await import('../lib/index.js')
// 本文件钉的是「频道内共享」档（回退档）：群房读不到别的频道；严格全局档见 tests/share-global.test.mjs。
mod.apply(ctx, { ownerQQ: OWNER_QQ, share: { mode: 'channel' } })
const call = (name, args, { cwd, id }) => registered[name].execute(args, { agent: { session: { header: { cwd, id } } } }).then((r) => JSON.parse(r.detail))

{
  // D19=C（契约 §12.1/§12.3）：检索层**跨房共享**，每条结果带来源前缀；写侧仍按房间。
  const extRead = await call('dy_archive_read', { limit: 40 }, { cwd: cwdA, id: 's-ext' })
  assert.ok(extRead.text.includes('本房间原话'), '本房原话必须读到')
  assert.ok(extRead.text.includes('别的房间原话'), '他人私聊房可跨房检索（§12.3），不再按房间锁')
  assert.ok(extRead.text.includes('[私聊·') || extRead.text.includes('[渠道·'), '跨房结果必须带来源前缀（§12.4-1）')
  const extQuote = await call('dy_memory_quote_search', { query: '看海', limit: 5 }, { cwd: cwdA, id: 's-ext' })
  assert.ok(extQuote.count >= 1)
  assert.ok(extQuote.items.some((i) => String(i.snippet).includes('本房间原话')), '原句召回要含本房间原话')
  assert.ok(extQuote.items.every((i) => String(i.source ?? '').startsWith('[')), '每条原句都要带来源前缀')

  // 群房：不再整条拦，但只能拿到 qq 频道的内容，且每条带 [群·…] 前缀（本夹具本群无行 ⇒ count 仍 0）
  const grpRead = await call('dy_archive_read', { limit: 40 }, { cwd: groupDir, id: 's-grp' })
  assert.equal(grpRead.scopeBlocked, undefined)
  assert.equal(grpRead.count, 0)
  // 护栏不许丢：没有房间 cwd 的会话仍必须整条拦
  const nowhere = await call('dy_archive_read', { limit: 40 }, { cwd: '', id: 's-nowhere' })
  assert.equal(nowhere.count, 0); assert.equal(nowhere.scopeBlocked, true)
  // 且必须读不到别的房间（本夹具的别房行是 douyin 频道，qq 群房读不到）
  assert.ok(!grpRead.text.includes('别的房间原话'), '群房不许跨频道读到别的房间')
  const grpQuote = await call('dy_memory_quote_search', { query: '看海' }, { cwd: groupDir, id: 's-grp' })
  assert.equal(grpQuote.count, 0)   // 夹具里没有 qq 频道的命中行
  assert.equal(grpQuote.scopeBlocked, undefined)   // 但门禁已放开（与 dy_archive_read 同口径，RT-07 P1-3）

  const ownerRead = await call('dy_archive_read', { limit: 40 }, { cwd: ownerDir, id: 's-owner' })
  assert.ok(ownerRead.text.includes('本房间原话')); assert.ok(ownerRead.text.includes('别的房间原话'), 'owner 可全量')

  const audit = join(DIR, 'logs', 'scope-audit.log')
  assert.equal(existsSync(audit), true)
  assert.match(readFileSync(audit, 'utf8'), /dy_archive_read/)
}

console.log(JSON.stringify({ ok: true, test: 'scope-raw', rowA, rowB }))
process.exit(0)
