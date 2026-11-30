/**
 * 契约 §12.3a / §12.4-5 / §12.4-6：**三个检索工具在同一份频道边界下工作**。
 *
 * 本测试钉六件事（全部走**工具层**，不只测函数）：
 *   ① qq 群房 / qq 他人私聊房：`dy_archive_read` / `dy_memory_quote_search` / `dy_archive_research`
 *      **各自**都读不到 home、读不到其它频道、读不到 owner 级房间；都能读到本频道跨房内容
 *      （群A / 群B / qq 根房 / 他人私聊）；
 *   ② owner 级房间只对 owner 会话可读：非 owner 会话三个工具都读不到 `私聊_<ownerQQ>`
 *      （老布局 `QQ会话/私聊_` 与新布局 `qq-私聊/` 两处都钉），但**仍能**读到 `私聊_<别人>`；
 *   ③ 抖音房 / 邮件房：三个工具都读不到 home / qq 房 / 主人私聊房；能读到自己频道；
 *   ④ owner（家）：三个工具都能读到全库（含 home / owner 私聊房 / 抖音 / 邮件）；
 *   ⑤ 空 cwd / 工具会话：三个工具都整条拦（scopeBlocked）；
 *   ⑥ 过滤必须在 SQL 里（§12.4-6）：夹具把 home 做成「命中占多数且时间最新」，
 *      `limit` 很小时如果实现是「先取 N 行再在 JS 里筛」，群房会直接 0 条 —— 这里断非 0。
 *   另：`dy_archive_read` 内嵌的【工具概述】不得把别的房间的工具调用原文带给外部房。
 *
 * 反向控制：本文件放回改前树（未含本次边界改动的树）必须红。
 */
import assert from 'node:assert'
import { rmSync } from 'node:fs'
import { join } from 'node:path'

const DIR = '/tmp/dy-channel-scope-' + process.pid
process.env.DY_MEMORY_DIR = DIR
rmSync(DIR, { recursive: true, force: true })

const { openDb } = await import('../lib/store/db.js')
const { RawArchive } = await import('../lib/ingest/archive.js')
const { readArchive } = await import('../lib/archive/tools.js')
const { bigrams } = await import('../lib/store/fts.js')
const { dayOf } = await import('../lib/adapter/timefmt.js')

const { db } = openDb(DIR)
new RawArchive({
  db,
  dir: join(DIR, 'raw'),
  cwdPrefixes: ['/sdcard/DSHA/渠道', '/root/qq-agent/QQ会话', '/sdcard/DSHA/生活/数据/home'],
  log: { info() {}, warn() {} },
})

const OWNER_QQ = '1000000001'
const OTHER_QQ = '9100000001'
const ownerDir = `/root/qq-agent/QQ会话/私聊_${OWNER_QQ}`
const HOME = '/sdcard/DSHA/生活/数据/home'
const QQ_ROOT = '/sdcard/DSHA/渠道/qq'
const GROUP_A = '/sdcard/DSHA/渠道/qq-群/10000000101'
const GROUP_B = '/sdcard/DSHA/渠道/qq-群/900000003'
const PRIVATE_OTHER = `/sdcard/DSHA/渠道/qq-私聊/${OTHER_QQ}`
const OWNER_PRIV_LEGACY = `/root/qq-agent/QQ会话/私聊_${OWNER_QQ}`
const OWNER_PRIV_NEW = `/sdcard/DSHA/渠道/qq-私聊/${OWNER_QQ}`
const DOUYIN = '/sdcard/DSHA/渠道/douyin/9200000001'
const EMAIL = '/sdcard/DSHA/渠道/email'
const day = dayOf(Date.now())

// 列可能随迁移增减：按实际存在的列插
const COLS = new Set(db.prepare('PRAGMA table_info(raw_meta)').all().map((c) => String(c.name)))
const base = Date.now() - 60000
let line = 0
let clock = 0
/**
 * 插一行。`channel` 一律写死 'qq' —— 生产上 `lib/ingest/archive.js` 的 `channelOf = () => 'qq'`
 * 恒为 'qq'，所以边界**绝不能**靠这一列判（本夹具就是拿它来钉这件事）。
 */
const put = (cwd, text, { role = 'user', person = '', at = null, file = 'd/room.md' } = {}) => {
  line += 1
  clock += 1
  const ts = at ?? (base + clock * 1000)
  const rec = { day, file, line_no: line, seq: line, role, speaker: role === 'user' ? 'user' : '', channel: 'qq', tombstone: 0, chars: text.length, raw_text: text, at: ts, extra: '{}', cwd }
  if (COLS.has('person_id')) rec.person_id = person
  if (COLS.has('thread_id')) rec.thread_id = ''
  if (COLS.has('speaker_id')) rec.speaker_id = ''
  const names = Object.keys(rec)
  const id = Number(db.prepare(`INSERT INTO raw_meta(${names.join(',')}) VALUES(${names.map(() => '?').join(',')})`).run(...names.map((n) => rec[n])).lastInsertRowid)
  // FTS 索引与生产一致（`lib/store/fts.js:indexTexts` 存的是 bigrams），否则中文查询只能命中整词
  db.prepare('INSERT INTO raw_fts(rowid,text) VALUES(?,?)').run(id, bigrams(text))
  return id
}

// 房型锚点（2 字 bigram，FTS 里唯一）：定向查询用它证明「这个工具能读到这个房间」，
// 不靠打分排序（`raw.search` 的 score 是位次分，跨房查询会把尾部房间挤掉）
const ANCHOR = {
  home: '家锚', groupA: '甲锚', groupB: '乙锚', qqRoot: '丙锚', privOther: '丁锚',
  ownerPrivLegacy: '戊锚', ownerPrivNew: '己锚', douyin: '庚锚', email: '辛锚',
}

// ── 夹具 ──────────────────────────────────────────────────────────────
// home 12 条：**时间最新**（`ORDER BY at DESC` 会先取到它们）——用于钉「过滤在 SQL 里」。
const homeAt0 = base + 500000
for (let i = 1; i <= 12; i++) put(HOME, `家里独有第${i}句 看海 ${ANCHOR.home}`, { person: 'person:owner', at: homeAt0 + i * 1000, file: 'd/home.md' })

// qq 频道跨房（8 条）：群A 2 / 群B 2 / qq 根房 2 / 他人私聊 2
put(GROUP_A, `群A独有第1句 看海 ${ANCHOR.groupA}`, { person: 'person:contact:qq:group:10000000101', file: 'd/group-a.md' })
put(GROUP_A, `群A独有第2句 看海 ${ANCHOR.groupA}`, { person: 'person:contact:qq:group:10000000101', file: 'd/group-a.md' })
put(GROUP_B, `群B独有第1句 看海 ${ANCHOR.groupB}`, { person: 'person:contact:qq:group:900000003', file: 'd/group-b.md' })
put(GROUP_B, `群B独有第2句 看海 ${ANCHOR.groupB}`, { person: 'person:contact:qq:group:900000003', file: 'd/group-b.md' })
put(QQ_ROOT, `根房独有第1句 看海 ${ANCHOR.qqRoot}`, { file: 'd/qq-root.md' })
put(QQ_ROOT, `根房独有第2句 看海 ${ANCHOR.qqRoot}`, { file: 'd/qq-root.md' })
put(PRIVATE_OTHER, `他人私聊独有第1句 看海 ${ANCHOR.privOther}`, { person: `person:contact:qq:${OTHER_QQ}`, file: 'd/private-other.md' })
put(PRIVATE_OTHER, `他人私聊独有第2句 看海 ${ANCHOR.privOther}`, { person: `person:contact:qq:${OTHER_QQ}`, file: 'd/private-other.md' })

// 生产主流形态：群 cwd + **person_id 为空**（实测 2992 行；带 pid 的只有 366 行）。
// 来源前缀必须归一成 `[群·<纯群号>]`，不许出现 `[群·qq:<群号>]`。
put(GROUP_A, '群A空pid群友句 看海 甲锚', { person: '', file: 'd/group-a-nopid.md' })
put('/root/qq-agent/QQ会话/群_900000003', '老布局空pid群友句 看海 乙锚', { person: '', file: 'd/group-b-legacy.md' })

// owner 级房间（4 条）：老布局 + 新布局各 2 条，非 owner 会话一条都不许读到
put(OWNER_PRIV_LEGACY, `主人私聊房独有第1句 看海 ${ANCHOR.ownerPrivLegacy}`, { person: 'person:owner', file: 'd/owner-priv.md' })
put(OWNER_PRIV_LEGACY, `主人私聊房独有第2句 看海 ${ANCHOR.ownerPrivLegacy}`, { person: 'person:owner', file: 'd/owner-priv.md' })
put(OWNER_PRIV_NEW, `主人新房独有第1句 看海 ${ANCHOR.ownerPrivNew}`, { person: 'person:owner', file: 'd/owner-priv-new.md' })
put(OWNER_PRIV_NEW, `主人新房独有第2句 看海 ${ANCHOR.ownerPrivNew}`, { person: 'person:owner', file: 'd/owner-priv-new.md' })

// 其它频道（4 条）
put(DOUYIN, `抖音独有第1句 看海 ${ANCHOR.douyin}`, { file: 'd/douyin.md' })
put(DOUYIN, `抖音独有第2句 看海 ${ANCHOR.douyin}`, { file: 'd/douyin.md' })
put(EMAIL, `邮件独有第1句 看海 ${ANCHOR.email}`, { file: 'd/email.md' })
put(EMAIL, `邮件独有第2句 看海 ${ANCHOR.email}`, { file: 'd/email.md' })

// 工具调用原文（role='具'）：外部房不许在【工具概述】里看到别房间的工具参数
put(HOME, 'dy_memory_archive_read {"query":"家里秘密"}', { role: '具', at: base + 900000, file: 'd/home.md' })
put(DOUYIN, 'dy_memory_archive_read {"query":"抖音秘密"}', { role: '具', at: base + 900500, file: 'd/douyin.md' })
put(PRIVATE_OTHER, 'dy_memory_archive_read {"query":"私聊秘密"}', { role: '具', at: base + 901000, file: 'd/private-other.md' })

// ── 工具层驱动（与其它工具层测试同一套 ctx 形状） ──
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
// 本文件钉的是「频道内共享」档（回退档）：显式把 share.mode 钉成 channel，
// 严格全局档（默认）的正面断言在 tests/share-global.test.mjs。
mod.apply(ctx, { ownerQQ: OWNER_QQ, share: { mode: 'channel' } })
const call = (name, args, { cwd, id }) => registered[name]
  .execute(args, { agent: { session: { header: { cwd, id } } } })
  .then((r) => JSON.parse(r.detail))

const TOOLS = ['dy_archive_read', 'dy_memory_quote_search', 'dy_archive_research']
/** 一次调用 → 渲染文本（read/research 用 text，quote 用 items 的 source+snippet） */
const run = async (tool, { cwd, id }, { round = 'wide', limit = 200 } = {}) => {
  let r
  if (tool === 'dy_archive_read') r = await call(tool, { limit }, { cwd, id })
  else if (tool === 'dy_memory_quote_search') r = await call(tool, { query: round === 'wide' ? '看海' : round, limit: 10 }, { cwd, id })
  else r = await call(tool, { question: round === 'wide' ? '看海' : round, limit: 20000 }, { cwd, id })
  return { r, text: textOf(r) }
}
const textOf = (r) => {
  if (typeof r?.text === 'string' && r.text) return r.text
  return (r?.items ?? []).map((i) => `${i.source ?? ''} ${i.snippet ?? ''}`).join('\n')
}
const SOURCE_RE = /\[(家|群·\d+|qq根房|私聊·\d+|渠道·[^\]]+)\]/g
const srcsOf = (text) => [...new Set(text.match(SOURCE_RE) ?? [])]

const out = {}
const FORBIDDEN_QQ = ['家里独有', '主人私聊房独有', '主人新房独有', '抖音独有', '邮件独有']
const HOME_AND_OWNER_PRIV = ['家里独有', '主人私聊房独有', '主人新房独有']

/** 三个工具都读不到这些标记（缺一不可） */
const assertNoneInAll = (session, texts, marks) => {
  for (const tool of TOOLS) {
    for (const m of marks) assert.ok(!texts[tool].includes(m), `${session} / ${tool}：不许读到「${m}」`)
  }
}
/** 指定工具读到某个标记 */
const assertSeen = (session, tool, text, mark) => assert.ok(text.includes(mark), `${session} / ${tool}：应读到「${mark}」`)

// ① qq 群房
{
  const s = { cwd: GROUP_A, id: 'sess-group-a' }
  const texts = {}
  for (const tool of TOOLS) texts[tool] = (await run(tool, s)).text
  out.group = Object.fromEntries(TOOLS.map((t) => [t, srcsOf(texts[t]).length]))
  assertNoneInAll('qq群房', texts, FORBIDDEN_QQ)
  // 三个工具各自都要能读到本频道跨房内容（逐房型、逐工具，缺一不可）
  for (const tool of TOOLS) {
    for (const mark of ['群B独有', '根房独有']) assertSeen('qq群房', tool, texts[tool], mark)
    // 主人私聊房：剔掉；他人私聊：仍可读 ⇒ 不是把整个 QQ会话 目录关掉
    assert.ok(!texts[tool].includes(`[私聊·${OWNER_QQ}]`), `${tool}：主人私聊房不许出现在来源前缀里`)
    const srcs = srcsOf(texts[tool])
    assert.ok(srcs.length > 0, `${tool}：应带来源前缀（§12.4-1）`)
    for (const x of srcs) assert.ok(/^\[(群·\d+|qq根房|私聊·\d+)\]$/.test(x), `${tool}：来源前缀必须落在 qq 频道内，实际 ${x}`)
  }
  // quote_search 的输出受打分裁剪（返回的是 top-N），所以"某房间可读"用定向量查询单独钉
  for (const [anchor, want] of [[ANCHOR.groupA, '[群·10000000101]'], [ANCHOR.privOther, `[私聊·${OTHER_QQ}]`], [ANCHOR.qqRoot, '[qq根房]']]) {
    const r = await call('dy_memory_quote_search', { query: anchor, limit: 10 }, s)
    const items = r.items ?? []
    assert.ok(items.length > 0, `qq群房 / dy_memory_quote_search：query="${anchor}" 应有命中（§12.4-5）`)
    assert.ok(items.every((i) => String(i.source) === want), `qq群房 / dy_memory_quote_search：query="${anchor}" 只应命中 ${want}，实际 ${JSON.stringify(items.map((i) => i.source))}`)
  }
  // 主人私聊房的两个锚点在群房里都不该被 quote_search 命中
  for (const anchor of [ANCHOR.ownerPrivLegacy, ANCHOR.ownerPrivNew]) {
    const r = await call('dy_memory_quote_search', { query: anchor, limit: 10 }, s)
    assert.equal((r.items ?? []).length, 0, `qq群房：quote_search 不许命中主人私聊房（query="${anchor}"）`)
  }
  // 前缀归一：空 pid 的群行（生产主流形态）也必须渲染成 `[群·<纯群号>]`
  const readText = texts.dy_archive_read
  assert.ok(!readText.includes('[群·qq:'), '群来源前缀不许带 qq: 前缀')
  const noPidLine = readText.split('\n').find((l) => l.includes('群A空pid群友句'))
  assert.ok(noPidLine, '空 pid 的群行必须被读到（生产主流形态）')
  assert.match(noPidLine, /\[群·10000000101\] \[群友\] /, `空 pid 群行前缀/说话人不对：${noPidLine}`)
  const legacyLine = readText.split('\n').find((l) => l.includes('老布局空pid群友句'))
  assert.ok(legacyLine, '老布局群目录（群_<号>）的空 pid 行也必须被读到')
  assert.match(legacyLine, /\[群·900000003\] \[群友\] /, `老布局空 pid 群行前缀不对：${legacyLine}`)
  // 逐行前缀都必须是统一形态（含空 pid 行）
  for (const l of readText.split('\n').filter(Boolean)) {
    if (!/^\d{2}:\d{2}:\d{2} /.test(l)) continue
    assert.match(l, /^\d{2}:\d{2}:\d{2} \[(群·\d+|qq根房|私聊·\d+|家)\] \[[^\]]+\] /, `每行都要带统一来源前缀：${l}`)
  }

  // 【工具概述】群房 raw='none' ⇒ 不该有概述；无论如何不许出现别房间的工具参数
  for (const leak of ['家里秘密', '私聊秘密', '抖音秘密']) assert.ok(!texts.dy_archive_read.includes(leak), `qq群房：不许看到「${leak}」`)
}

// ①b 过滤在 SQL 里（§12.4-6）：home 12 条命中且时间最新，limit 很小时群房仍必须拿到本频道行
{
  const s = { cwd: GROUP_A, id: 'sess-group-a' }
  const r = await call('dy_archive_read', { limit: 5 }, s)
  out.groupSmallLimit = { read: r.count }
  assert.equal(r.count, 5, `limit=5 时必须先按房间过滤再取 5 行（先取后筛会拿到 0 条），实际 ${r.count}`)
  assert.ok(!r.text.includes('家里独有'), 'limit 很小时也不许漏出 home 行')
  const q = await call('dy_memory_quote_search', { query: '看海', limit: 3 }, s)
  out.groupSmallLimit.quote = q.count
  assert.equal(q.count, 3, `quote_search limit=3 同样必须先过滤再取（实际 ${q.count}）`)
  assert.ok((q.items ?? []).every((i) => !String(i.snippet).includes('家里独有')), 'quote_search 小 limit 也不许漏出 home')
}

// ② qq 他人私聊房：与群房同一边界
{
  const s = { cwd: PRIVATE_OTHER, id: 'sess-private-other' }
  const texts = {}
  for (const tool of TOOLS) texts[tool] = (await run(tool, s)).text
  out.privateOther = Object.fromEntries(TOOLS.map((t) => [t, srcsOf(texts[t]).length]))
  assertNoneInAll('qq私聊房', texts, FORBIDDEN_QQ)
  for (const tool of TOOLS) {
    for (const mark of ['群A独有', '群B独有']) assertSeen('qq私聊房', tool, texts[tool], mark)
    assert.ok(!texts[tool].includes(`[私聊·${OWNER_QQ}]`), `${tool}：qq 私聊房也不许读到主人私聊房`)
  }
  // 【工具概述】只能是本房间的工具参数
  assert.ok(texts.dy_archive_read.includes('私聊秘密'), 'qq 私聊房【工具概述】应带本房间的工具参数')
  assert.ok(!texts.dy_archive_read.includes('家里秘密'), 'qq 私聊房【工具概述】不许带 home 的工具参数')
}

// ③ 抖音房：只读自己的频道
{
  const s = { cwd: DOUYIN, id: 'sess-douyin' }
  const texts = {}
  for (const tool of TOOLS) texts[tool] = (await run(tool, s)).text
  out.douyin = Object.fromEntries(TOOLS.map((t) => [t, srcsOf(texts[t])]))
  assertNoneInAll('抖音房', texts, HOME_AND_OWNER_PRIV)
  for (const tool of TOOLS) {
    for (const mark of ['群A独有', '群B独有', '根房独有', '他人私聊独有', '邮件独有']) {
      assert.ok(!texts[tool].includes(mark), `抖音房 / ${tool}：不许读到「${mark}」`)
    }
    assertSeen('抖音房', tool, texts[tool], '抖音独有')
    for (const x of srcsOf(texts[tool])) assert.ok(/^\[渠道·douyin·/.test(x), `抖音房 / ${tool}：来源只能是 douyin，实际 ${x}`)
  }
  // 本包新引入的 P0-A（抖音房与 owner 逐字节相同）不得回退
  const ownerRead = await call('dy_archive_read', { limit: 200 }, { cwd: ownerDir, id: 'sess-owner' })
  assert.notEqual(texts.dy_archive_read, ownerRead.text, '抖音房的输出不得与 owner 全量逐字节相同')
  assert.ok(texts.dy_archive_read.includes('抖音秘密'), '抖音房【工具概述】应带本房间的工具参数')
  assert.ok(!texts.dy_archive_read.includes('家里秘密') && !texts.dy_archive_read.includes('私聊秘密'), '抖音房【工具概述】不许带别房间的工具参数')
}

// ④ 邮件房：只读自己的频道
{
  const s = { cwd: `${EMAIL}/owner@example.com`, id: 'sess-email' }
  const texts = {}
  for (const tool of TOOLS) texts[tool] = (await run(tool, s)).text
  out.email = Object.fromEntries(TOOLS.map((t) => [t, srcsOf(texts[t])]))
  assertNoneInAll('邮件房', texts, HOME_AND_OWNER_PRIV)
  for (const tool of TOOLS) {
    for (const mark of ['群A独有', '抖音独有']) assert.ok(!texts[tool].includes(mark), `邮件房 / ${tool}：不许读到「${mark}」`)
    assertSeen('邮件房', tool, texts[tool], '邮件独有')
  }
}

// ⑤ owner（家）：三个工具都能读到全库
{
  const s = { cwd: ownerDir, id: 'sess-owner' }
  const texts = {}
  for (const tool of TOOLS) texts[tool] = (await run(tool, s)).text
  out.owner = Object.fromEntries(TOOLS.map((t) => [t, srcsOf(texts[t]).length]))
  // read 不裁剪：全库所有房型都要出现
  for (const mark of ['家里独有', '群A独有', '根房独有', '他人私聊独有', '主人私聊房独有', '主人新房独有', '抖音独有', '邮件独有']) {
    assertSeen('owner', 'dy_archive_read', texts.dy_archive_read, mark)
  }
  // quote / research 的输出有打分/预算裁剪，用定向查询证明"能读到"（三个工具都要覆盖到全库）
  const ownerTargets = [[ANCHOR.home, '家里独有'], [ANCHOR.groupA, '群A独有'], [ANCHOR.ownerPrivLegacy, '主人私聊房独有'], [ANCHOR.douyin, '抖音独有'], [ANCHOR.email, '邮件独有']]
  for (const tool of ['dy_memory_quote_search', 'dy_archive_research']) {
    for (const [anchor, mark] of ownerTargets) {
      const { text } = await run(tool, s, { round: anchor })
      assertSeen('owner', tool, text, mark)
    }
  }
  // owner 的 read 必须与「不做任何过滤」的全量读一致（改前 owner 传 cwd='' / channel=''）
  const expect = readArchive(db, { kind: 'dialog', days: 1, limit: 200, cwd: '', channel: '' })
  const rd = await call('dy_archive_read', { limit: 200 }, s)
  assert.equal(rd.count, expect.count, 'owner 行数必须等于全量读')
  // 只比档案行（owner 的 read 末尾还会追加【工具概述】，那一块不属于"行集合"）
  const strip = (t) => t.split('\n').filter((l) => /^\d{2}:\d{2}:\d{2} /.test(l))
    .map((l) => l.replace(/^\d{2}:\d{2}:\d{2} /, '').replace(/\[[^\]]*\]\s*/g, ''))
  assert.deepEqual(strip(rd.text), strip(expect.text), 'owner 行顺序/正文必须与全量读一致（只允许标签差异）')
}

// ⑥ 空 cwd / 工具会话：三个工具都整条拦
{
  for (const cwd of ['', '/tmp/some-tool-session']) {
    const s = { cwd, id: 'sess-nowhere' }
    const key = cwd ? 'toolSession' : 'emptyCwd'
    const res = {}
    for (const tool of TOOLS) {
      const { r } = await run(tool, s)
      res[tool] = { count: r.count, blocked: r.scopeBlocked }
      assert.equal(r.count, 0, `${key} / ${tool}：不许读到行`)
      assert.equal(r.scopeBlocked, true, `${key} / ${tool}：必须 scopeBlocked（§12.3）`)
    }
    out[key] = res
  }
}

console.log(JSON.stringify({ ok: true, test: 'archive-channel-scope', day, ...out }))
process.exit(0)
