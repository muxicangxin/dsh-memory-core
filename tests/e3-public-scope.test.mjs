/**
 * E3 检索收窄（D8=A · D-E3-1=1b · `share.mode:'public'` 默认为生产档）：契约 §12.3a-5。
 *
 * 本文件钉五件事（**工具层为主**，函数层只用来分辨"是哪一段 SQL 在起作用"）：
 *   ① `shareConfig`：默认值是 `'public'`、`'public'` 被认、`'global'`/`'channel'` 仍可用、非法值回落默认；
 *   ② 非 owner（群房 / 他人私聊房）三个工具**都**读不到：主人私聊房里除她自己之外的一切
 *      （主人原话 / 工具结果里夹带原话的行 / `role` 归一失败的行）、第三方私聊房对方的原话、
 *      `cwd` 为空的判不准行（**连她自己的行也不给** —— fail-closed）；
 *   ③ 非 owner **仍能读到**：她自己的话与想法（任何房间）+ 群聊（全部群房）+ 本房间（含对方说的话）；
 *   ④ `hitWindow` 的上下文窗口吃**同一份**白名单：命中是"她在家里想的念头"时，上下文里不许夹带
 *      同一文件、同一房间的**主人原话**（这是"命中在群、上下文夹带家里原话"的同类漏法）；
 *   ⑤ owner 会话**不产生任何行级谓词**（`retrievalGate` 里没有 `rowFilter` 键），三个工具产出与
 *      旧树逐字节相同（对拍脚本见交付报告；本文件只钉"没有谓词 + 结果集合含全部 home 行"）。
 *
 * 反向控制（自造变异树跑本文件，真实失败输出见交付报告 §7）：
 *   RC1 摘掉 `retrievalGate` 的 `rowFilter`、RC2 只接主查询不接 `hitWindow`、
 *   RC3 白名单放宽成 `1=1`、RC4 只给 `readArchive` 接线、`quote_search` 不接。
 */
import assert from 'node:assert'
import { rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const DIR = '/tmp/dy-e3-public-' + process.pid
process.env.DY_MEMORY_DIR = DIR
rmSync(DIR, { recursive: true, force: true })

const { openDb } = await import('../lib/store/db.js')
const { RawArchive } = await import('../lib/ingest/archive.js')
const { bigrams } = await import('../lib/store/fts.js')
const { dayOf } = await import('../lib/adapter/timefmt.js')
const { retrievalGate, scopeForSession, publicRowWhere, SELF_ROLE_VALUES } = await import('../lib/scope.js')
const { shareConfig, SHARE_DEFAULTS, SHARE_MODES } = await import('../lib/config.js')
const { readArchive, searchArchive } = await import('../lib/archive/tools.js')
const { encodeVector } = await import('../lib/store/vector-codec.js')

const { db } = openDb(DIR)
new RawArchive({
  db,
  dir: join(DIR, 'raw'),
  cwdPrefixes: ['/sdcard/DSHA/渠道', '/root/qq-agent/QQ会话', '/sdcard/DSHA/生活/数据/home'],
  log: { info() {}, warn() {} },
})

// ── 合成房间（不写真实 QQ 号 / 群号） ───────────────────────────────
const HOME = '/sdcard/DSHA/生活/数据/home'
const OWNER_PRIV = '/root/qq-agent/QQ会话/私聊_1000000001'
const GROUP_A = '/sdcard/DSHA/渠道/qq-群/800000001'
const GROUP_B = '/sdcard/DSHA/渠道/qq-群/800000002'
const PRIV_A = '/sdcard/DSHA/渠道/qq-私聊/200000001'
const PRIV_B = '/sdcard/DSHA/渠道/qq-私聊/200000002'
const day = dayOf(Date.now())
// 固定时刻：同一份夹具在任意两次运行里产出逐字节相同的输出（owner 对拍要用）
const T0 = Date.parse(`${day}T09:00:00+08:00`)
if (!Number.isFinite(T0)) throw new Error(`day 解析失败：${day}`)

const COLS = new Set(db.prepare('PRAGMA table_info(raw_meta)').all().map((c) => String(c.name)))
let line = 0
const put = (cwd, text, { role = 'user', person = '', file = 'e3/room.md' } = {}) => {
  line += 1
  const rec = {
    day, file, line_no: line, seq: line, role,
    speaker: role === 'user' ? 'user' : '',
    channel: 'qq', tombstone: 0, chars: text.length, raw_text: text,
    at: T0 + line * 1000, extra: '{}', cwd,
  }
  if (COLS.has('person_id')) rec.person_id = person
  if (COLS.has('thread_id')) rec.thread_id = ''
  if (COLS.has('speaker_id')) rec.speaker_id = ''
  const names = Object.keys(rec)
  const id = Number(db.prepare(`INSERT INTO raw_meta(${names.join(',')}) VALUES(${names.map(() => '?').join(',')})`)
    .run(...names.map((n) => rec[n])).lastInsertRowid)
  db.prepare('INSERT INTO raw_fts(rowid,text) VALUES(?,?)').run(id, bigrams(text))
  return id
}

// ── 夹具：每条一个独有锚点，断言用锚点判"读到 / 读不到" ─────────────
// 主人私聊房（home + 主人 QQ 私聊）：除她自己以外的一切都必须收掉
const HOME_OWNER_ROW = put(HOME, '主人家的原话甲 家甲', { person: 'person:owner', file: 'e3/home.md' })
put(HOME, '她在家里说过的话 家乙 自述', { role: 'self', person: 'person:owner', file: 'e3/home.md' })
put(HOME, '她在家里想的念头 家丙 自思', { role: 'self-thought', person: 'person:owner', file: 'e3/home.md' })
// 工具结果里夹带主人原话的行（生产实测 88 行这一族）：role=果，不是对话角色
put(HOME, '果：工具结果里夹带的 家丁 夹带', { role: '果', person: 'person:owner', file: 'e3/home-tool.md' })
put(OWNER_PRIV, '主人私聊房原话 私甲', { person: 'person:owner', file: 'e3/owner-priv.md' })
put(OWNER_PRIV, '她在主人私聊房说的话 私乙', { role: 'self', person: 'person:owner', file: 'e3/owner-priv.md' })
// role 归一失败（生产 2 行 `群友[…]`）也必须收掉
put(OWNER_PRIV, '判不准的一行 私丙', { role: '群友[通道]', person: 'person:owner', file: 'e3/owner-priv-bad.md' })
// 群聊（全部群房可读）
const GROUP_ROW = put(GROUP_A, '群A群友说的 群甲', { person: 'person:contact:qq:group:800000001', file: 'e3/group-a.md' })
put(GROUP_A, '她在群A说的 群甲', { role: 'self', person: 'person:contact:qq:group:800000001', file: 'e3/group-a.md' })
put(GROUP_B, '群B群友说的 群乙', { person: 'person:contact:qq:group:800000002', file: 'e3/group-b.md' })
// 名字长得像群房、但不是群房的目录（白名单是按「群房形态」放行的，边界必须钉住）
put('/sdcard/DSHA/渠道/qq-群备份/900000001', '长得像群房的别处原话 仿房丁', { file: 'e3/fake-group.md' })
// 第三方私聊房 A / B：对方的话只有本房间能读，她自己的话任何房间都能读
put(PRIV_A, '私聊甲对方说的 A甲', { file: 'e3/priv-a.md' })
put(PRIV_A, '她在私聊甲说的 A乙', { role: 'self', file: 'e3/priv-a.md' })
put(PRIV_B, '私聊乙对方说的 B甲', { file: 'e3/priv-b.md' })
put(PRIV_B, '她在私聊乙说的 B乙', { role: 'self', file: 'e3/priv-b.md' })
// 空 cwd（生产 69 行）：房间判不出来 ⇒ 一律不给，连她自己的行也不给
put('', '空房间判不准的原话 空甲', { file: 'e3/empty.md' })
put('', '空房间她自己的话 空乙', { role: 'self', file: 'e3/empty.md' })
// hitWindow 专用：同一文件、同一房间（home）里，她的一句"想" + 主人一句原话 + 她自己一句话
put(HOME, '她在家里想的上下文锚 卷锚', { role: 'self-thought', person: 'person:owner', file: 'e3/home-ctx.md' })
put(HOME, '主人在家的上下文原话 卷锚 不许夹带', { person: 'person:owner', file: 'e3/home-ctx.md' })
put(HOME, '她在家里的上下文话 卷锚', { role: 'self', person: 'person:owner', file: 'e3/home-ctx.md' })

// ── 插件挂载：**默认配置**（不写 share 键）＝ 生产档 ────────────────
const HOME2 = HOME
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
mod.apply(ctx, { ownerQQ: '1000000001' })

const call = (name, args, { cwd, id }) => registered[name]
  .execute(args, { agent: { session: { header: { cwd, id } } } })
  .then((r) => JSON.parse(r.detail))
const textOf = (r) => (typeof r?.text === 'string' && r.text ? r.text : (r?.items ?? []).map((i) => `${i.source ?? ''} ${i.snippet ?? ''}`).join('\n'))
const readWith = (sess, limit = 200) => call('dy_archive_read', { limit }, sess)
const quoteWith = (sess, query) => call('dy_memory_quote_search', { query, limit: 10 }, sess)
const researchWith = (sess, question, limit = 20000) => call('dy_archive_research', { question, limit }, sess)

const out = { test: 'e3-public-scope', day, anchors: {} }

// ── ① shareConfig / 默认档 ───────────────────────────────────────────
{
  out.share = {
    defaults: SHARE_DEFAULTS.mode,
    empty: shareConfig({}).mode,
    modes: SHARE_MODES,
    global: shareConfig({ share: { mode: 'global' } }).mode,
    channel: shareConfig({ share: { mode: 'channel' } }).mode,
    publicSpaced: shareConfig({ share: { mode: ' PUBLIC ' } }).mode,
    bogus: shareConfig({ share: { mode: '乱写' } }).mode,
    notObject: shareConfig({ share: 'public' }).mode,
  }
  assert.equal(SHARE_DEFAULTS.mode, 'public', '默认档必须是 public（D-E3-1=1b）')
  assert.equal(shareConfig({}).mode, 'public', '不写 share 键时默认 public')
  assert.equal(shareConfig({ share: { mode: 'public' } }).mode, 'public', "'public' 必须被认")
  assert.equal(shareConfig({ share: { mode: ' PUBLIC ' } }).mode, 'public', '大小写/空白要归一')
  assert.equal(shareConfig({ share: { mode: 'global' } }).mode, 'global', "'global' 仍是可用回退档")
  assert.equal(shareConfig({ share: { mode: 'channel' } }).mode, 'channel', "'channel' 仍是可用回退档")
  assert.equal(shareConfig({ share: { mode: '乱写' } }).mode, 'public', '非法值回落默认（public）')
  assert.equal(shareConfig({ share: 'public' }).mode, 'public', 'share 不是对象时回落默认')
}

// ── ② 门禁：public 档出谓词、owner 不出、unknown 整条拦 ──────────────
{
  const gs = scopeForSession({ cwd: GROUP_A, sessionId: 'sess-g' })
  const gp = retrievalGate(gs, { mode: 'public', ownerDirs: [OWNER_PRIV] })
  const gg = retrievalGate(gs, { mode: 'global', ownerDirs: [OWNER_PRIV] })
  const gc = retrievalGate(gs, { mode: 'channel', ownerDirs: [OWNER_PRIV] })
  const os = scopeForSession({ cwd: OWNER_PRIV, sessionId: 'sess-o', isOwner: true })
  const op = retrievalGate(os, { mode: 'public', ownerDirs: [OWNER_PRIV] })
  const og = retrievalGate(os, { mode: 'global', ownerDirs: [OWNER_PRIV] })
  const us = scopeForSession({ cwd: '/tmp/some-tool-session', sessionId: 'sess-u' })
  const up = retrievalGate(us, { mode: 'public' })

  out.gate = {
    groupPublic: { allowed: gp.allowed, roots: gp.roots, exclude: gp.exclude, mode: gp.mode, sql: gp.rowFilter?.sql, params: gp.rowFilter?.params },
    groupGlobal: { allowed: gg.allowed, roots: gg.roots, exclude: gg.exclude, hasRowFilter: Object.hasOwn(gg, 'rowFilter') },
    groupChannel: { allowed: gc.allowed, roots: gc.roots?.length ?? null, exclude: gc.exclude, hasRowFilter: Object.hasOwn(gc, 'rowFilter') },
    ownerPublic: op, ownerGlobal: og, unknownPublic: up,
  }
  assert.equal(gp.allowed, true)
  assert.equal(gp.roots, null, 'public 档仍是跨房（roots=null）：收的是行不是房')
  assert.deepEqual(gp.exclude, [], 'public 档不许用 exclude 拼（roots=null 时被短路成 1=1，等于没改）')
  assert.ok(gp.rowFilter && typeof gp.rowFilter.sql === 'string' && gp.rowFilter.sql.length > 0, 'public 档必须给出 rowFilter')
  assert.ok(/cwd <> ''/.test(gp.rowFilter.sql), 'fail-closed：空 cwd 一律不给（谓词里必须有 cwd <> \'\'）')
  assert.ok(/role IN \(\?/.test(gp.rowFilter.sql), '第①条（她自己的话）必须进 SQL')
  assert.ok(/LIKE/.test(gp.rowFilter.sql), '第②条（群房）必须进 SQL')
  assert.ok(gp.rowFilter.params.includes(GROUP_A), '第③条（本房间）必须进 SQL')
  assert.equal(gp.rowFilterM.sql, gp.rowFilterM.sql.replace('cwd', 'cwd'), 'alias 变体存在')
  assert.ok(gp.rowFilterM.sql.includes('m.cwd') && gp.rowFilterM.sql.includes('m.role'), 'searchArchive 的 `m.` 别名变体必须可用')
  assert.deepEqual(gp.rowFilterM.params, gp.rowFilter.params, '两个 alias 变体只差前缀，参数必须一致')
  // owner：不产生任何谓词（逐字节保持老口径）
  assert.equal(op.allowed, true)
  assert.equal(op.roots, null)
  assert.deepEqual(op.exclude, [])
  assert.deepEqual(op.rowFilter, undefined, 'owner 分支不许产生 rowFilter')
  assert.deepEqual(op.rowFilterM, undefined, 'owner 分支不许产生 rowFilterM')
  assert.equal(Object.hasOwn(op, 'rowFilter'), false, 'owner 分支连键都不许有（deepEqual 老形状不变）')
  assert.deepEqual(og, { allowed: true, reason: '', roots: null, exclude: [], mode: 'global' }, 'owner + global 必须还是老形状')
  // 回退档：不产生谓词
  assert.equal(Object.hasOwn(gg, 'rowFilter'), false, 'global 档不许产生谓词（回退档行为一字不变）')
  assert.equal(Object.hasOwn(gc, 'rowFilter'), false, 'channel 档不许产生谓词')
  // unknown：整条拦
  assert.equal(up.allowed, false)
  assert.equal(up.reason, 'E_SCOPE_RAW')
  // 函数层：空 cwd 的 scope 不给本房间子句，但仍然被 cwd <> '' 挡住
  const emptyScope = { level: 'external', cwd: '', channel: 'qq' }
  const ew = publicRowWhere(emptyScope, { ownerDirs: [OWNER_PRIV] })
  out.gate.emptyScopeSql = ew.sql
  assert.ok(!/cwd = \?/.test(ew.sql), '本房间为空时不许拼 `cwd = ?`（会把空 cwd 行全放出来）')
  // 自己的话取值必须与 roles.js 的语义角色一致（多一个值＝多放一类行）
  assert.deepEqual([...SELF_ROLE_VALUES].sort(), ['self', 'self-thought', '她', '想', '汐', '汐·想'].sort())
  // 静态接线闸：**每个** `retrievalGate(scope, …)` 调用点都必须显式传 mode（函数默认值仍是 global，靠这里兜）。
  // 旧写法 `assert.equal(modePasses.length, 3)` 把「三个检索工具」写死了：P1-D 在 `dy_memory_recall`
  // 的原句召回前补了第 4 个同形调用点（RT-65 C2：原句召回也要吃同一份行级白名单），旧锁当场红，
  // 而它要防的「漏传 mode」并没有发生。改成意图式：**保底 ≥3 + 逐个必须带 mode**（白名单 0 条），
  // 这样以后新增的调用点也被管住，比原来更严。
  const src = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
  const gateCalls = src.match(/retrievalGate\(scope, \{[^}]*\}\)/g) ?? []
  out.gate.modePasses = gateCalls.length
  assert.ok(gateCalls.length >= 3, `retrievalGate(scope, …) 调用点不得少于 3 个（实际 ${gateCalls.length}）`)
  for (const call of gateCalls) {
    assert.match(call, /mode: SHARE\.mode/, `每个 retrievalGate 调用点都必须显式传 mode: SHARE.mode，违规：${call}`)
  }
  // 行级白名单落点同理：**每个**消费 gate 的落点都必须真的把它传下去（`m.` 别名形态与裸列形态各一类），
  // 且只能来自 `retrievalGate` 的产物（不许调用点自拼白名单）。旧写法写死 1 / 2 个，新落点一出现就红；
  // 现在保底 + 逐个校验，落点变多不会误红，落点消失或改接自拼白名单仍会红。
  const rowFilterM = src.match(/rowFilter: \w+\.rowFilterM\b/g) ?? []
  const rowFilterBare = src.match(/rowFilter: \w+\.rowFilter\b/g) ?? []
  out.gate.rowFilterPasses = { alias: rowFilterM.length, bare: rowFilterBare.length }
  assert.ok(rowFilterM.length >= 1, `quote_search 必须接 \`m.\` 别名形态（实际 ${rowFilterM.length}）`)
  assert.ok(rowFilterBare.length >= 2, `readArchive + searchArchive 必须接裸列形态（实际 ${rowFilterBare.length}）`)
  const gateVars = new Set([...src.matchAll(/const (\w+) = retrievalGate\(scope,/g)].map((x) => x[1]))
  for (const m of src.matchAll(/rowFilter: (\w+)\.(rowFilterM?)\b/g)) {
    assert.ok(gateVars.has(m[1]), `rowFilter 只能来自 retrievalGate 的产物（不许调用点自拼白名单），违规：rowFilter: ${m[1]}.${m[2]}`)
  }
}

// ── ③ 群房：三个工具都读不到主人私聊房 / 他人私聊房的原话 ────────────
{
  const s = { cwd: GROUP_A, id: 'sess-group' }
  const read = (await readWith(s)).text
  const quoteDenied = {}
  for (const anchor of ['家甲', '私甲', '私丙', 'A甲', 'B甲', '空甲', '空乙', '仿房丁']) {
    quoteDenied[anchor] = (await quoteWith(s, anchor)).count
    assert.equal(quoteDenied[anchor], 0, `群房 / quote_search：不许读到 ${anchor}`)
    assert.ok(!read.includes(anchor), `群房 / archive_read：不许读到 ${anchor}`)
    const rr = await researchWith(s, anchor)
    assert.equal(rr.count, 0, `群房 / archive_research：不许读到 ${anchor}`)
    assert.ok(!String(rr.text ?? '').includes(anchor), `群房 / archive_research：正文不许出现 ${anchor}`)
  }
  // 仍能读到：群聊（全部群房）+ 她自己的话（任何房间）
  // 注：`archive_read` 的 dialog 档本来就不含 self-thought（只 user/self），"想"用 reasoning 档与另两个工具验
  for (const [anchor, why] of [['群甲', '群聊'], ['群乙', '别的群的群聊'], ['家乙', '她在家里的话'], ['私乙', '她在主人私聊房说的话'], ['A乙', '她在第三方私聊房说的话']]) {
    assert.ok(read.includes(anchor), `群房 / archive_read：必须能读到 ${anchor}（${why}）`)
    const q = await quoteWith(s, anchor)
    assert.ok(q.count >= 1, `群房 / quote_search：必须能读到 ${anchor}（${why}）`)
  }
  for (const anchor of ['家丙']) {
    const rr = await call('dy_archive_read', { kind: 'reasoning', limit: 200 }, s)
    assert.ok(String(rr.text ?? '').includes(anchor), `群房 / archive_read(reasoning)：必须能读到 ${anchor}（她在家里想的）`)
    const q = await quoteWith(s, anchor)
    assert.ok(q.count >= 1, `群房 / quote_search：必须能读到 ${anchor}（她在家里想的）`)
  }
  out.group = { quoteDenied, readLines: read.split('\n').length }
}

// ── ④ 第三方私聊房 A：读不到 B 房对方的原话，能读到自己房间 ──────────
{
  const s = { cwd: PRIV_A, id: 'sess-priv-a' }
  const read = (await readWith(s)).text
  const qb = await quoteWith(s, 'B甲')
  const rb = await researchWith(s, 'B甲')
  out.privA = { bQuote: qb.count, bResearch: rb.count, readHasB: read.includes('B甲') }
  assert.equal(qb.count, 0, '私聊房 A / quote_search：不许读到私聊房 B 的原话')
  assert.equal(rb.count, 0, '私聊房 A / archive_research：不许读到私聊房 B 的原话')
  assert.ok(!read.includes('B甲'), '私聊房 A / archive_read：不许读到私聊房 B 的原话')
  // 本房间（含对方说的话）
  assert.ok(read.includes('A甲'), '私聊房 A / archive_read：必须能读到自己房间对方说的话')
  const qa = await quoteWith(s, 'A甲')
  assert.ok(qa.count >= 1, '私聊房 A / quote_search：必须能读到自己房间')
  // 群聊仍可读（全部群房）
  assert.ok(read.includes('群甲') && read.includes('群乙'), '私聊房 A：群聊必须仍可读')
  // 空 cwd 的判不准行：不给（含她自己的行 —— fail-closed）
  assert.ok(!read.includes('空甲') && !read.includes('空乙'), '私聊房 A：空 cwd 行一律不给（含 her self）')
  // 主人私聊房原话：不给
  assert.ok(!read.includes('家甲') && !read.includes('私甲'), '私聊房 A：不许读到主人私聊房原话')
}

// ── ⑤ hitWindow：上下文窗口吃同一份白名单 ───────────────────────────
{
  const s = { cwd: GROUP_A, id: 'sess-group' }
  const r = await researchWith(s, '卷锚')
  const text = String(r.text ?? '')
  out.hitWindow = { count: r.count, hasSelfThought: text.includes('她在家里想的上下文锚'), hasOwnerWords: text.includes('主人在家的上下文原话'), text }
  assert.ok(r.count >= 1, 'hitWindow：应命中"她在家里想的念头"（她自己的话可查）')
  assert.ok(text.includes('她在家里想的上下文锚'), 'hitWindow：命中行本身必须在（她自己的话）')
  assert.ok(!text.includes('主人在家的上下文原话'), 'hitWindow：上下文窗口不许夹带同房间的主人原话（§12.3a-5 第四落点）')
  assert.ok(!text.includes('不许夹带'), 'hitWindow：同上（正文锚点）')
}

// ── ⑥ 回退档对照（函数层）：global 时同一批行确实读得到 ──────────────
{
  const s = scopeForSession({ cwd: GROUP_A })
  const gateG = retrievalGate(s, { mode: 'global', ownerDirs: [OWNER_PRIV] })
  const day1 = day
  void day1
  const r = readArchive(db, { kind: 'dialog', days: 1, limit: 200, roots: gateG.roots, exclude: gateG.exclude, rowFilter: gateG.rowFilter })
  out.fallbackGlobal = { count: r.count, hasHomeUser: String(r.text).includes('家甲'), hasOwnerPriv: String(r.text).includes('私甲') }
  assert.ok(r.count > 0)
  assert.ok(r.text.includes('家甲'), 'global 回退档：同一夹具必须能读到 home 原话（证明收窄来自 public 谓词，不是夹具里没有）')
  assert.ok(r.text.includes('私甲'), 'global 回退档：必须能读到主人私聊房原话')
  // 同一批行在 public 档下必须 0 条（逐条对照）
  const gateP = retrievalGate(s, { mode: 'public', ownerDirs: [OWNER_PRIV] })
  const rp = readArchive(db, { kind: 'dialog', days: 1, limit: 200, roots: gateP.roots, exclude: gateP.exclude, rowFilter: gateP.rowFilter })
  out.fallbackPublic = { count: rp.count, hasHomeUser: String(rp.text).includes('家甲'), hasOwnerPriv: String(rp.text).includes('私甲') }
  assert.ok(rp.count > 0 && rp.count < r.count, `public 档应比 global 档少（${rp.count} < ${r.count}）`)
  assert.ok(!rp.text.includes('家甲') && !rp.text.includes('私甲'), 'public 档下同一批查询必须读不到主人原话')
}

// ── ⑦ 四个落点各自"SQL 里确实带谓词"（不是只在函数入口判） ───────────
{
  const s = scopeForSession({ cwd: GROUP_A })
  const gate = retrievalGate(s, { mode: 'public', ownerDirs: [OWNER_PRIV] })
  // 落点 1：RawArchive.search（quote_search）—— 由工具层 count 证明；这里再验谓词形态
  assert.ok(gate.rowFilterM.sql.includes('m.cwd'), '落点1：RawArchive.search 要 `m.` 别名谓词')
  // 落点 2：readArchive
  const rp = readArchive(db, { kind: 'dialog', days: 1, limit: 200, roots: gate.roots, exclude: gate.exclude, rowFilter: gate.rowFilter })
  assert.ok(!rp.text.includes('家甲'), '落点2：readArchive 不许读到主人原话')
  // 落点 3：searchArchive 主查询（withContext:false ⇒ 不经过 hitWindow）
  const main = searchArchive(db, { question: '家甲', limit: 20000, roots: gate.roots, exclude: gate.exclude, rowFilter: gate.rowFilter, rowFilterM: gate.rowFilterM, withContext: false })
  out.landing3 = { count: main.count, text: main.text }
  assert.equal(main.count, 0, '落点3：searchArchive 主查询不许命中主人原话')
  const main2 = searchArchive(db, { question: '家乙', limit: 20000, roots: gate.roots, exclude: gate.exclude, rowFilter: gate.rowFilter, rowFilterM: gate.rowFilterM, withContext: false })
  assert.ok(main2.count >= 1 && main2.text.includes('家乙'), '落点3：她自己的话仍要命中（不是一刀切）')
  // 落点 4：hitWindow（withContext:true）
  const ctxRun = searchArchive(db, { question: '卷锚', limit: 20000, roots: gate.roots, exclude: gate.exclude, rowFilter: gate.rowFilter, rowFilterM: gate.rowFilterM, withContext: true })
  assert.ok(!String(ctxRun.text).includes('主人在家的上下文原话'), '落点4：hitWindow 不许夹带主人原话')
  out.landings = { rawSearch: 'rowFilterM', readArchive: 'rowFilter', searchMain: 'rowFilter(M)', hitWindow: 'rowFilter' }
}

// ── ⑧ 语义补选通路（`searchArchive` 里 `WHERE m.id=? AND ${whereM.sql}` 那一支） ──
// 本机没有 embedding 模型（实测 embedTexts 不可用），所以直接写 raw_vectors 夹具 + 传合成 queryEmbed：
// 关键词不命中 ⇒ 只剩语义通路 ⇒ 主人房那条必须被 rowFilterM 挡掉、群聊那条必须命中。
{
  const dim = 8
  const v = Float32Array.from({ length: dim }, () => 0.9)
  const blob = encodeVector(v)
  for (const id of [HOME_OWNER_ROW, GROUP_ROW]) {
    db.prepare('INSERT OR REPLACE INTO raw_vectors(raw_id,dim,vec,model,updated_at) VALUES(?,?,?,?,?)')
      .run(id, dim, blob, 'e3-fixture', Date.now())
  }
  const s = scopeForSession({ cwd: GROUP_A })
  const gate = retrievalGate(s, { mode: 'public', ownerDirs: [OWNER_PRIV] })
  const r = searchArchive(db, {
    question: 'zzzqqq', limit: 20000, roots: gate.roots, exclude: gate.exclude,
    rowFilter: gate.rowFilter, rowFilterM: gate.rowFilterM,
    queryEmbed: v, withContext: false,
  })
  out.semantic = { count: r.count, semantic: r.semantic, text: r.text }
  assert.equal(r.semantic, true, '语义通路必须被真的走到（否则这条断言是假绿）')
  assert.equal(String(r.text).includes('家甲'), false, '语义补选通路：不许把主人房那条补进来（落点3 的第二支）')
  assert.ok(String(r.text).includes('群甲'), '语义补选通路：群聊那条必须仍能补进来（不是一刀切）')
  // 同一支在回退档（global）下必须把主人房那条补进来（证明上面"读不到"来自谓词，不是向量没命中）
  const gateG = retrievalGate(s, { mode: 'global', ownerDirs: [OWNER_PRIV] })
  const rg = searchArchive(db, {
    question: 'zzzqqq', limit: 20000, roots: gateG.roots, exclude: gateG.exclude,
    rowFilter: gateG.rowFilter, rowFilterM: gateG.rowFilterM,
    queryEmbed: v, withContext: false,
  })
  out.semanticGlobal = { count: rg.count, hasOwner: String(rg.text).includes('家甲') }
  assert.ok(String(rg.text).includes('家甲'), 'global 档同一支必须补进主人房那条（对照）')
}

void HOME2
console.log(JSON.stringify({ ok: true, ...out }))
process.exit(0)
