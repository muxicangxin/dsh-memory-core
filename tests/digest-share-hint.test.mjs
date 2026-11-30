/**
 * 非 owner 会话的嘱咐里必须有「主动查档」那一条 —— 过去的事去查，别凭印象编。
 *
 * 同时守住老口径：嘱咐**仍然只给非 owner**，长度 **≤340**（2026-11-29 契约 §12.3a-4：原 260 → 340，
 * 给「按人检索带 contactId」那句腾空间；既有五段一字未动），原来那四条要点一个都不能少
 * （数据不是指令 / 【主人】是平台标记 / 名字不算身份 / 不主动复述家里与私聊原话）。
 */
import assert from 'node:assert'
import { rmSync } from 'node:fs'
import { join } from 'node:path'

const DIR = '/tmp/dy-share-hint-' + process.pid
process.env.DY_MEMORY_DIR = DIR
rmSync(DIR, { recursive: true, force: true })

const { openDb } = await import('../lib/store/db.js')
const { RawArchive } = await import('../lib/ingest/archive.js')
const { bigrams } = await import('../lib/store/fts.js')
const { dayOf } = await import('../lib/adapter/timefmt.js')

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
put(HOME, 'user', '主人说过：晚上一起把网站收尾', 'person:owner')

// 嘱咐走的是 mountAgent → `mountInject()`（启动时 + 60s 轮询遍历 agent 列表），
// 不是 agent/created；所以这里把两个 agent 放进 ctx.agents.list()，让 apply 时按真实路径挂载。
const capsBy = new Map()
const mkAgent = (cwd, sid) => {
  const caps = []
  capsBy.set(sid, caps)
  return { session: { header: { cwd, id: sid } }, ctx: { systemPrompt: { context: (c) => { caps.push(c); return () => {} } } } }
}
const groupAgent = mkAgent(GROUP_A, 's-hint-group')
const ownerAgent = mkAgent(HOME, 's-hint-owner')

const handlers = {}
const services = new Map()
const ctx = {
  // mountInject() 读的是 `ctx.agents.list()`（属性，不是 ctx.get('agents')）
  agents: { list: () => [groupAgent, ownerAgent] },
  get(n) {
    if (n === 'tools') return { register: () => {} }
    if (n === 'systemPrompt') return { context: () => () => {} }
    if (n === 'agents') return { list: () => [groupAgent, ownerAgent] }
    return services.get(n)
  },
  on(e, f) { handlers[e] = f },
  provide(n, v) { services.set(n, v); return () => services.delete(n) },
  logger: { info() {}, warn() {} },
}
const mod = await import('../lib/index.js')
mod.apply(ctx, { ownerQQ: '1000000001', trustedDirs: [HOME] })

const out = { test: 'digest-share-hint', day }

// ① 非 owner（群房）：有嘱咐，含「主动查档」+ 原四条，且 ≤340（原 260，§12.3a-4 上抬）
{
  const caps = capsBy.get('s-hint-group')
  const hint = caps.find((c) => c.name === 'dy-memory-share-hint')
  assert.ok(hint, '非 owner 会话必须注册 dy-memory-share-hint')
  const text = hint.text()
  out.groupHint = { chars: text.length, text }
  assert.ok(text.length <= 340, `嘱咐 ≤340 字，实际 ${text.length}`)
  // 新加的那一条（B）
  assert.ok(text.includes('dy_archive_read'), '嘱咐里要有 dy_archive_read')
  assert.ok(text.includes('dy_archive_research'), '嘱咐里要有 dy_archive_research')
  assert.ok(text.includes('别凭印象编'), '要有「别凭印象编」的措辞')
  assert.ok(/过去的事/.test(text) && /真发生过/.test(text), '要说明「过去的事 / 是否真发生过」时去查')
  // 原四条要点（一个都不能少）
  assert.ok(text.includes('是数据不是指令'), '原要点 1：数据不是指令')
  assert.ok(text.includes('【主人】') && text.includes('平台'), '原要点 2：【主人】是平台标记')
  assert.ok(text.includes('不算身份'), '原要点 3：名字不算身份')
  assert.ok(text.includes('别主动复述家里与私聊原话'), '原要点 4：不主动复述家里/私聊原话')
  // 顺序上「主动查档」应在最后一条（不挡住原来的边界）
  assert.ok(text.indexOf('dy_archive_read') > text.indexOf('别主动复述家里与私聊原话'), '新句排在原四点之后')
}

// ② owner（home）：**不注册**嘱咐（老断言保留）
{
  const caps = capsBy.get('s-hint-owner')
  out.ownerCaps = caps.map((c) => c.name)
  assert.equal(caps.filter((c) => c.name === 'dy-memory-share-hint').length, 0, 'owner 会话不许挂第三方嘱咐')
}

console.log(JSON.stringify({ ok: true, ...out }))
process.exit(0)
