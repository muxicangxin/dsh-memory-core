/**
 * 非 owner 会话的嘱咐（`dy-memory-share-hint`）改为 **`agent/created` 即时挂** + 与 60s 轮询共用「已挂过」集合。
 *
 * 背景：嘱咐原先只走 `mountInject()`（启动 + 60s 轮询 `ctx.agents.list()`），新开的群/私聊会话最多晚 60 秒
 * 才拿到嘱咐 —— 而摘要（`dy-digest` / `dy-self-recap`）走 `agent/created` 是即时的。
 *
 * 本文件钉四件事：
 *   ① 渠道会话 `agent/created` 之后**立即可见**嘱咐（不依赖轮询）；
 *   ② owner 会话 `agent/created` 之后**没有**嘱咐；
 *   ③ 同一个 agent 先 created 再轮询（这里用假的 setInterval 手动触发 60s 那条）→ **只注册一次**，且不刷 `already registered`；
 *      反向顺序（轮询先挂、created 后挂）同样只注册一次；
 *   ④ 日志里有 `嘱咐已即时注入（<cwd>）`。
 */
import assert from 'node:assert'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const DIR = '/tmp/dy-hint-immediate-' + process.pid
process.env.DY_MEMORY_DIR = DIR
rmSync(DIR, { recursive: true, force: true })

// 60s 轮询的 injectTimer 用 setInterval 注册；测试里把它换成可手动触发的假实现，
// 这样「先 created 再轮询」可以确定性复现（否则要等 60 秒）。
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

const capsBy = new Map()
const mkAgent = (cwd, sid) => {
  const caps = []
  capsBy.set(sid, caps)
  return { session: { header: { cwd, id: sid } }, ctx: { systemPrompt: { context: (c) => { caps.push(c); return () => {} } } } }
}
const groupAgent = mkAgent(GROUP_A, 's-hint-imm')
const ownerAgent = mkAgent(HOME, 's-hint-imm-owner')
// agentPolled：**apply 之前**就放进 agents.list() ⇒ apply 时的 mountInject（= 轮询那条路）会先给它挂上嘱咐
const polledAgent = mkAgent(GROUP_A, 's-hint-polled')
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
mod.apply(ctx, { ownerQQ: '1000000001', trustedDirs: [HOME] })

const out = { test: 'share-hint-immediate', day }
const hintCaps = (caps) => caps.filter((c) => c.name === 'dy-memory-share-hint')
const firePolling = () => {
  const t = intervals.find((i) => i.ms === 60000)
  assert.ok(t, 'apply 应注册 60s 的注入轮询（injectTimer）')
  t.fn()
}

// ⓪ 轮询先挂：apply 时的 mountInject 已给 polledAgent 挂过嘱咐
{
  const caps = capsBy.get('s-hint-polled')
  out.polledFirst = { hint: hintCaps(caps).length, caps: caps.map((c) => c.name) }
  assert.equal(hintCaps(caps).length, 1, '轮询路径应已给列表里的渠道会话挂上嘱咐')
}

// ① 渠道会话 created 之后立即可见嘱咐
{
  handlers['agent/created']({ agent: groupAgent })
  const caps = capsBy.get('s-hint-imm')
  const hints = hintCaps(caps)
  out.groupCreated = { hint: hints.length, caps: caps.map((c) => c.name) }
  assert.equal(hints.length, 1, '渠道会话 agent/created 后必须立即可见 dy-memory-share-hint')
  assert.ok(hints[0].text().includes('dy_archive_read'), '嘱咐内容仍是那一份（含主动查档）')
  assert.ok(hints[0].text().length <= 340, '嘱咐 ≤340 字（原 260，契约 §12.3a-4 上抬）')
  assert.ok(caps.some((c) => c.name === 'dy-digest'), '摘要也仍挂上（即时路径两块一起）')
}

// ② owner 会话 created 之后没有嘱咐
{
  handlers['agent/created']({ agent: ownerAgent })
  const caps = capsBy.get('s-hint-imm-owner')
  out.ownerCreated = { hint: hintCaps(caps).length, caps: caps.map((c) => c.name) }
  assert.equal(hintCaps(caps).length, 0, 'owner 会话不许挂第三方嘱咐')
}

// ③ created → 轮询：只注册一次（用的就是同一个 hintDone）
{
  const before = hintCaps(capsBy.get('s-hint-imm')).length
  agentList.push(groupAgent)          // 让轮询也扫到它
  firePolling()                       // 手动触发 60s 那条（mountInject → mountAgent）
  const after = hintCaps(capsBy.get('s-hint-imm')).length
  out.createdThenPolling = { before, after }
  assert.equal(before, 1)
  assert.equal(after, 1, '先 created 再轮询：嘱咐只注册一次（共用已挂集合）')
}

// ③b 轮询 → created：同样只注册一次
{
  const before = hintCaps(capsBy.get('s-hint-polled')).length
  handlers['agent/created']({ agent: polledAgent })
  const after = hintCaps(capsBy.get('s-hint-polled')).length
  out.pollingThenCreated = { before, after }
  assert.equal(before, 1)
  assert.equal(after, 1, '轮询先挂、created 后挂：仍只注册一次')
}

// ④ 日志：有「嘱咐已即时注入」，且没有 already registered 噪音
{
  const f = join(DIR, 'logs', 'memory.log')
  assert.equal(existsSync(f), true, '应有 memory.log')
  const logs = readFileSync(f, 'utf8')
  out.log = { immediate: /嘱咐已即时注入（.+qq-群\/10000000101）/.test(logs), alreadyRegistered: /already registered/.test(logs) }
  assert.ok(/嘱咐已即时注入（/.test(logs), '即时挂成功要留一行「嘱咐已即时注入（<cwd>）」')
  assert.equal(/already registered/.test(logs), false, '两处共用已挂集合 ⇒ 不许刷 already registered')
}

console.log(JSON.stringify({ ok: true, ...out }))
process.exit(0)
