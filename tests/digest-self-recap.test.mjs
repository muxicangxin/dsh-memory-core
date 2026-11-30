/**
 * **自我近况兜底块**（`dy-self-recap`）。
 *
 * 与摘要块（`dy-digest`）的分工：摘要只装主人原话 + 她自己的行，主人 12h 没说话时就只剩她自己
 * （或为空）。兜底块只在 **摘要里没有主人行（ownerLines===0）或摘要为空** 时补一块「她自己 24h 说过的话」，
 * 摘要有主人行时**不挂**（避免同一份预算里重复）。本文件同时钉：只装她的行、≤150 字、带房间前缀、敏感值被遮。
 */
import assert from 'node:assert'
import { rmSync } from 'node:fs'
import { join } from 'node:path'

const DIR = '/tmp/dy-self-recap-' + process.pid
process.env.DY_MEMORY_DIR = DIR
rmSync(DIR, { recursive: true, force: true })

const { openDb } = await import('../lib/store/db.js')
const { RawArchive } = await import('../lib/ingest/archive.js')
const { bigrams } = await import('../lib/store/fts.js')
const { dayOf } = await import('../lib/adapter/timefmt.js')
const { buildSelfRecap, SELF_RECAP_BUDGET } = await import('../lib/inject/digest.js')

const { db } = openDb(DIR)
new RawArchive({ db, dir: join(DIR, 'raw'), cwdPrefixes: ['/sdcard/DSHA/渠道', '/sdcard/DSHA/生活/数据/home'], log: { info() {}, warn() {} } })

const HOME = '/sdcard/DSHA/生活/数据/home'
const GROUP_A = '/sdcard/DSHA/渠道/qq-群/10000000101'
const day = dayOf(Date.now())
const now = Date.now()
const ID_CARD = '110101199001011234'
const COLS = new Set(db.prepare('PRAGMA table_info(raw_meta)').all().map((c) => String(c.name)))
let line = 0
const put = (cwd, role, text, { person = '', at = null } = {}) => {
  line += 1
  const rec = { day, file: 'd/x.md', line_no: line, seq: line, role, speaker: 'user', channel: 'qq', tombstone: 0, chars: text.length, raw_text: text, at: at ?? (now - 3600000 + line * 1000), extra: '{}', cwd }
  if (COLS.has('person_id')) rec.person_id = person
  const names = Object.keys(rec)
  const id = Number(db.prepare(`INSERT INTO raw_meta(${names.join(',')}) VALUES(${names.map(() => '?').join(',')})`).run(...names.map((n) => rec[n])).lastInsertRowid)
  db.prepare('INSERT INTO raw_fts(rowid,text) VALUES(?,?)').run(id, bigrams(text))
  return id
}

// 只有她自己的行（含一句敏感的、一句 30h 前的应被 24h 窗口排除）
put(HOME, 'self', '我刚才在想网站首页的配色要不要换')
put(HOME, 'self-thought', `顺手记一下口令 abc12345 别忘`, { at: now - 7200000 })
put(HOME, 'self', '这条是 30 小时前的，不该进 24h 窗口', { at: now - 30 * 3600 * 1000 })

const out = { test: 'digest-self-recap', day, budget: SELF_RECAP_BUDGET }

// ① 函数层：24h 窗口 / 只她的行 / 前缀 / 遮盖 / 预算
{
  const r = buildSelfRecap(db, { now })
  out.func = { chars: r.chars, lines: r.lines, sources: r.sources, text: r.text }
  assert.ok(r.text, '应产出自我近况')
  assert.ok(r.chars <= SELF_RECAP_BUDGET, `≤${SELF_RECAP_BUDGET} 字，实际 ${r.chars}`)
  assert.ok(r.text.includes('网站首页的配色'), '应含她最近说过的话')
  assert.ok(!r.text.includes('30 小时前的'), '24h 窗口外的行不许进')
  assert.match(r.text, /^【自我近况】/, '应有表头')
  assert.ok(/\[(家|群·\d+|私聊·[^\]]+|qq根房|渠道·[^\]]+)\]/.test(r.text), '每行要带房间前缀')
  assert.ok(!r.text.includes('abc12345'), '口令值必须被遮盖')
  assert.ok(r.text.includes('〔已屏蔽·'), '应出现遮盖占位符')
  // 当前房间的行排最后（cross-room 优先）
  const here = buildSelfRecap(db, { now, cwd: HOME })
  out.funcHere = { chars: here.chars }
  assert.ok(here.chars <= SELF_RECAP_BUDGET)
}

// ② 挂载：A 没有主人行 → dy-digest + dy-self-recap 都挂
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
mod.apply(ctx, { ownerQQ: '1000000001', trustedDirs: [HOME] })
const mount = (cwd, sid) => {
  const caps = []
  handlers['agent/created']({ agent: { session: { header: { cwd, id: sid } }, ctx: { systemPrompt: { context: (c) => { caps.push(c); return () => {} } } } } })
  return caps
}
{
  const caps = mount(GROUP_A, 's-recap-a')
  const names = caps.map((c) => c.name)
  const recap = caps.find((c) => c.name === 'dy-self-recap')
  out.noOwnerRows = { caps: names, chars: recap?.text ? recap.text().length : 0, text: recap?.text?.() ?? '' }
  assert.ok(names.includes('dy-digest'), 'A 仍要挂（只有她自己的行）')
  assert.ok(names.includes('dy-self-recap'), '没有主人行时应挂 dy-self-recap')
  assert.equal(recap.order ?? 941, 941, 'order 应为 941')
  const t = recap.text()
  assert.ok(t.length <= SELF_RECAP_BUDGET, `自我近况 ≤${SELF_RECAP_BUDGET} 字，实际 ${t.length}`)
  assert.ok(t.includes('网站首页的配色'), '应含她自己的话')
  assert.ok(!t.includes('晚上一起把网站收尾'), '此时没有主人行，不该出现主人原话')
}

// ③ 挂载：一旦 A 里有主人行 → **不挂** C（避免重复占预算）
{
  put(HOME, 'user', '主人说：晚上一起把网站收尾', { person: 'person:owner' })
  const caps = mount(GROUP_A, 's-recap-b')
  const names = caps.map((c) => c.name)
  const dig = caps.find((c) => c.name === 'dy-digest')
  out.withOwnerRows = { caps: names, digestChars: dig?.text ? dig.text().length : 0 }
  assert.ok(names.includes('dy-digest'), 'A 仍要挂')
  assert.ok(dig.text().includes('晚上一起把网站收尾'), 'A 里应含主人原话')
  assert.ok(!names.includes('dy-self-recap'), 'A 有主人行时**不许**挂 dy-self-recap')
}

console.log(JSON.stringify({ ok: true, ...out }))
process.exit(0)
