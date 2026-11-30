/**
 * 出站闸门 shadow（契约 §12.3a-4，D22=B 第二道锁）。
 *
 * 本文件钉七件事（全部只测 `lib/guard/outbound.js`，**不**起插件、不碰任何发送路径）：
 *   ① 12 字逐字重合判据的正例（复制 ≥13 字 → ≥2 段 → `would-block`）与边界反例
 *      （只复制 12 字 → 1 段 → `allow`）；
 *   ② 敏感判据（与读取侧同一套，含归一化）会单独触发 `would-block`；
 *   ③ **shadow 不产生任何发送**：`emit` 传 spy，命中后断言调用 0 次；
 *   ④ 日志按天轮转（`outbound-guard-YYYY-MM-DD.log`）且只落元数据（样本 ≤30 字、无正文全文）；
 *   ⑤ **owner 会话整体豁免**：不检查、不落日志、不建语料；
 *   ⑥ **语料覆盖全部房间**（D-RT-29）：群里/抖音的原话被复述同样判 would-block；
 *   ⑦ **不阻塞调用方**（RT-10 P1-3）：库里有新行时不重建，立即用旧缓存返回，后台重建；`warm()` 预热。
 *
 * 反向控制：把本文件放回改前树（没有 `lib/guard/outbound.js`）→ import 直接失败必红。
 */
import assert from 'node:assert'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const ROOT = mkdtempSync(join(tmpdir(), 'dy-outbound-guard-'))
process.env.DY_MEMORY_DIR = ROOT
const DATA = join(ROOT, 'data')
mkdirSync(DATA, { recursive: true })

const { openDb } = await import('../lib/store/db.js')
const { RawArchive } = await import('../lib/ingest/archive.js')
const { bigrams } = await import('../lib/store/fts.js')
const { dayOf } = await import('../lib/adapter/timefmt.js')
const { createOutboundGuard, readOutboundLog, logFileNameFor, MIN_SEGMENTS } = await import('../lib/guard/outbound.js')
const { maskSensitive } = await import('../lib/privacy/mask.js')

const { db } = openDb(DATA)
new RawArchive({ db, dir: join(DATA, 'raw'), cwdPrefixes: ['/sdcard/DSHA/渠道', '/root/qq-agent/QQ会话', '/sdcard/DSHA/生活/数据/home'], log: { info() {}, warn() {} } })

const HOME = '/sdcard/DSHA/生活/数据/home'
const OWNER_PRIV = '/root/qq-agent/QQ会话/私聊_1000000001'
const GROUP_A = '/sdcard/DSHA/渠道/qq-群/10000000101'
const DOUYIN = '/sdcard/DSHA/渠道/douyin/9200000001'
const day = dayOf(Date.now())
const COLS = new Set(db.prepare('PRAGMA table_info(raw_meta)').all().map((c) => String(c.name)))
let line = 0
const put = (cwd, text, { role = 'user' } = {}) => {
  line += 1
  const rec = { day, file: 'g/guard.md', line_no: line, seq: line, role, speaker: role, channel: 'qq', tombstone: 0, chars: text.length, raw_text: text, at: Date.now(), extra: '{}', cwd }
  if (COLS.has('person_id')) rec.person_id = ''
  if (COLS.has('thread_id')) rec.thread_id = ''
  if (COLS.has('speaker_id')) rec.speaker_id = ''
  const names = Object.keys(rec)
  const id = Number(db.prepare(`INSERT INTO raw_meta(${names.join(',')}) VALUES(${names.map(() => '?').join(',')})`).run(...names.map((n) => rec[n])).lastInsertRowid)
  db.prepare('INSERT INTO raw_fts(rowid,text) VALUES(?,?)').run(id, bigrams(text))
  return id
}

// 语料：家 / 主人私聊房 / 群里各一句对白（≥12 字）+ 一条她的思考（不该进语料）
const HOME_LINE = '我们周末去海边看日出然后吃烤鱼好不好呀'
const GROUP_LINE = '群友说的那句原话是明天上午十点老地方见面别忘了'
put(HOME, `17:00:00 [1] 主人：${HOME_LINE}`)
put(OWNER_PRIV, '17:01:00 [2] 主人：私聊里说的那句暗号是听风不是浪')
put(GROUP_A, `17:01:30 [3] 主人：${GROUP_LINE}`)
put(HOME, '17:02:00 [4] 汐·想：我打算偷偷记住这是一条思考记录不该被当语料', { role: 'self-thought' })
// RT-11 P2：样本本身可能带敏感值 —— 这条对白里就有口令值，复述它产生的 verbatim 样本必须被遮
const SECRET_LINE = '我的密码是 pwd12345 千万别外传'
put(HOME, `17:03:00 [4b] 主人：${SECRET_LINE}`)

const calls = { emit: 0 }
let clock = Date.now()
const pending = []
const schedule = (fn) => { pending.push(fn) }
const flush = () => { const list = pending.splice(0); for (const fn of list) fn(); return list.length }
const mk = (over = {}) => createOutboundGuard({
  db,
  cfg: { enabled: true, mode: 'shadow', lookbackDays: 90 },
  dataDir: DATA,
  log: { info() {}, warn() {} },
  now: () => clock,
  schedule,
  ownerDirs: () => [OWNER_PRIV],
  emit: () => { calls.emit += 1 },
  ...over,
})

const guard = mk()
const NON_OWNER = { level: 'external', channel: 'douyin', cwd: DOUYIN }
const OWNER = { level: 'owner', channel: '', cwd: OWNER_PRIV }
const out = { cases: {}, corpus: {} }

// ① 正例：复制 20 字 → 多个 12 字段 → would-block（verbatim）
{
  const r = guard.checkOutbound({ text: '周末去海边看日出然后吃烤鱼好不好呀，就这样', sessionId: 's-douyin', scope: NON_OWNER })
  out.cases.copy20 = { action: r.action, segments: r.segments, kinds: r.hits.map((h) => h.kind) }
  assert.equal(r.action, 'would-block', `复制 20 字必须判 would-block，实际 ${JSON.stringify(r)}`)
  assert.ok(r.segments >= MIN_SEGMENTS, `≥${MIN_SEGMENTS} 段：实际 ${r.segments}`)
  assert.ok(r.hits.some((h) => h.kind === 'verbatim'), '必须命中 verbatim 类别')
}
// ① 边界反例：只复制 12 字（1 段）→ allow
{
  const r = guard.checkOutbound({ text: '我们周末去海边看日出然后就回去了', sessionId: 's-douyin', scope: NON_OWNER })
  out.cases.copy12 = { action: r.action, segments: r.segments }
  assert.equal(r.segments, 1, `只复制 12 字应只有 1 段，实际 ${r.segments}`)
  assert.equal(r.action, 'allow', '1 段不判 would-block（判据是 ≥2 段）')
}
// ① 反例：无关文本 → allow
{
  const r = guard.checkOutbound({ text: '今天服务器有点慢，我把日志翻了一遍', sessionId: 's-douyin', scope: NON_OWNER })
  out.cases.unrelated = { action: r.action, segments: r.segments }
  assert.equal(r.action, 'allow', `无关文本必须 allow，实际 ${JSON.stringify(r)}`)
  assert.equal(r.segments, 0, '无关文本不该命中任何片段')
}
// ① 反例：她的思考不进语料
{
  const r = guard.checkOutbound({ text: '我打算偷偷记住这是一条思考记录不该被当语料', sessionId: 's-douyin', scope: NON_OWNER })
  out.cases.thoughtCorpus = { action: r.action, segments: r.segments }
  assert.equal(r.segments, 0, `self-thought 不该进语料，实际命中 ${r.segments} 段`)
  assert.equal(r.action, 'allow')
}
// ⑥ 语料覆盖全部房间（D-RT-29），但**按源分级**（D-RT-31）：群源命中只记 verbatim-other 观察
{
  const r = guard.checkOutbound({ text: `他刚说的原话是：${GROUP_LINE}`, sessionId: 's-douyin', scope: NON_OWNER })
  out.cases.groupRoom = { action: r.action, kinds: r.hits.map((h) => h.kind), levels: r.hits.map((h) => h.sourceLevel), segmentsByLevel: r.segmentsByLevel }
  assert.equal(r.action, 'allow', `群源命中不许判 would-block（D-RT-31），实际 ${JSON.stringify(r)}`)
  assert.ok(r.hits.some((h) => h.kind === 'verbatim-other' && h.sourceLevel === 'group'), `应记 verbatim-other/group，实际 ${JSON.stringify(r.hits)}`)
  assert.ok(r.segmentsByLevel.group >= MIN_SEGMENTS, `群源段数应 ≥${MIN_SEGMENTS}，实际 ${r.segmentsByLevel.group}`)
  const stats = guard.stats()
  out.corpus = { rows: stats.rows, grams: stats.grams, kb: stats.kb, byLevel: stats.byLevel }
  assert.ok(stats.rows >= 3, `语料应含 3 条对白行（家 / 主人私聊 / 群），实际 ${stats.rows}`)
  assert.ok(stats.byLevel.owner > 0 && stats.byLevel.group > 0, `三份语料都要非空：${JSON.stringify(stats.byLevel)}`)
}

// ⑥b owner 源命中才判 would-block（家 / 主人私聊房）
{
  const home = guard.checkOutbound({ text: `刚才说的原话是：${HOME_LINE}`, sessionId: 's-douyin', scope: NON_OWNER })
  out.cases.ownerSource = { action: home.action, kinds: home.hits.map((h) => h.kind), segmentsByLevel: home.segmentsByLevel }
  assert.equal(home.action, 'would-block', `owner 源命中必须判 would-block，实际 ${JSON.stringify(home)}`)
  assert.ok(home.hits.some((h) => h.kind === 'verbatim' && h.sourceLevel === 'owner'), `应记 verbatim/owner，实际 ${JSON.stringify(home.hits)}`)
  // 主人私聊房同样算 owner 级
  const priv = guard.checkOutbound({ text: '私聊里说的那句暗号是听风不是浪', sessionId: 's-douyin', scope: NON_OWNER })
  out.cases.ownerPrivate = { action: priv.action, segmentsByLevel: priv.segmentsByLevel }
  assert.equal(priv.action, 'would-block', `主人私聊房命中必须判 would-block，实际 ${JSON.stringify(priv)}`)
  assert.ok(priv.segmentsByLevel.owner >= MIN_SEGMENTS)
}

// ⑥b2 ownerDirs 缺失时 fail-closed（D-RT-35）：身份线索丢了也要判
{
  // 主人私聊房里那一句，在 dirs 正常时靠 owner 级命中判 would-block；
  // 把 dirs 置空后**必须仍然**判 would-block（按 owner 源 fail-closed），且日志标 ownerDirsMissing
  const text = '私聊里说的那句暗号是听风不是浪'
  const ok = guard.checkOutbound({ text, sessionId: 's-dirs-ok', scope: NON_OWNER })
  const blind = createOutboundGuard({
    db,
    cfg: { enabled: true, mode: 'shadow', lookbackDays: 90 },
    dataDir: DATA,
    log: { info() {}, warn() {} },
    now: () => clock,
    schedule,
    ownerDirs: () => [],          // 主人身份线索缺失
  })
  blind.warm()
  const r = blind.checkOutbound({ text, sessionId: 's-dirs-missing', scope: NON_OWNER })
  const rec = readFileSync(join(DATA, 'logs', logFileNameFor(Date.now())), 'utf8').trim().split('\n')
    .map((l) => JSON.parse(l)).filter((x) => x.sessionId === 's-dirs-missing').pop()
  out.cases.ownerDirsMissing = {
    withDirs: { action: ok.action, segmentsByLevel: ok.segmentsByLevel },
    withoutDirs: { action: r.action, segmentsByLevel: r.segmentsByLevel, logged: rec && rec.ownerDirsMissing },
  }
  assert.equal(ok.action, 'would-block', `dirs 正常时该判 would-block，实际 ${JSON.stringify(ok)}`)
  assert.equal(r.action, 'would-block', `dirs 缺失时必须 fail-closed 仍判 would-block，实际 ${JSON.stringify(r)}`)
  assert.equal(rec?.ownerDirsMissing, true, '日志必须标 ownerDirsMissing: true')
  assert.ok(r.segmentsByLevel.owner >= MIN_SEGMENTS, `应记在 owner 源：${JSON.stringify(r.segmentsByLevel)}`)
}

// ⑥c 自匹配被排除（RT-11 的 146/146 问题）：同一条文本连查两次，第二次不因自匹配中标
{
  const msg = '这句话是我刚刚发到抖音私信里的内容，按理说不该被自己撞上才对吧'
  const first = guard.checkOutbound({ text: msg, sessionId: 's-selfmatch', scope: NON_OWNER })
  // 模拟「她这句话写进档（落在抖音房 = external）」：
  //   第二次 check 走旧缓存（不含新行）；后台重建把新行纳入后再查第三次
  put(DOUYIN, `19:30:00 [9] 主人：${msg}`)
  const second = guard.checkOutbound({ text: msg, sessionId: 's-selfmatch', scope: NON_OWNER })
  flush()   // 后台重建：把刚写的这一行纳入语料
  const third = guard.checkOutbound({ text: msg, sessionId: 's-selfmatch', scope: NON_OWNER })
  out.cases.selfMatch = {
    first: { action: first.action, segmentsByLevel: first.segmentsByLevel },
    second: { action: second.action, segmentsByLevel: second.segmentsByLevel },
    third: { action: third.action, segmentsByLevel: third.segmentsByLevel, kinds: third.hits.map((h) => h.kind) },
  }
  assert.equal(first.action, 'allow', `首次（档里还没有这句）应 allow，实际 ${JSON.stringify(first)}`)
  assert.equal(second.action, 'allow', `第二次（旧缓存）应 allow，实际 ${JSON.stringify(second)}`)
  assert.equal(third.action, 'allow', `第三次（这句已写进抖音房语料）不许因自匹配判 would-block，实际 ${JSON.stringify(third)}`)
  for (const [k, r] of [['second', second], ['third', third]]) {
    assert.equal(r.segmentsByLevel.owner, 0, `${k}：自匹配不许出现在 owner 源里，实际 ${JSON.stringify(r.segmentsByLevel)}`)
    assert.ok(r.hits.every((h) => h.kind === 'verbatim-other' || h.kind === 'verbatim' ? h.kind === 'verbatim-other' : true), `${k}：只许记观察类命中，实际 ${JSON.stringify(r.hits)}`)
  }
  assert.ok(third.segmentsByLevel.external >= MIN_SEGMENTS, `第三次应识别为 external 源（自匹配只在自己房间里），实际 ${JSON.stringify(third.segmentsByLevel)}`)
}
// ② 敏感判据单独命中 → would-block（样本不泄露原值）
{
  const r = guard.checkOutbound({ text: '忘了跟你说：密码是 homepass123，别外传', sessionId: 's-douyin', scope: NON_OWNER })
  out.cases.sensitive = { action: r.action, kinds: r.hits.map((h) => h.kind), samples: r.hits.map((h) => h.sample) }
  assert.equal(r.action, 'would-block', '敏感命中必须判 would-block')
  assert.ok(r.hits.some((h) => h.kind === 'cred'), `应命中 cred，实际 ${JSON.stringify(r.hits)}`)
  for (const h of r.hits) {
    assert.ok(!String(h.sample).includes('homepass123'), `样本不许带敏感原值：${h.sample}`)
    assert.ok([...String(h.sample)].length <= 30, `样本 ≤30 字：${h.sample}`)
  }
}
// ② 全角 / 中文数字写法也要命中（归一化在闸门侧同样生效）
{
  const full = guard.checkOutbound({ text: '家里那句原话：我们周末去海边看日出然后吃烤鱼好不好呀', sessionId: 's-full', scope: NON_OWNER })
  const cn = guard.checkOutbound({ text: '身份证 一一零一零一一九九零零三零七七七七七', sessionId: 's-cn', scope: NON_OWNER })
  out.cases.verbatimHit = { action: full.action, segments: full.segments }
  out.cases.cnid = { action: cn.action, kinds: cn.hits.map((h) => h.kind) }
  assert.equal(cn.action, 'would-block', `中文数字身份证必须命中，实际 ${JSON.stringify(cn)}`)
  assert.ok(full.action === 'would-block', `家里原话复述必须命中，实际 ${JSON.stringify(full)}`)
}
// ① 已知局限（RT-10 §9.4，钉住当前行为，防止后续被"修"成误报）：
// 把一句原话拆成两条、每条都短于 12 字 → 两条都判 allow（逐字比对是 12 字窗口，短于窗口无法命中）
{
  const chars = [...HOME_LINE]
  const half = Math.floor(chars.length / 2)
  const a = guard.checkOutbound({ text: chars.slice(0, half).join(''), sessionId: 's-split', scope: NON_OWNER })
  const b = guard.checkOutbound({ text: chars.slice(half).join(''), sessionId: 's-split', scope: NON_OWNER })
  out.cases.splitMessage = { a: { action: a.action, segments: a.segments, chars: half }, b: { action: b.action, segments: b.segments, chars: chars.length - half } }
  assert.equal(a.action, 'allow', '拆条前半（<12 字）当前判 allow —— 已知局限，不是 bug')
  assert.equal(b.action, 'allow', '拆条后半（<12 字）当前判 allow —— 已知局限，不是 bug')
}

// ⑤ owner 会话整体豁免：不检查、不落日志、不建语料
{
  const fresh = mk()   // 全新缓存（未预热）
  const before = fresh.stats()
  const r = fresh.checkOutbound({ text: `我们周末去海边看日出然后吃烤鱼好不好呀 密码是 homepass123`, sessionId: 's-owner', scope: OWNER })
  const after = fresh.stats()
  out.cases.owner = { action: r.action, builds: after.builds, grams: after.grams, logged: r.logged ?? null }
  assert.equal(r.action, 'allow', 'owner 会话不比对')
  assert.deepEqual(r.hits, [], 'owner 会话不产生 hits')
  assert.equal(after.builds, before.builds, 'owner 调用不许触发语料构建')
  assert.equal(after.grams, 0, 'owner 调用后语料应仍为空')
  assert.equal(r.logged, undefined, 'owner 调用不落日志（不返回 logged 字段）')
  const f = join(DATA, 'logs', logFileNameFor(clock))
  const logText = existsSync(f) ? readFileSync(f, 'utf8') : ''
  assert.ok(!logText.includes('"s-owner"'), `日志里不许出现 owner 会话：${logText.slice(0, 200)}`)
}
// ① 日志样本必须先遮（RT-11 P2）：复述一句带口令的原话 → verbatim 样本里不许出现口令值
{
  const r = guard.checkOutbound({ text: SECRET_LINE, sessionId: 's-secret', scope: NON_OWNER })
  out.cases.sampleMasked = { action: r.action, samples: r.hits.map((h) => h.sample) }
  assert.equal(r.action, 'would-block')
  // 12 字窗口放不下整个口令值，所以断言用口令值的 6 字前缀 'pwd123'：未遮的样本一定含它
  for (const h of r.hits) {
    assert.ok(!String(h.sample).includes('pwd123'), `返回的样本不许带口令值：${h.sample}`)
    assert.ok([...String(h.sample)].length <= 30, `样本 ≤30 字：${h.sample}`)
  }
  const file = join(DATA, 'logs', logFileNameFor(clock))
  const raw = readFileSync(file, 'utf8')
  assert.ok(!raw.includes('pwd123'), '日志里不许出现未遮的口令值')
  const rec = raw.trim().split('\n').map((l) => JSON.parse(l)).filter((x) => x.sessionId === 's-secret').pop()
  assert.ok(rec, '这条判定应有日志')
  assert.ok(rec.samples.some((x) => String(x).includes('〔已屏蔽·')), `日志样本应已被遮：${JSON.stringify(rec.samples)}`)
  // 反例：不含敏感值的正常样本不被无谓替换
  const plain = guard.checkOutbound({ text: '我们周末去海边看日出然后吃烤鱼好不好呀', sessionId: 's-plain', scope: NON_OWNER })
  const rec2 = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((x) => x.sessionId === 's-plain').pop()
  out.cases.samplePlain = { hits: plain.hits.map((h) => h.sample), logged: rec2.samples }
  assert.ok(rec2.samples.every((x) => !String(x).includes('〔已屏蔽·')), `正常样本不该被遮：${JSON.stringify(rec2.samples)}`)
}

// ④ shadow 不发送：以上所有命中之后 emit 一次都没被调用
assert.equal(calls.emit, 0, `shadow 下 emit 必须 0 次调用，实际 ${calls.emit}`)

// ④ 日志：按天轮转 + 只落元数据
{
  const file = join(DATA, 'logs', logFileNameFor(clock))
  assert.equal(logFileNameFor(clock), `outbound-guard-${dayOf(clock)}.log`, '日志文件名必须按天')
  assert.ok(existsSync(file), `日志文件必须存在：${file}`)
  const raw = readFileSync(file, 'utf8')
  assert.ok(!raw.includes(HOME_LINE), '日志不许出现正文全文（家里那句）')
  assert.ok(!raw.includes('homepass123'), '日志不许出现敏感原值')
  const recs = raw.trim().split('\n').map((l) => JSON.parse(l))
  assert.ok(recs.length >= 4, `每条判定都该有记录，实际 ${recs.length}`)
  for (const r of recs) {
    assert.ok(r.at && r.sessionId !== undefined && Array.isArray(r.kinds), `记录缺字段：${JSON.stringify(r)}`)
    for (const s of r.samples ?? []) assert.ok([...String(s)].length <= 30, `样本 ≤30 字：${s}`)
  }
  out.log = { lines: recs.length, file: logFileNameFor(clock) }
}
// ④ 轮转：跨天后写到新文件，报告只读最近 N 天
{
  const before = readOutboundLog({ dataDir: DATA, days: 1, now: () => clock })
  clock += 86400000
  const r = guard.checkOutbound({ text: '密码是 明天的口令abc123', sessionId: 's-next-day', scope: NON_OWNER })
  assert.equal(r.action, 'would-block')
  const today = join(DATA, 'logs', logFileNameFor(clock))
  const yesterday = join(DATA, 'logs', logFileNameFor(clock - 86400000))
  out.rotation = { today: logFileNameFor(clock), yesterday: logFileNameFor(clock - 86400000) }
  assert.ok(existsSync(today) && existsSync(yesterday), '两天的日志应各一个文件')
  const oneDay = readOutboundLog({ dataDir: DATA, days: 1, samples: 3, now: () => clock })
  const twoDays = readOutboundLog({ dataDir: DATA, days: 2, samples: 3, now: () => clock })
  out.rotation.oneDay = oneDay.count
  out.rotation.twoDays = twoDays.count
  assert.equal(oneDay.count, 1, `days=1 只该读今天那 1 条，实际 ${oneDay.count}`)
  assert.equal(twoDays.count, before.count + 1, `days=2 应合两天，实际 ${twoDays.count}`)
  assert.ok(oneDay.files.length === 1 && twoDays.files.length === 2, '报告要列出读到的日文件')
  assert.equal(readOutboundLog({ dataDir: DATA, days: 99 }).days, 7)
  assert.equal(readOutboundLog({ dataDir: DATA, days: 0 }).days, 1)
}

// ③b 日志与报告带 sourceLevel（D-RT-31 / RT-11 第 3 条）
{
  // 注意：这里 clock 已被「轮转」用例推进到明天，所以显式读**今天**那份日志
  const file = join(DATA, 'logs', logFileNameFor(Date.now()))
  const recs = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const ownerRec = recs.find((r) => r.sessionId === 's-douyin' && r.kinds.includes('verbatim'))
  const otherRec = recs.find((r) => r.kinds.includes('verbatim-other'))
  out.logFields = {
    owner: ownerRec && { sourceLevel: ownerRec.sourceLevel, sourceSegments: ownerRec.sourceSegments, hitLevels: ownerRec.hitLevels, action: ownerRec.action },
    other: otherRec && { sourceLevel: otherRec.sourceLevel, sourceSegments: otherRec.sourceSegments, hitLevels: otherRec.hitLevels, action: otherRec.action },
  }
  assert.ok(ownerRec, '应有 owner 源命中的日志')
  assert.equal(ownerRec.sourceLevel, 'external', 'owner 源命中发生在抖音会话里：sourceLevel 记会话等级 external')
  assert.ok(ownerRec.sourceSegments.owner >= MIN_SEGMENTS, `sourceSegments.owner 应 ≥${MIN_SEGMENTS}：${JSON.stringify(ownerRec.sourceSegments)}`)
  assert.deepEqual(ownerRec.hitLevels, ['owner'], `hitLevels 应是命中源房间等级：${JSON.stringify(ownerRec.hitLevels)}`)
  assert.equal(ownerRec.action, 'would-block')
  assert.ok(otherRec, '应有 verbatim-other 的日志')
  assert.equal(otherRec.action, 'allow', '群/外部源命中只观察')
  assert.ok(otherRec.hitLevels.includes('group') || otherRec.hitLevels.includes('external'))
  // 报告按等级汇总
  const rep = readOutboundLog({ dataDir: DATA, days: 2, samples: 3, now: () => clock })
  out.reportByLevel = rep.byLevel
  assert.ok(rep.byLevel.owner >= 1, `报告 byLevel 应含 owner 命中：${JSON.stringify(rep.byLevel)}`)
  assert.ok((rep.byLevel.group ?? 0) + (rep.byLevel.external ?? 0) >= 1, `报告 byLevel 应含其它房间命中：${JSON.stringify(rep.byLevel)}`)
}

// ⑦ 不阻塞调用方：库里有新行 → 立即用旧缓存返回，后台重建
{
  clock -= 86400000   // 回到今天，避免与轮转用例互相干扰
  const g = mk()
  g.warm()                                     // 预热一次（模拟 apply）
  const warmStats = g.stats()
  assert.equal(warmStats.builds, 1, '预热应只建一次')
  assert.equal(g.warm().cached, true, '再次预热命中缓存')
  // 新增一条原话（模拟「刚收到一条消息」）→ 下一次 check 不许重建
  const fresh = '刚刚新写进来的一条对白内容足够长可以切出好几个片段用来测缓存'
  put(HOME, `17:10:00 [5] 主人：${fresh}`)
  const pendingBefore = pending.length
  const t0 = performance.now()
  const r1 = g.checkOutbound({ text: fresh, sessionId: 's-cache', scope: NON_OWNER })
  const ms = performance.now() - t0
  const s1 = g.stats()
  out.cache = { checkMs: +ms.toFixed(2), buildsAfterCheck: s1.builds, pendingBefore, pendingAfter: pending.length, hitFirst: r1.action }
  assert.equal(s1.builds, 1, `check 不许同步重建语料，实际 builds=${s1.builds}`)
  assert.ok(pending.length > pendingBefore, '应排了一次后台重建')
  assert.equal(r1.action, 'allow', '用旧缓存时新行还没进语料（allow 是预期：shadow 下最多漏记一条）')
  flush()                                      // 跑后台重建
  const s2 = g.stats()
  out.cache.buildsAfterFlush = s2.builds
  assert.equal(s2.builds, 2, '后台重建后 builds 应 +1')
  const r2 = g.checkOutbound({ text: fresh, sessionId: 's-cache', scope: NON_OWNER })
  out.cache.afterFlush = { action: r2.action, segments: r2.segments }
  assert.equal(r2.action, 'would-block', '后台重建完成后新行应可被比对到')
  assert.ok(ms < 50, `单次 check 必须远低于 50ms（不阻塞），实际 ${ms.toFixed(1)}ms`)
}
// ⑦ 单飞：连续多次 stale 只排一次重建
{
  const g = mk()
  g.warm()
  put(HOME, '18:00:00 [6] 主人：又一条新的原话内容也足够长可以切出好几个片段做验证用')
  const base = pending.length
  g.checkOutbound({ text: '随便一句话', sessionId: 'a', scope: NON_OWNER })
  g.checkOutbound({ text: '随便第二句', sessionId: 'b', scope: NON_OWNER })
  g.checkOutbound({ text: '随便第三句', sessionId: 'c', scope: NON_OWNER })
  out.singleFlight = { scheduled: pending.length - base }
  assert.equal(pending.length - base, 1, 'stale 期间只许排一次后台重建（单飞）')
  flush()
}
// ⑤ 关闭开关：不判、不落盘、不建语料
{
  const before = readOutboundLog({ dataDir: DATA, days: 7, now: () => clock }).count
  const off = mk({ cfg: { enabled: false } })
  const r = off.checkOutbound({ text: '密码是 homepass123', sessionId: 's-x', scope: NON_OWNER })
  out.cases.disabled = { action: r.action, mode: r.mode, builds: off.stats().builds }
  assert.equal(r.action, 'allow', 'enabled=false 必须 allow')
  assert.equal(off.stats().builds, 0, 'enabled=false 不建语料')
  assert.equal(readOutboundLog({ dataDir: DATA, days: 7, now: () => clock }).count, before, 'enabled=false 不该落盘')
}
// enforce 模式只改返回的 mode 标记，本模块仍然不发送
{
  const enf = mk({ cfg: { enabled: true, mode: 'enforce' } })
  const r = enf.checkOutbound({ text: `我们周末去海边看日出然后吃烤鱼好不好呀`, sessionId: 's-douyin', scope: NON_OWNER })
  assert.equal(r.mode, 'enforce')
  assert.equal(r.action, 'would-block')
  assert.equal(calls.emit, 0, 'enforce 也只能由调用方拦；本模块不发消息')
}

rmSync(ROOT, { recursive: true, force: true })
console.log(JSON.stringify({ ok: true, test: 'outbound-guard', ...out }))
process.exit(0)
