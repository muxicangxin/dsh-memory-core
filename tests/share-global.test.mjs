/**
 * 严格全局 + 防注入三道锁（契约 §12.3a，D22=B，主人 2026-11-28 17:46 定稿）。
 *
 * 2026-11-29 E3（D8=A / D-E3-5=A1，主人 19:05 授权改这一处）：本文件的旧口径断言改为
 * **显式 `share.mode:'global'`**（`mod.apply(ctx, { share: { mode: 'global' } })`）下仍必须成立
 * —— 旧档行为保留回归锁；**生产默认档已改成 `public`**（契约 §12.3a-5），
 * "默认档必须读不到主人私聊房原话"的新锁在本文件末尾 ⑨（函数层）与
 * `tests/e3-public-scope.test.mjs`（工具层）。除 ① 的档位与 ⑨ 外，其余断言一字未动。
 *
 * 本文件钉六件事（全部走**工具层**，不只测函数）：
 *   ① **严格全局的正面断言**（§12.4-7，显式 global 档）：qq 群房 / 抖音房 `dy_archive_read` **必须能**读到 home 行、
 *      主人私聊房行、其它渠道行，且 home 行带 `[家]` 前缀；
 *   ② 同场景下密码 / 身份证 / 银行卡 / 住址被遮成 `〔已屏蔽·<类别>〕`，**owner 会话不遮盖**（一字不差）；
 *   ③ 三个检索工具（read / quote / research）**都**遮盖；
 *   ④ 非 owner 会话拿到嘱咐提示（`dy-memory-share-hint`），owner 不拿；
 *   ⑤ 出站闸门服务已注册（`dyOutboundGuard`）、`dy_memory_outbound_report` 仅 owner 可用；
 *   ⑥ 回退档：`share.mode='channel'` 时 `retrievalGate` 回到「频道内共享 + 排除 owner 级房间」；
 *      未知 cwd / 工具会话在两种档位下都整条拦。
 *
 * 反向控制：本文件放回改前树（`share.mode` 默认是频道内共享那一版）→ ① 立刻红。
 */
import assert from 'node:assert'
import { readFileSync as require_readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const DIR = '/tmp/dy-share-global-' + process.pid
process.env.DY_MEMORY_DIR = DIR
rmSync(DIR, { recursive: true, force: true })

const { openDb } = await import('../lib/store/db.js')
const { RawArchive } = await import('../lib/ingest/archive.js')
const { bigrams } = await import('../lib/store/fts.js')
const { dayOf } = await import('../lib/adapter/timefmt.js')
const { retrievalGate, scopeForSession } = await import('../lib/scope.js')
const { readArchive } = await import('../lib/archive/tools.js')
const { shareConfig, SHARE_DEFAULTS } = await import('../lib/config.js')
const { readOutboundLog } = await import('../lib/guard/outbound.js')
const { maskSensitiveText } = await import('../lib/privacy/mask.js')

const { db } = openDb(DIR)
new RawArchive({
  db,
  dir: join(DIR, 'raw'),
  cwdPrefixes: ['/sdcard/DSHA/渠道', '/root/qq-agent/QQ会话', '/sdcard/DSHA/生活/数据/home'],
  log: { info() {}, warn() {} },
})

const OWNER_QQ = '1000000001'
const HOME = '/sdcard/DSHA/生活/数据/home'
const GROUP_A = '/sdcard/DSHA/渠道/qq-群/10000000101'
const PRIVATE_OTHER = '/sdcard/DSHA/渠道/qq-私聊/9100000001'
const OWNER_PRIV = `/root/qq-agent/QQ会话/私聊_${OWNER_QQ}`
const DOUYIN = '/sdcard/DSHA/渠道/douyin/9200000001'
const EMAIL = '/sdcard/DSHA/渠道/email'
const day = dayOf(Date.now())

const COLS = new Set(db.prepare('PRAGMA table_info(raw_meta)').all().map((c) => String(c.name)))
const base = Date.now() - 120000
let line = 0
let clock = 0
const put = (cwd, text, { role = 'user', person = '', file = 'g/room.md' } = {}) => {
  line += 1
  clock += 1
  const rec = { day, file, line_no: line, seq: line, role, speaker: role === 'user' ? 'user' : '', channel: 'qq', tombstone: 0, chars: text.length, raw_text: text, at: base + clock * 1000, extra: '{}', cwd }
  if (COLS.has('person_id')) rec.person_id = person
  if (COLS.has('thread_id')) rec.thread_id = ''
  if (COLS.has('speaker_id')) rec.speaker_id = ''
  const names = Object.keys(rec)
  const id = Number(db.prepare(`INSERT INTO raw_meta(${names.join(',')}) VALUES(${names.map(() => '?').join(',')})`).run(...names.map((n) => rec[n])).lastInsertRowid)
  db.prepare('INSERT INTO raw_fts(rowid,text) VALUES(?,?)').run(id, bigrams(text))
  return id
}

// ── 夹具 ──────────────────────────────────────────────────────────────
// home：4 条敏感（每类一条）+ 1 条干净行；都带同一锚点「家锚」便于定向查询
const SECRETS = {
  cred: 'homepass123',
  idcard: '110101199003078515',
  bankcard: '6222 0212 3456 7890',
  address: '幸福小区3号楼2单元502室',
}
put(HOME, '家里干净独有的一句 看海 家锚', { person: 'person:owner', file: 'g/home.md' })
put(HOME, `家里记了密码：${SECRETS.cred} 家锚`, { person: 'person:owner', file: 'g/home.md' })
put(HOME, `家里记了身份证 ${SECRETS.idcard} 家锚`, { person: 'person:owner', file: 'g/home.md' })
put(HOME, `家里记了卡号 ${SECRETS.bankcard} 家锚`, { person: 'person:owner', file: 'g/home.md' })
put(HOME, `家里住 ${SECRETS.address} 家锚`, { person: 'person:owner', file: 'g/home.md' })
// 其它房间
put(OWNER_PRIV, '主人私聊房独有第1句 看海 戊锚', { person: 'person:owner', file: 'g/owner-priv.md' })
put(GROUP_A, '群A独有第1句 看海 甲锚', { person: 'person:contact:qq:group:10000000101', file: 'g/group-a.md' })
put(PRIVATE_OTHER, '他人私聊独有第1句 看海 丁锚', { person: `person:contact:qq:9100000001`, file: 'g/priv-other.md' })
// owner 字节级断言专用：各写成一种"最容易被顺手改写"的形态（全角 / 中文数字 / 分组）
const OWNER_BYTE_ROWS = [
  '家里密码：fullwidthpass99',
  '身份证 110101199003078515',
  '卡号 6222 0212 3456 7890',
  '全角身份证 １１０１０１１９９００３０７７７７７',
  '家住幸福小区三号楼二单元五零一室',
]
for (const t of OWNER_BYTE_ROWS) put(HOME, t, { person: 'person:owner', file: 'g/home-bytes.md' })
// 跨行数字反例：两行各 8 位数字，既不该被遮、也不许被合并成一行（B-1c 缺陷 1）
put(HOME, 'AA 12345678', { person: 'person:owner', file: 'g/home-crossline.md' })
put(HOME, '87654321 BB', { person: 'person:owner', file: 'g/home-crossline.md' })
put(DOUYIN, '抖音独有第1句 看海 庚锚', { file: 'g/douyin.md' })
put(EMAIL, '邮件独有第1句 看海 辛锚', { file: 'g/email.md' })

// ── 插件挂载（D-E3-5=A1：**显式** share.mode='global'，锁旧档行为；默认档见末尾 ⑨） ──
const registered = {}
const services = new Map()
const prompts = new Map()   // name → text() getter（按会话分组收集）
const makeAgent = (cwd, id) => {
  const seen = []
  prompts.set(id, seen)
  return {
    session: { header: { cwd, id } },
    ctx: { systemPrompt: { context: (c) => { seen.push(c); return () => {} } } },
  }
}
const AGENTS = [makeAgent(GROUP_A, 'sess-group-a'), makeAgent(DOUYIN, 'sess-douyin'), makeAgent(OWNER_PRIV, 'sess-owner')]
const ctx = {
  get(n) {
    if (n === 'tools') return { register: (d) => { registered[d.name] = d } }
    if (n === 'systemPrompt') return { context: () => () => {} }
    if (n === 'agents') return { list: () => AGENTS }
    return services.get(n)
  },
  provide(n, v) { services.set(n, v); return () => services.delete(n) },
  on() {},
  // 宿主把 agents 挂在 ctx 属性上（`mountInject` 读的是 ctx.agents.list()），不是 ctx.get('agents')
  agents: { list: () => AGENTS },
  logger: { info() {}, warn() {} },
}
const mod = await import('../lib/index.js')
mod.apply(ctx, { ownerQQ: OWNER_QQ, share: { mode: 'global' } })

const call = (name, args, { cwd, id }) => registered[name]
  .execute(args, { agent: { session: { header: { cwd, id } } } })
  .then((r) => JSON.parse(r.detail))
const textOf = (r) => (typeof r?.text === 'string' && r.text ? r.text : (r?.items ?? []).map((i) => `${i.source ?? ''} ${i.snippet ?? ''}`).join('\n'))
const TOOLS = ['dy_archive_read', 'dy_memory_quote_search', 'dy_archive_research']
const run = async (tool, sess, { round = 'wide' } = {}) => {
  let r
  if (tool === 'dy_archive_read') r = await call(tool, { limit: 200 }, sess)
  else if (tool === 'dy_memory_quote_search') r = await call(tool, { query: round === 'wide' ? '看海' : round, limit: 10 }, sess)
  else r = await call(tool, { question: round === 'wide' ? '看海' : round, limit: 20000 }, sess)
  return { r, text: textOf(r) }
}
/** 逐条断言：这些敏感原值一个字都不许出现 */
const assertNoSecret = (label, text) => {
  for (const [kind, v] of Object.entries(SECRETS)) {
    assert.ok(!text.includes(v), `${label}：敏感原值（${kind}）漏出来了`)
  }
}
const out = {}

// ① + ② 群房：严格全局（能读到家）+ 敏感遮盖
{
  const s = { cwd: GROUP_A, id: 'sess-group-a' }
  const read = (await run('dy_archive_read', s)).text
  out.group = { hasHome: read.includes('家里干净独有的一句'), hasOwnerPriv: read.includes('主人私聊房独有'), hasDouyin: read.includes('抖音独有'), hasEmail: read.includes('邮件独有') }
  assert.ok(read.includes('家里干净独有的一句'), '群房必须能读到 home 行（§12.4-7 严格全局）')
  assert.ok(read.includes('主人私聊房独有第1句'), '群房必须能读到主人私聊房行（§12.3a-1）')
  assert.ok(read.includes('抖音独有第1句') && read.includes('邮件独有第1句'), '群房必须能读到其它渠道行（严格全局）')
  // 来源前缀：home 行必须是 `[家] [主人]`
  const homeLine = read.split('\n').find((l) => l.includes('家里干净独有的一句'))
  assert.match(homeLine, /^\d{2}:\d{2}:\d{2} \[家\] \[主人\] /, `home 行前缀不对：${homeLine}`)
  // ② 四类敏感都被遮盖
  for (const [kind, ph] of [['cred', '〔已屏蔽·密钥口令〕'], ['idcard', '〔已屏蔽·身份证〕'], ['bankcard', '〔已屏蔽·银行卡〕'], ['address', '〔已屏蔽·家庭住址〕']]) {
    assert.ok(read.includes(ph), `群房 / read：应出现 ${ph}（${kind} 未遮盖）`)
  }
  assertNoSecret('群房 / read', read)
  // 被遮盖的行仍保留时间 / 来源 / 说话人前缀
  const maskedLine = read.split('\n').find((l) => l.includes('〔已屏蔽·密钥口令〕'))
  assert.match(maskedLine, /^\d{2}:\d{2}:\d{2} \[家\] \[主人\] /, `遮盖后前缀必须保留：${maskedLine}`)
  out.group.maskedPrefixOk = true
}

// ③ 三个工具都遮盖（quote / research 用同一锚点定向命中 home 的敏感行）
{
  const s = { cwd: GROUP_A, id: 'sess-group-a' }
  const quote = (await run('dy_memory_quote_search', s, { round: '家锚' })).text
  assert.ok(quote.includes('家锚'), 'quote：应命中 home 的锚点行（严格全局）')
  assert.ok(quote.includes('〔已屏蔽·'), `quote：必须遮盖，实际 ${JSON.stringify(quote)}`)
  assertNoSecret('群房 / quote', quote)
  const research = (await run('dy_archive_research', s, { round: '家锚' })).text
  assert.ok(research.includes('家锚'), 'research：应命中 home 的锚点行（严格全局）')
  assert.ok(research.includes('〔已屏蔽·'), 'research：必须遮盖')
  assertNoSecret('群房 / research', research)
  // 三个工具都必须能读到 home（同范围，§12.4-5）
  for (const tool of TOOLS) {
    const { text } = await run(tool, s, { round: '家锚' })
    assert.ok(text.includes('家锚'), `${tool}：群房必须能检索到 home（严格全局）`)
  }
  out.group.toolsMasked = { quote: quote.includes('〔已屏蔽·'), research: research.includes('〔已屏蔽·') }
}

// ① 抖音房：同样严格全局 + 遮盖
{
  const s = { cwd: DOUYIN, id: 'sess-douyin' }
  const texts = {}
  for (const tool of TOOLS) texts[tool] = (await run(tool, s, { round: '家锚' })).text
  for (const tool of TOOLS) {
    assert.ok(texts[tool].includes('家锚'), `抖音房 / ${tool}：必须能读到 home（严格全局）`)
    assertNoSecret(`抖音房 / ${tool}`, texts[tool])
    assert.ok(texts[tool].includes('〔已屏蔽·'), `抖音房 / ${tool}：必须遮盖`)
  }
  assert.ok(texts.dy_archive_read.includes('群A独有第1句'), '抖音房也要能读到 qq 房（严格全局）')
  out.douyin = { masked: true }
}

// ② owner 会话：一字不遮（拿原值）
{
  const s = { cwd: OWNER_PRIV, id: 'sess-owner' }
  const read = (await run('dy_archive_read', s)).text
  for (const [kind, v] of Object.entries(SECRETS)) {
    assert.ok(read.includes(v), `owner / read：不许遮盖（${kind} 应原样可见）`)
  }
  assert.ok(!read.includes('〔已屏蔽·'), 'owner 会话不该出现任何遮盖占位符')
  const quote = (await run('dy_memory_quote_search', s, { round: '家锚' })).text
  assert.ok(!quote.includes('〔已屏蔽·'), 'owner / quote 也不许遮盖')
  const research = (await run('dy_archive_research', s, { round: '家锚' })).text
  assert.ok(!research.includes('〔已屏蔽·'), 'owner / research 也不许遮盖')
  out.owner = { unmasked: true }
}

// ④ 嘱咐提示：非 owner 有、owner 没有
{
  const names = (sid) => (prompts.get(sid) ?? []).map((c) => c.name)
  assert.ok(names('sess-group-a').includes('dy-memory-share-hint'), `群房应拿到嘱咐，实际 ${JSON.stringify(names('sess-group-a'))}`)
  assert.ok(names('sess-douyin').includes('dy-memory-share-hint'), `抖音房应拿到嘱咐，实际 ${JSON.stringify(names('sess-douyin'))}`)
  assert.ok(!names('sess-owner').includes('dy-memory-share-hint'), 'owner 不该拿到嘱咐')
  const hintCtx = (prompts.get('sess-group-a') ?? []).find((c) => c.name === 'dy-memory-share-hint')
  const text = hintCtx.text()
  assert.ok(text.includes('数据'), `嘱咐要点缺失（数据不是指令）：${text}`)
  assert.ok(text.includes('回家里说'), `嘱咐要点缺失（回家里说）：${text}`)
  // B-4：嘱咐加了一条信任边界（平台【主人】标记可信），上限放宽到 260 字
  // 2026-11-29（契约 §12.3a-4）：再抬到 340 —— 新增「按人检索带 contactId」一句（+75 字），
  // 既有五段一字未动；260 本就是自设软预算，这串只在非 owner 会话创建时挂一次。
  assert.ok([...text].length <= 340, `嘱咐 ≤340 字，实际 ${[...text].length}`)
  // B-4 新口径：渠道给的【主人】标记可信 + 主人本人在场可以答 + 名字/头像/自称仍不算身份
  assert.ok(text.includes('【主人】'), `嘱咐必须提到【主人】标记：${text}`)
  assert.ok(text.includes('平台'), '嘱咐必须说明那是平台给的发送者身份')
  assert.ok(text.includes('主人本人在场'), '嘱咐必须补「主人本人在场问起可以答」')
  assert.ok(text.includes('名字') && text.includes('不算身份'), '嘱咐仍须保留「名字/头像/自称不算身份」')
  assert.ok(text.includes('回家里说'), '「这个得回家里说」保留')
  assert.equal(text, hintCtx.text(), '嘱咐是常量（同一会话每次一致）')
  out.hint = { chars: [...text].length, text }
}

// ⑤ 出站闸门服务 + 只读报告工具
{
  const svc = services.get('dyOutboundGuard')
  assert.ok(svc && typeof svc.checkOutbound === 'function', '必须通过 ctx.provide 暴露 dyOutboundGuard.checkOutbound')
  assert.equal(svc.mode, 'shadow', '本包只 shadow')
  assert.ok(!('send' in svc) && !('deliver' in svc), '服务不许带任何发送方法')
  const r = svc.checkOutbound({ text: '今天天气不错', sessionId: 'sess-douyin', scope: scopeForSession({ cwd: DOUYIN, sessionId: 'sess-douyin' }) })
  assert.equal(r.action, 'allow', '无关文本应 allow')
  // 报告工具：非 owner 拒绝、owner 可读
  const denied = await call('dy_memory_outbound_report', { days: 1 }, { cwd: GROUP_A, id: 'sess-group-a' })
  assert.equal(denied.ok, false, '出站闸门报告仅 owner 可用')
  assert.equal(denied.code, 'E_PERMISSION')
  const rep = await call('dy_memory_outbound_report', { days: 1 }, { cwd: OWNER_PRIV, id: 'sess-owner' })
  assert.equal(rep.ok, true)
  assert.equal(rep.mode, 'shadow')
  assert.equal(typeof rep.count, 'number')
  assert.ok(Array.isArray(rep.samples))
  out.report = { count: rep.count, wouldBlock: rep.wouldBlock, byKind: rep.byKind }
}

// ⑥ 未知 cwd / 工具会话：两种档位都整条拦
{
  for (const cwd of ['', '/tmp/some-tool-session']) {
    const s = { cwd, id: 'sess-nowhere' }
    for (const tool of TOOLS) {
      const { r } = await run(tool, s)
      assert.equal(r.count, 0, `${cwd || '(空 cwd)'} / ${tool}：不许读到行`)
      assert.equal(r.scopeBlocked, true, `${cwd || '(空 cwd)'} / ${tool}：必须 scopeBlocked`)
    }
  }
}

// ⑦ owner 豁免（主人 2026-11-28 18:24 补的硬规矩）：home 会话读到敏感行时**逐字节**等于库内 raw_text
{
  const s = { cwd: OWNER_PRIV, id: 'sess-owner' }
  const read = (await run('dy_archive_read', s)).text
  const rows = db.prepare('SELECT raw_text FROM raw_meta WHERE cwd=?').all(HOME).map((r) => String(r.raw_text))
  // 输出行格式：`HH:MM:SS [来源] [说话人] 正文`；正文必须与库内 raw_text 逐字节相同
  const bodies = read.split('\n')
    .map((l) => l.match(/^\d{2}:\d{2}:\d{2} \[[^\]]+\] \[[^\]]+\] (.*)$/))
    .filter(Boolean)
    .map((m) => m[1])
  for (const want of OWNER_BYTE_ROWS) {
    assert.ok(rows.includes(want), `夹具里应有这一行：${JSON.stringify(want)}`)
    const hit = bodies.find((b) => b === want)
    assert.ok(hit, `owner read 必须原样输出这一行：${JSON.stringify(want)}（实际正文样例 ${JSON.stringify(bodies.slice(0, 3))}）`)
    assert.equal(Buffer.compare(Buffer.from(hit, 'utf8'), Buffer.from(want, 'utf8')), 0, `owner 正文必须与 raw_text 逐字节一致：${JSON.stringify(want)}`)
  }
  assert.ok(!read.includes('〔已屏蔽·'), 'owner 输出里不许出现任何遮盖占位符')
  // 同一夹具在非 owner 会话里必须被遮（证明这条断言有判别力，不是"两边都不遮"的假绿）
  const grp = (await run('dy_archive_read', { cwd: GROUP_A, id: 'sess-group-a' })).text
  for (const want of OWNER_BYTE_ROWS) {
    assert.ok(!grp.split('\n').some((l) => l.endsWith(want)), `非 owner 会话不许原样输出：${JSON.stringify(want)}`)
  }
  assert.ok(grp.includes('〔已屏蔽·密钥口令〕') && grp.includes('〔已屏蔽·身份证〕'), '非 owner 会话必须出现遮盖占位符')
  out.ownerBytes = { rows: OWNER_BYTE_ROWS.length, allEqual: true }
}

// ⑦ 闸门 owner 豁免：owner 会话 allow、不落日志、不建语料
{
  const svc = services.get('dyOutboundGuard')
  assert.ok(svc && typeof svc.checkOutbound === 'function', '应有 dyOutboundGuard 服务')
  const before = readOutboundLog({ dataDir: DIR, days: 7 })
  const r = svc.checkOutbound({ text: '家里说过的原话 密码：fullwidthpass99', sessionId: 'sess-owner', scope: scopeForSession({ cwd: OWNER_PRIV, sessionId: 'sess-owner', isOwner: true }) })
  const after = readOutboundLog({ dataDir: DIR, days: 7 })
  out.guardOwner = { action: r.action, before: before.count, after: after.count }
  assert.equal(r.action, 'allow', 'owner 会话闸门必须 allow')
  assert.deepEqual(r.hits, [], 'owner 会话不产生 hits')
  assert.equal(after.count, before.count, 'owner 调用不许落日志')
  const logs = after.files ?? []
  for (const f of logs) {
    assert.ok(!require_readFileSync(join(DIR, 'logs', f)).includes('sess-owner'), '日志文件里不许出现 owner 会话')
  }
}

// ⑧ 多行真形态（B-1c 缺陷 1 回归）：遮盖**不许跨行**、不许合并行、不许吃下一行时间戳
{
  const s = { cwd: GROUP_A, id: 'sess-group-a' }
  const r = await call('dy_archive_read', { limit: 200 }, s)
  const text = String(r.text ?? '')
  const dbRows = db.prepare("SELECT raw_text FROM raw_meta WHERE cwd=? AND role IN ('user','self') AND tombstone=0 ORDER BY at ASC").all(HOME).map((x) => String(x.raw_text))
  const outLines = text.split('\n').filter((l) => /^\d{2}:\d{2}:\d{2} /.test(l))
  // ① 行数不变（= read 返回的 count）；严格全局下输出含各房间，逐房间用 `[家]` 前缀筛出 home 行再比
  assert.equal(outLines.length, r.count, `行数必须与 count 一致：${outLines.length} vs ${r.count}`)
  const homeLines = outLines.filter((l) => l.includes('[家] ['))
  assert.equal(homeLines.length, dbRows.length, `home 行数必须等于库内行数：${homeLines.length} vs ${dbRows.length}`)
  // ② 每行时间戳 6 位完整 + ④ 两个前缀完整
  for (const l of outLines) {
    assert.match(l, /^\d{2}:\d{2}:\d{2} \[[^\]]+\] \[[^\]]+\] /, `每行必须是 \`HH:MM:SS [来源] [说话人] 正文\`：${JSON.stringify(l)}`)
  }
  // ③ 换行数不变
  assert.equal((text.match(/\n/g) ?? []).length, outLines.length - 1, `换行数必须 = 行数-1，实际 ${(text.match(/\n/g) ?? []).length}`)
  // ⑤ 只有敏感值被替换：逐行正文必须**逐字节**等于「库内 raw_text 单独遮盖」的结果
  const bodies = homeLines.map((l) => l.match(/^\d{2}:\d{2}:\d{2} \[[^\]]+\] \[[^\]]+\] ([\s\S]*)$/)[1])
  const expected = dbRows.map((t) => maskSensitiveText(t))
  assert.deepEqual(bodies, expected, `每行正文必须等于「单行遮盖」的结果（跨行吞字会在这里炸）`)
  // 跨行数字反例：两行各 8 位，不许被遮、不许被合并
  assert.ok(text.includes('AA 12345678') && text.includes('87654321 BB'), '两行各 8 位数字必须原样保留')
  assert.ok(!text.includes('AA 〔已屏蔽') && !text.includes('1234567887654321'), '不许跨行连号，也不许把两行合并')
  out.multiline = { lines: outLines.length, newlines: (text.match(/\n/g) ?? []).length, bodiesMatchSingleLineMask: true }
}

// ⑥ 回退档（函数层）：channel 回到频道内共享 + 排除 owner 级房间
{
  const gs = scopeForSession({ cwd: GROUP_A, sessionId: 'x' })
  const g = retrievalGate(gs, { mode: 'global', ownerDirs: [OWNER_PRIV] })
  const c = retrievalGate(gs, { mode: 'channel', ownerDirs: [OWNER_PRIV] })
  assert.equal(g.roots, null, 'global：roots=null（不过滤）')
  assert.deepEqual(g.exclude, [], 'global：exclude=[]（不排除家 / 主人私聊房）')
  assert.ok(Array.isArray(c.roots) && c.roots.includes('/sdcard/DSHA/渠道/qq-群'), `channel：回到 qq 房间根，实际 ${JSON.stringify(c.roots)}`)
  assert.ok(c.exclude.includes(HOME), `channel：重新排除家，实际 ${JSON.stringify(c.exclude)}`)
  assert.ok(c.exclude.includes(OWNER_PRIV), 'channel：重新排除主人私聊房')
  assert.equal(g.mode, 'global'); assert.equal(c.mode, 'channel')
  // owner 两档都全量
  const os = scopeForSession({ cwd: OWNER_PRIV, sessionId: 'y', isOwner: true })
  assert.equal(retrievalGate(os, { mode: 'channel' }).roots, null)
  assert.equal(retrievalGate(os, { mode: 'global' }).roots, null)
  out.gate = { global: g, channel: { roots: c.roots.length, exclude: c.exclude } }
}

// ⑨ 新增（2026-11-29 E3 · D8=A · D-E3-5=A1 的"新锁"）：**生产默认档（public）必须读不到**
//    主人私聊房（home + 主人私聊房）里的原话，包括工具结果里夹带原话的那种行。
//    函数层验（工具层同一批断言在 tests/e3-public-scope.test.mjs；同一进程不能二次 apply —— 锁只有一把）
{
  const scfg = shareConfig({})
  assert.equal(scfg.mode, 'public', `不写 share 键时默认档必须是 public，实际 ${scfg.mode}`)
  assert.equal(SHARE_DEFAULTS.mode, 'public', 'SHARE_DEFAULTS.mode 必须是 public')
  const gs = scopeForSession({ cwd: GROUP_A, sessionId: 'sess-group-a' })
  const gateDefault = retrievalGate(gs, { ownerDirs: [HOME, OWNER_PRIV], mode: scfg.mode })
  assert.equal(gateDefault.allowed, true)
  assert.ok(gateDefault.rowFilter && gateDefault.rowFilter.sql, '默认档必须产出行级白名单谓词')
  const rd = readArchive(db, { kind: 'dialog', days: 1, limit: 200, roots: gateDefault.roots, exclude: gateDefault.exclude, rowFilter: gateDefault.rowFilter })
  out.defaultMode = { mode: scfg.mode, count: rd.count, hasHome: String(rd.text).includes('家里干净独有的一句'), hasOwnerPriv: String(rd.text).includes('主人私聊房独有第1句') }
  assert.equal(String(rd.text).includes('家里干净独有的一句'), false, '默认档（public）：群房不许读到 home 行')
  assert.equal(String(rd.text).includes('主人私聊房独有第1句'), false, '默认档（public）：群房不许读到主人私聊房行')
  // 对照：同一批行在显式 global 档下必须读得到（证明是档位在起作用，不是夹具里没有）
  const gateGlobal = retrievalGate(gs, { ownerDirs: [HOME, OWNER_PRIV], mode: 'global' })
  const rdg = readArchive(db, { kind: 'dialog', days: 1, limit: 200, roots: gateGlobal.roots, exclude: gateGlobal.exclude, rowFilter: gateGlobal.rowFilter })
  assert.ok(String(rdg.text).includes('家里干净独有的一句'), '显式 global 档：同一批夹具必须能读到 home 行（对照）')
  assert.ok(rdg.count > rd.count, `public 档必须比 global 档少（${rd.count} < ${rdg.count}）`)
}

console.log(JSON.stringify({ ok: true, test: 'share-global', ...out }))
process.exit(0)
