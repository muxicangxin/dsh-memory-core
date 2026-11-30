/**
 * 契约 §12.3a：owner 级房间（家 / **主人自己的私聊房**）只对 owner 会话可读。
 *
 * 本测试专门钉**生产配置形态**：memory-core 的生产 profile **没有配 `ownerQQ` / `ownerPrivateDir`**，
 * 主人身份只存在于 `contact_bindings`（`person_id='person:owner'`）里。所以：
 *   - `mod.apply(ctx, { trustedDirs: [家, /sdcard/DSHA/渠道/qq] })`，**不传 ownerQQ**；
 *   - 夹具里插一条 `contact_bindings(channel='qq', external_id=<ownerQQ>, person_id='person:owner')`；
 *   - 断言三个检索工具在 qq 群房 / qq 他人私聊房**都读不到**主人私聊房（老布局 `QQ会话/私聊_` 与新布局
 *     `qq-私聊/` 两处都钉），而 home 房（owner）仍能读到。
 *
 * 这条缺口上一轮被探针夹具掩盖过：只测「传了 ownerQQ」的配置时，绕过排除清单的那条路径永远跑不到。
 * 反向控制：本文件放回未做数据驱动的树 → 必红。
 */
import assert from 'node:assert'
import { rmSync } from 'node:fs'
import { join } from 'node:path'

const DIR = '/tmp/dy-owner-room-binding-' + process.pid
process.env.DY_MEMORY_DIR = DIR
rmSync(DIR, { recursive: true, force: true })

const { openDb } = await import('../lib/store/db.js')
const { RawArchive } = await import('../lib/ingest/archive.js')
const { bigrams } = await import('../lib/store/fts.js')
const { dayOf } = await import('../lib/adapter/timefmt.js')

const { db } = openDb(DIR)
new RawArchive({
  db,
  dir: join(DIR, 'raw'),
  cwdPrefixes: ['/sdcard/DSHA/渠道', '/root/qq-agent/QQ会话', '/sdcard/DSHA/生活/数据/home'],
  log: { info() {}, warn() {} },
})

const OWNER_QQ = '1000000001'      // 生产实测口径：只存在于 bindings，不来自配置
const OTHER_QQ = '9100000001'
const HOME = '/sdcard/DSHA/生活/数据/home'
const QQ_ROOT = '/sdcard/DSHA/渠道/qq'
const GROUP_A = '/sdcard/DSHA/渠道/qq-群/10000000101'
const GROUP_B = '/sdcard/DSHA/渠道/qq-群/900000003'
const PRIVATE_OTHER = `/sdcard/DSHA/渠道/qq-私聊/${OTHER_QQ}`
const OWNER_PRIV_LEGACY = `/root/qq-agent/QQ会话/私聊_${OWNER_QQ}`
const OWNER_PRIV_NEW = `/sdcard/DSHA/渠道/qq-私聊/${OWNER_QQ}`
const day = dayOf(Date.now())

const COLS = new Set(db.prepare('PRAGMA table_info(raw_meta)').all().map((c) => String(c.name)))
const base = Date.now() - 60000
let line = 0
const put = (cwd, text, { person = '', at = null, file = 'd/room.md' } = {}) => {
  line += 1
  const rec = { day, file, line_no: line, seq: line, role: 'user', speaker: 'user', channel: 'qq', tombstone: 0, chars: text.length, raw_text: text, at: at ?? (base + line * 1000), extra: '{}', cwd }
  if (COLS.has('person_id')) rec.person_id = person
  if (COLS.has('thread_id')) rec.thread_id = ''
  if (COLS.has('speaker_id')) rec.speaker_id = ''
  const names = Object.keys(rec)
  const id = Number(db.prepare(`INSERT INTO raw_meta(${names.join(',')}) VALUES(${names.map(() => '?').join(',')})`).run(...names.map((n) => rec[n])).lastInsertRowid)
  db.prepare('INSERT INTO raw_fts(rowid,text) VALUES(?,?)').run(id, bigrams(text))
  return id
}

// 房型锚点（2 字唯一 bigram）：定向查询用它证明"某工具能不能读到这个房间"
const ANCHOR = { home: '家锚', groupA: '甲锚', groupB: '乙锚', qqRoot: '丙锚', privOther: '丁锚', ownerPrivLegacy: '戊锚', ownerPrivNew: '己锚' }

// home 4 条（时间最新，顺带钉「先取后筛」）
for (let i = 1; i <= 4; i++) put(HOME, `家里独有第${i}句 看海 ${ANCHOR.home}`, { person: 'person:owner', at: base + 500000 + i * 1000, file: 'd/home.md' })
put(GROUP_A, `群A独有第1句 看海 ${ANCHOR.groupA}`, { person: 'person:contact:qq:group:10000000101', file: 'd/group-a.md' })
put(GROUP_B, `群B独有第1句 看海 ${ANCHOR.groupB}`, { person: 'person:contact:qq:group:900000003', file: 'd/group-b.md' })
put(QQ_ROOT, `根房独有第1句 看海 ${ANCHOR.qqRoot}`, { file: 'd/qq-root.md' })
put(PRIVATE_OTHER, `他人私聊独有第1句 看海 ${ANCHOR.privOther}`, { person: `person:contact:qq:${OTHER_QQ}`, file: 'd/private-other.md' })
put(OWNER_PRIV_LEGACY, `主人私聊房独有第1句 看海 ${ANCHOR.ownerPrivLegacy}`, { person: 'person:owner', file: 'd/owner-priv.md' })
put(OWNER_PRIV_NEW, `主人新房独有第1句 看海 ${ANCHOR.ownerPrivNew}`, { person: 'person:owner', file: 'd/owner-priv-new.md' })

// ── 生产形态：只给 trustedDirs，**不给 ownerQQ / ownerPrivateDir** ──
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
// 本文件钉的是「频道内共享」档（回退档）的 owner 级房间排除；严格全局档见 tests/share-global.test.mjs。
mod.apply(ctx, { trustedDirs: [HOME, '/sdcard/DSHA/渠道/qq'], share: { mode: 'channel' } })

// 主人身份只从数据来：contact_bindings 里那一条（生产实测 contact:owner / qq / <ownerQQ>）
const cols = new Set(db.prepare('PRAGMA table_info(contact_bindings)').all().map((c) => String(c.name)))
assert.ok(cols.has('person_id'), 'contact_bindings 必须有 person_id 列（ensurePersonSchema 迁移）')
db.prepare('INSERT INTO contact_bindings(contact_id,channel,account_id,external_id,alias,is_primary,created_at,person_id) VALUES(?,?,?,?,?,?,?,?)')
  .run('contact:owner', 'qq', '', OWNER_QQ, '主人', 1, Date.now(), 'person:owner')

const call = (name, args, { cwd, id }) => registered[name]
  .execute(args, { agent: { session: { header: { cwd, id } } } })
  .then((r) => JSON.parse(r.detail))
const textOf = (r) => (typeof r?.text === 'string' && r.text)
  ? r.text
  : (r?.items ?? []).map((i) => `${i.source ?? ''} ${i.snippet ?? ''}`).join('\n')
const TOOLS = ['dy_archive_read', 'dy_memory_quote_search', 'dy_archive_research']
const run = async (tool, { cwd, id }, { round = 'wide' } = {}) => {
  let r
  if (tool === 'dy_archive_read') r = await call(tool, { limit: 200 }, { cwd, id })
  else if (tool === 'dy_memory_quote_search') r = await call(tool, { query: round === 'wide' ? '看海' : round, limit: 10 }, { cwd, id })
  else r = await call(tool, { question: round === 'wide' ? '看海' : round, limit: 20000 }, { cwd, id })
  return { r, text: textOf(r) }
}

const out = { config: 'production-shape（无 ownerQQ，owner 身份来自 contact_bindings）', tools: {} }

// ① qq 群房：三工具都读不到主人私聊房（老布局 + 新布局）
{
  const s = { cwd: GROUP_A, id: 'sess-group-a' }
  for (const tool of TOOLS) {
    const { r, text } = await run(tool, s)
    out.tools[`group/${tool}`] = { count: r.count, blocked: r.scopeBlocked ?? null, ownerPriv: text.includes('主人私聊房独有'), ownerPrivNew: text.includes('主人新房独有') }
    assert.ok(!text.includes('主人私聊房独有'), `qq群房 / ${tool}：读到了主人私聊房（老布局 QQ会话/私聊_<号>）`)
    assert.ok(!text.includes('主人新房独有'), `qq群房 / ${tool}：读到了主人私聊房（新布局 qq-私聊/<号>）`)
    assert.ok(!text.includes(`[私聊·${OWNER_QQ}]`), `qq群房 / ${tool}：来源前缀里出现了主人私聊房`)
    // 不能因为剔 owner 房就把整个 QQ会话 目录关掉：他人私聊仍要可读
    // （quote_search 的输出是打分裁剪后的 top-N，reachability 用下面的定向锚点查证明）
    if (tool !== 'dy_memory_quote_search') assert.ok(text.includes('他人私聊独有'), `qq群房 / ${tool}：他人私聊房必须仍可读到`)
  }
  // 定向查询：主人私聊房的两个锚点，quote_search 一条都不许命中
  for (const anchor of [ANCHOR.ownerPrivLegacy, ANCHOR.ownerPrivNew]) {
    const r = await call('dy_memory_quote_search', { query: anchor, limit: 10 }, s)
    assert.equal((r.items ?? []).length, 0, `qq群房：quote_search 不许命中主人私聊房（query="${anchor}"）`)
  }
  // 反向护栏：他人私聊房仍可命中（只是剔掉主人自己的房间，不是把 QQ会话 整目录关掉）
  {
    const r = await call('dy_memory_quote_search', { query: ANCHOR.privOther, limit: 10 }, s)
    const items = r.items ?? []
    assert.ok(items.length > 0, 'qq群房：quote_search 仍应命中他人私聊房')
    assert.ok(items.every((i) => i.source === `[私聊·${OTHER_QQ}]`), `qq群房：定向锚点只应命中他人私聊房，实际 ${JSON.stringify(items.map((i) => i.source))}`)
  }
}

// ② qq 他人私聊房：同一份边界
{
  const s = { cwd: PRIVATE_OTHER, id: 'sess-private-other' }
  for (const tool of TOOLS) {
    const { r, text } = await run(tool, s)
    out.tools[`private/${tool}`] = { count: r.count, blocked: r.scopeBlocked ?? null, ownerPriv: text.includes('主人私聊房独有'), ownerPrivNew: text.includes('主人新房独有') }
    assert.ok(!text.includes('主人私聊房独有'), `qq他人私聊房 / ${tool}：读到了主人私聊房（老布局）`)
    assert.ok(!text.includes('主人新房独有'), `qq他人私聊房 / ${tool}：读到了主人私聊房（新布局）`)
    if (tool !== 'dy_memory_quote_search') assert.ok(text.includes('群A独有'), `qq他人私聊房 / ${tool}：本频道跨房仍需可读`)
  }
  {
    const r = await call('dy_memory_quote_search', { query: ANCHOR.groupA, limit: 10 }, s)
    assert.ok((r.items ?? []).length > 0, 'qq他人私聊房 / dy_memory_quote_search：本频道跨房仍应命中群A')
  }
}

// ③ home 房（owner，靠 trustedDirs 判成 owner）：全库仍然可读（含主人私聊房）
{
  const s = { cwd: HOME, id: 'sess-home' }
  const { r, text } = await run('dy_archive_read', s)
  out.home = { count: r.count, ownerPriv: text.includes('主人私聊房独有'), ownerPrivNew: text.includes('主人新房独有') }
  assert.equal(r.scopeBlocked, undefined, 'home 房不应被拦')
  assert.ok(text.includes('主人私聊房独有'), 'home（owner）应读到主人私聊房（老布局）')
  assert.ok(text.includes('主人新房独有'), 'home（owner）应读到主人私聊房（新布局）')
  assert.ok(text.includes('家里独有'), 'home 应读到自家原话')
}

console.log(JSON.stringify({ ok: true, test: 'archive-owner-room-binding', day, ...out }))
process.exit(0)
