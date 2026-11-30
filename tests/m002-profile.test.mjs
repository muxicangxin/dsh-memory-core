/**
 * M-006 W2：S5b 只注入 L3 画像 —— `buildProfileBlock` 行为 + 插件注册面（owner-only / order 955 / interpolate:false）。
 *
 * 判据来源：reports/research/memory-w1w2-spec.md v2 §2.3（九步）/ §2.4（300 正文 / 320 整块）/ §2.5（回退矩阵）
 *          / §2.6（去重）/ §3.2（T1–T14）；RT-47 §5 MEDIUM-1（stats 拆裁剪丢/去重丢）+ LOW-1（maxChars 夹 60..300）。
 * 纪律：全程 DY_MEMORY_DIR=/tmp；本文件在 `m002-compliance` 扫描面内 ⇒ **不得出现生产库路径字符串**（不拼片段）；
 *      不新增表/列/sidecar；只读 profiles（T14 断言 updated_at 不变）；不 execSync git。
 *
 * @prd M-006
 * @prdVersion 2026-11-26（W1+W2 spec v2 + RT-47 修正）
 */
import { test } from 'node:test'
import assert from 'node:assert'
import { mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join('/tmp', 'm002-profile-' + process.pid)
const DIR = join(ROOT, 'db')
const HOME = join(ROOT, '私聊_1000000001')
process.env.DY_MEMORY_DIR = DIR
rmSync(ROOT, { recursive: true, force: true })
mkdirSync(DIR, { recursive: true })
mkdirSync(HOME, { recursive: true })

const { openDb } = await import('../lib/store/db.js')
const {
  buildProfileBlock, PROFILE_MAX_CHARS, PROFILE_BLOCK_OVERHEAD, PROFILE_BLOCK_CAP,
  PROFILE_BLOCK_HEAD, PROFILE_BLOCK_TAIL,
} = await import('../lib/inject/profile.js')
const { scopeForSession } = await import('../lib/scope.js')
const { pickFacts } = await import('../lib/inject/stable.js')
const { buildPreferenceBlock } = await import('../lib/inject/preference.js')

const LOG_FILE = join(DIR, 'logs', 'memory.log')
const NOW = Date.now()
const charLen = (s) => [...String(s ?? '')].length
const bodyOf = (block) => (!block ? '' : String(block).slice(PROFILE_BLOCK_HEAD.length + 1, String(block).length - PROFILE_BLOCK_TAIL.length - 1))
const readLog = () => { try { return readFileSync(LOG_FILE, 'utf8') } catch { return '' } }

let seq = 0
const freshDb = (name) => openDb(join(DIR, `${name}-${++seq}`)).db
const setProfile = (db, summary, updatedAt = NOW) =>
  db.prepare("INSERT OR REPLACE INTO profiles(speaker_id,summary,updated_at) VALUES('owner',?,?)").run(String(summary), Number(updatedAt))
const setMeta = (db, k, v) => db.prepare('INSERT OR REPLACE INTO meta(k,v) VALUES(?,?)').run(String(k), String(v))
const markL3 = (db, at = NOW) => setMeta(db, 'l3.lastAt', at)
const profileRow = (db) => db.prepare("SELECT summary, updated_at FROM profiles WHERE speaker_id='owner'").get() ?? null
const metaCount = (db) => Number(db.prepare('SELECT COUNT(*) c FROM meta').get()?.c ?? 0)

// ── 真实插件挂载（e2e）：apply 一次；agent/created 的 payload 结构与生产一致 ──────────────
const handlers = {}
const ctx = {
  get(name) {
    if (name === 'tools') return { register: () => {} }
    if (name === 'systemPrompt') return { context: () => () => {} }
    if (name === 'agents') return { list: () => [] }
    return undefined
  },
  on(evt, fn) { handlers[evt] = fn },
  provide() { return () => {} },
  logger: { info() {}, warn() {} },
}
const mod = await import('../lib/index.js')
// profileInjectMaxChars 故意配成 400（>300）：验证 LOW-1 的夹取（正文夹到 300，整块仍 ≤320）
mod.apply(ctx, {
  ownerQQ: '1000000001',
  ownerPrivateDir: HOME,
  trustedDirs: [HOME],
  profileInjectMaxChars: 400,
})
const appDb = openDb(DIR).db

/** 挂一个会话并取回它注册的 systemPrompt.context 列表。 */
const mount = (sid, cwd) => {
  const caps = []
  handlers['agent/created']({
    agent: { session: { header: { cwd, id: sid } }, ctx: { systemPrompt: { context: (c) => { caps.push(c); return () => {} } } } },
  })
  return caps
}
const profileCapOf = (caps) => caps.find((c) => c?.name === 'dy-memory-profile')

test('T1 正常 300 码点：body 逐字相等 / 整块 320 / clip=0；321 脏数据 body=300 且 clip=21；配置 400 被夹到 300（e2e）', (t) => {
  // a) 正常路径不裁（装置自检：fixture 必须正好 300 码点 = 写入侧上限）
  const db = freshDb('t1')
  const summary = [37, 37, 37, 37, 37, 37, 37, 33].map((n) => '句'.repeat(n) + '。').join('')
  assert.equal(charLen(summary), 300, '装置自检：fixture 必须正好 300 码点')
  setProfile(db, summary)
  markL3(db)
  const st = {}
  const block = buildProfileBlock(db, { stats: st })
  assert.ok(block, '正常路径应注入')
  assert.equal(st.bodyChars, 300, 'bodyChars 应为 300')
  assert.equal(st.blockChars, 320, 'blockChars 应为 320（=300+20）')
  assert.equal(st.clipDroppedChars, 0, '正常路径不裁：clipDroppedChars 必须为 0')
  assert.equal(st.dedupeDroppedChars, 0, '无去重源：dedupeDroppedChars 为 0')
  assert.equal(bodyOf(block), summary, 'a) 正常路径 body 必须与原 summary 逐字相等')
  assert.equal(charLen(block), PROFILE_BLOCK_CAP, '整块应 == PROFILE_BLOCK_CAP(320)')

  // b) 321 码点脏数据（单句、无句号）⇒ grapheme 硬裁到 300（299 + …）
  const db2 = freshDb('t1b')
  setProfile(db2, '字'.repeat(321))
  markL3(db2)
  const st2 = {}
  const b2 = buildProfileBlock(db2, { stats: st2 })
  const body2 = bodyOf(b2)
  assert.equal(charLen(body2), 300, 'b) 脏数据 body 应裁到 300，实际 ' + charLen(body2))
  assert.equal(charLen(b2), 320, 'b) 整块应 320')
  assert.equal(body2.slice(-1), '…', 'b) 硬裁末尾应是 …')
  assert.equal(st2.clipDroppedChars, 21, 'b) 裁剪丢 21 字（321-300）')
  assert.equal(st2.dedupeDroppedChars, 0, 'b) 去重丢 0 字')

  // c) LOW-1（RT-47）：配置 400 → getter 夹到 300；600 字画像被裁到 body=300 / 整块 320
  setProfile(appDb, '字'.repeat(600))
  markL3(appDb)
  const cap = profileCapOf(mount('clamp-1', HOME))
  assert.ok(cap, 'owner 会话应注册 dy-memory-profile')
  const cb = cap.text()
  assert.equal(charLen(bodyOf(cb)), 300, 'c) 配置 400 夹到 300 后，600 字画像正文应为 300')
  assert.equal(charLen(cb), 320, 'c) 整块仍 ≤320（配置越界不得突破账）')
  assert.match(readLog(), /画像正文预算 400 超出 60\.\.300，已夹到 300/, 'c) 越界应有 warn')
  t.diagnostic(`T1 a: body=300 block=320 clip=0；b: body=${charLen(body2)} clip=${st2.clipDroppedChars}；c: clamp→${charLen(cb)}`)
})

test('T2 无 profiles 行 ⇒ 不注入（不返回空壳头尾）', (t) => {
  const db = freshDb('t2')
  markL3(db)
  const out = buildProfileBlock(db)
  assert.equal(out, '', '无画像行必须返回空字符串')
  assert.equal(charLen(out), 0)
  t.diagnostic('T2 out=0')
})

test('T3 l3.lastAt 缺失/0（只有旧日结画像）⇒ 不注入（requireL3 默认）', (t) => {
  const db = freshDb('t3')
  setProfile(db, '旧日结画像。' + '旧'.repeat(110) + '。')
  const out = buildProfileBlock(db)                       // requireL3=true
  assert.equal(out, '', '没有 l3.lastAt 时不得注入旧日结画像')
  setMeta(db, 'l3.lastAt', 0)
  assert.equal(buildProfileBlock(db), '', 'l3.lastAt=0 同样不注入')
  t.diagnostic('T3 out=0')
})

test('T4 超长裁剪：句边界优先 / ZWJ 簇不切半 / 国旗成对 / isWellFormed / 无 U+FFFD', (t) => {
  const mk = (summary) => {
    const db = freshDb('t4')
    setProfile(db, summary)
    markL3(db)
    const st = {}
    const block = buildProfileBlock(db, { stats: st })
    const body = bodyOf(block)
    assert.ok(body, '应有正文')
    assert.ok(charLen(body) <= PROFILE_MAX_CHARS, `body 应 ≤300，实际 ${charLen(body)}`)
    assert.ok(charLen(block) <= PROFILE_BLOCK_CAP, `整块应 ≤320，实际 ${charLen(block)}`)
    assert.equal(body.isWellFormed(), true, 'body 必须 isWellFormed')
    assert.ok(!Buffer.from(block, 'utf8').toString('utf8').includes('\uFFFD'), 'utf8 往返不得出现 U+FFFD')
    assert.ok(st.clipDroppedChars > 0, '超长路径 clipDroppedChars 应 >0')
    assert.equal(st.dedupeDroppedChars, 0, '无去重源时 dedupeDroppedChars 应为 0')
    return { body, block, st }
  }
  // a) 句边界优先：8 句 ×（50 字 + 。）= 408 ⇒ 丢整句到 ≤300，末字仍是句末标点（不是 …）
  const a = mk(Array.from({ length: 8 }, () => '句'.repeat(50) + '。').join(''))
  assert.ok('。！？；'.includes(a.body.slice(-1)), `a) body 末字应在句末标点，实际 ${JSON.stringify(a.body.slice(-1))}`)
  // b) ZWJ 家庭 emoji 在 298 字之后：整簇被丢，不得留孤立 ZWJ
  const FAMILY = '👨‍👩‍👧‍👦'
  const b = mk('字'.repeat(298) + FAMILY + '字'.repeat(400))
  assert.equal((b.body.match(/\u200d/g) ?? []).length, 0, 'b) 不得出现孤立 ZWJ（簇完整性）')
  // c) 国旗在 298 字之后：Regional Indicator 数必须偶数
  const c = mk('字'.repeat(298) + '🇨🇳' + '字'.repeat(400))
  assert.equal((c.body.match(/\p{Regional_Indicator}/gu) ?? []).length % 2, 0, 'c) 国旗不得切半（RI 数应为偶数）')
  t.diagnostic(`T4 a=${charLen(a.body)} b=${charLen(b.body)} c=${charLen(c.body)}`)
})

test('T5 summary 空 / 全空白 / 控制字符 ⇒ 不注入', (t) => {
  for (const summary of ['', '   \n\t ', '\u0000\u0001\u001f']) {
    const db = freshDb('t5')
    setProfile(db, summary)
    markL3(db)
    assert.equal(buildProfileBlock(db), '', `summary=${JSON.stringify(summary)} 应不注入`)
  }
  t.diagnostic('T5 out=0 ×3')
})

test('T6 summary 短于 minChars(60) ⇒ 不注入', (t) => {
  const db = freshDb('t6')
  setProfile(db, '短')
  markL3(db)
  assert.equal(buildProfileBlock(db), '', '太短的画像不占位')
  const db2 = freshDb('t6b')
  setProfile(db2, '短')
  markL3(db2)
  assert.ok(buildProfileBlock(db2, { minChars: 1 }), 'minChars 可配置（装置自检：同一 fixture 传 1 应有内容）')
  t.diagnostic('T6 out=0（minChars=60）/ minChars=1 有内容')
})

test('T7 legacy=true + 旧画像（无 l3.lastAt）⇒ 照注入且 ≤320', (t) => {
  const db = freshDb('t7')
  setProfile(db, '旧日结画像。' + '旧'.repeat(110) + '。')
  const out = buildProfileBlock(db, { legacy: true })
  assert.ok(out, 'legacy=true 时应注入旧画像')
  assert.ok(charLen(out) <= PROFILE_BLOCK_CAP, `legacy 注入也不得超 320，实际 ${charLen(out)}`)
  t.diagnostic(`T7 len=${charLen(out)}`)
})

test('T8 meta l3.history 坏 JSON 不影响（只用 l3.lastAt 做门槛）', (t) => {
  const db = freshDb('t8')
  setProfile(db, '今天的画像。' + '内容'.repeat(40) + '。')
  markL3(db)
  setMeta(db, 'l3.history', 'not json')
  const out = buildProfileBlock(db)
  assert.ok(out, '坏 history 不得让画像注入失败')
  t.diagnostic(`T8 len=${charLen(out)}`)
})

test('T9 summary 含 {{display_name}} ⇒ 按字面注入（不插值、不丢行）', (t) => {
  const db = freshDb('t9')
  const summary = '名字：{{display_name}}。' + '其余内容'.repeat(20) + '。'
  setProfile(db, summary)
  markL3(db)
  const out = buildProfileBlock(db)
  assert.ok(out.includes('{{display_name}}'), '占位符必须原样出现（interpolate:false 由注册面保证，T11 断言）')
  assert.equal(charLen(out), charLen(bodyOf(out)) + PROFILE_BLOCK_OVERHEAD)
  t.diagnostic(`T9 len=${charLen(out)}`)
})

test('T10 读库抛异常 ⇒ 返回空 + log.warn 一次（绝不让整轮失败）', (t) => {
  const stub = { prepare() { throw new Error('db down') } }
  const warns = []
  let out = ''
  assert.doesNotThrow(() => { out = buildProfileBlock(stub, { log: { warn: (m) => warns.push(String(m)) } }) })
  assert.equal(out, '', '读库失败应返回空')
  assert.equal(warns.length, 1, `读库失败应 warn 一次，实际 ${warns.length}`)
  assert.ok(warns[0].includes('画像读取失败'), 'warn 文案应可归因')
  t.diagnostic(`T10 warns=${JSON.stringify(warns)}`)
})

test('T11 去重接线（e2e，从事实卡文件写）：丢重复句 / 主日志 裁剪丢0字 去重丢N句 / 注册面 order 955 interpolate:false', (t) => {
  // 事实卡：flat 卡（无 ##）⇒ pickFacts 全取。X 必须 ≥12 码点且与 summary 某句逐字相同（norm 后相等）。
  const X = '这句话和事实卡里写得一模一样'
  const OTHER = '这一句只在画像里出现'
  writeFileSync(join(HOME, '事实卡.md'), ['# 事实卡', '', X, '事实卡里的另一行'].join('\n'))
  const summary = `${X}。${OTHER}。${'补足正文长度'.repeat(6)}。`
  setProfile(appDb, summary)
  markL3(appDb)

  const caps = mount('dedupe-1', HOME)
  const cap = profileCapOf(caps)
  assert.ok(cap, 'owner 会话应注册 dy-memory-profile')
  assert.equal(cap.order, 955, 'order 必须是 955（940 digest / 945 preference / 950 stable 之后）')
  assert.equal(cap.interpolate, false, 'interpolate 必须 false（画像按字面量注入）')
  const block = cap.text()
  assert.ok(block, 'e2e 应注入画像')
  assert.ok(!block.includes(X), 'T11 事实卡里同一句必须被去重丢掉')
  assert.ok(block.includes(OTHER), '不重复的句子仍应在')

  // 主日志：裁剪丢 0 字（正常路径），去重丢 ≥1 句
  const line = readLog().split('\n').filter((l) => l.includes('画像注入：会话dedupe-1')).at(-1)
  assert.ok(line, '应有画像注入主日志行')
  assert.match(line, /裁剪丢0字/, `主日志应写「裁剪丢0字」，实际 ${line}`)
  const m = line.match(/去重丢(\d+)句/)
  assert.ok(m && Number(m[1]) >= 1, `主日志应写「去重丢≥1句」，实际 ${line}`)
  assert.match(line, /长度\d+/, '主日志应带长度')

  // RT-47 MEDIUM-1：stats 两个数分开——去重丢 >0 而裁剪丢 ===0（直接调用，去重源走同一事实卡取法）
  const raw = readFileSync(join(HOME, '事实卡.md'), 'utf8')
  const scope = scopeForSession({ cwd: HOME, isOwner: true })
  const dedupeText = [
    ...pickFacts(raw, { ownerQQ: '1000000001', isOwner: true, isGroup: false }),
    buildPreferenceBlock(appDb, { scope, now: Date.now() }),
  ].filter(Boolean).join('\n')
  const st = {}
  const direct = buildProfileBlock(appDb, { dedupeText, stats: st })
  assert.ok(direct, '直接调用也应有内容')
  assert.equal(st.clipDroppedChars, 0, 'RT-47：去重命中时 clipDroppedChars 必须仍为 0（不许把去重丢字算成裁剪）')
  assert.ok(st.dedupeDroppedChars > 0, `RT-47：去重命中应 dedupeDroppedChars>0，实际 ${st.dedupeDroppedChars}`)
  assert.ok(st.dedupeDroppedSentences >= 1)
  t.diagnostic(`T11 block=${charLen(block)} log=${line.split(' [dy-memory] ').at(-1)} dedupeChars=${st.dedupeDroppedChars}`)
})

test('T12 全部句被去重 ⇒ 不注入残句（返回空串，stats 记去重丢字）', (t) => {
  const db = freshDb('t12')
  const parts = [
    '第一句会在事实卡里出现并且够长',
    '第二句也会在事实卡里出现而且够长',
    '第三句同样逐字出现在事实卡里面',
    '第四句也一致所以整块不注入',
  ]
  setProfile(db, parts.map((p) => p + '。').join(''))   // 63 码点 ≥ minChars(60)
  markL3(db)
  const st = {}
  const out = buildProfileBlock(db, { dedupeText: parts.join('\n'), stats: st })
  assert.equal(out, '', '全部句被去重时应返回空字符串（不注入残句）')
  assert.equal(st.clipDroppedChars, 0, '去重不等于裁剪')
  assert.ok(st.dedupeDroppedChars > 0, `去重丢字应 >0，实际 ${st.dedupeDroppedChars}`)
  assert.equal(st.dedupeDroppedSentences, 4, '4 句都命中（逐字相等，norm 去标点后相等）')
  t.diagnostic(`T12 dedupeSentences=${st.dedupeDroppedSentences} dedupeChars=${st.dedupeDroppedChars}`)
})

test('T13 群聊不注入：注册数 0（owner-only）', (t) => {
  setProfile(appDb, '群会话不该看到的画像。' + '私'.repeat(60) + '。')
  markL3(appDb)
  // 生产同款群 cwd（isGroupCwd 命中）：agent/created 的「她的会话」判据会先跳过 ⇒ mountAgent 都不会进。
  // 但群会话**允许**挂「跨房共享」那三块（摘要 / 自我近况 / 嘱咐，走 agent/created 的快路径）；
  // 这里断言的是**画像等 owner 专属块一块都不许有**，用白名单把「允许的」列清楚（不放宽：多一块就红）。
  const sdcardCaps = mount('group-1', '/sdcard/DSHA/渠道/qq-群/1001')
  const SHARE_BLOCKS = ['dy-digest', 'dy-self-recap', 'dy-memory-share-hint']
  assert.equal(profileCapOf(sdcardCaps), undefined, '强判据：群 cwd 不得注册 dy-memory-profile（owner-only）')
  const extra = sdcardCaps.filter((c) => !SHARE_BLOCKS.includes(c.name)).map((c) => c.name)
  assert.deepEqual(extra, [], `群 cwd 只允许跨房共享那几块，实际多了：${JSON.stringify(extra)}`)
  // 即使强行进入 mountAgent（/root/qq-agent 前缀绕过第一道判据），group scope 下也不得注册画像
  const caps = mount('group-2', '/root/qq-agent/QQ会话/QQ群/1001')
  assert.ok(caps.length >= 1, '装置自检：群会话应挂常驻块（说明确实进了 mountAgent）')
  assert.equal(profileCapOf(caps), undefined, '群会话不得注册 dy-memory-profile（owner-only；注册侧拦截）')
  t.diagnostic(`T13 sdcardCaps=${sdcardCaps.length} groupCaps=${caps.length} profile=0`)
})

test('T14 幂等/只读：连续两次输出逐字节相同；profiles.updated_at / summary / meta 键数不变', (t) => {
  const db = freshDb('t14')
  const summary = '画像内容。' + '稳定'.repeat(60) + '。'
  setProfile(db, summary, NOW - 1234)
  markL3(db)
  const before = profileRow(db)
  const beforeMeta = metaCount(db)
  const a = buildProfileBlock(db)
  const b = buildProfileBlock(db)
  assert.ok(a, '应有内容')
  assert.equal(a, b, '连续两次输出必须逐字节相同')
  assert.deepEqual(profileRow(db), before, 'profiles 行（summary/updated_at）不得被注入路径改动')
  assert.equal(metaCount(db), beforeMeta, 'meta 键数不得变化')
  t.diagnostic(`T14 len=${charLen(a)} updated_at=${before.updated_at} metaKeys=${beforeMeta}`)
})
