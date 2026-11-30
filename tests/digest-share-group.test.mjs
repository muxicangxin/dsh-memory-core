/**
 * B-5 / D23=A：**非 owner 会话也注入跨房摘要**（「我要的是记忆共享」）。
 *
 * 隐私边界（本文件的核心）：摘要**只含**主人原话（`person_id='person:owner'`）+ 她自己的行
 * （`self` / `self-thought`）；**第三方（群友 / 陌生人）一行都不进** —— 既不进正文，也不出计数提示行。
 * 断言方式：群友行里放一个**唯一标记词**，注入文本里出现它就红（只靠自觉不算数）。
 *
 * 另外钉：每条带来源前缀（`[家]` / `[私聊·<号>]` / `[群·<群号>]`）、正文过 `maskSensitive()`、
 * 预算 ≤250 字（12h 窗口）、空内容不注入、owner 会话维持原摘要（内容与 buildDigest 一字不差）。
 */
import assert from 'node:assert'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const DIR = '/tmp/dy-digest-share-' + process.pid
process.env.DY_MEMORY_DIR = DIR
rmSync(DIR, { recursive: true, force: true })

const { openDb } = await import('../lib/store/db.js')
const { RawArchive } = await import('../lib/ingest/archive.js')
const { bigrams } = await import('../lib/store/fts.js')
const { dayOf } = await import('../lib/adapter/timefmt.js')
const { buildDigest, buildSharedDigest, DIGEST_SHARE_BUDGET, DIGEST_SHARE_BUDGET: BUDGET } = await import('../lib/inject/digest.js')
const { digestShareMode } = await import('../lib/config.js')

const { db } = openDb(DIR)
new RawArchive({
  db,
  dir: join(DIR, 'raw'),
  cwdPrefixes: ['/sdcard/DSHA/渠道', '/root/qq-agent/QQ会话', '/sdcard/DSHA/生活/数据/home'],
  log: { info() {}, warn() {} },
})

const HOME = '/sdcard/DSHA/生活/数据/home'
const GROUP_A = '/sdcard/DSHA/渠道/qq-群/10000000101'
const PRIVATE_OTHER = '/sdcard/DSHA/渠道/qq-私聊/9100000001'
const day = dayOf(Date.now())
const now = Date.now()

// 群友/陌生人的唯一标记（**绝不许**出现在摘要里）
const GROUP_MARK = '群友暗号ZQX'
const STRANGER_MARK = '陌生人暗号ZQX'
// 主人的敏感值：口令 + 身份证（读取/摘要侧都要遮）
const ID_CARD = '110101199001011234'

const COLS = new Set(db.prepare('PRAGMA table_info(raw_meta)').all().map((c) => String(c.name)))
let line = 0
const put = (cwd, role, text, { person = '', at = null } = {}) => {
  line += 1
  const rec = { day, file: 'd/x.md', line_no: line, seq: line, role, speaker: role === 'user' ? 'user' : '', channel: 'qq', tombstone: 0, chars: text.length, raw_text: text, at: at ?? (now - 3600000 + line * 1000), extra: '{}', cwd }
  if (COLS.has('person_id')) rec.person_id = person
  if (COLS.has('thread_id')) rec.thread_id = ''
  if (COLS.has('speaker_id')) rec.speaker_id = ''
  const names = Object.keys(rec)
  const id = Number(db.prepare(`INSERT INTO raw_meta(${names.join(',')}) VALUES(${names.map(() => '?').join(',')})`).run(...names.map((n) => rec[n])).lastInsertRowid)
  db.prepare('INSERT INTO raw_fts(rowid,text) VALUES(?,?)').run(id, bigrams(text))
  return id
}

// 主人（person:owner）在家的原话：含一句敏感值
put(HOME, 'user', '家里说过：晚上一起把那个网站收尾，别熬夜', { person: 'person:owner' })
put(HOME, 'user', `家里还说过口令 abc12345 和身份证 ${ID_CARD} 的事`, { person: 'person:owner' })
// 她自己在家说的话
put(HOME, 'self', '我记得网站首页还差一张图')
// 群友的行（唯一标记，必须被挡）
put(GROUP_A, 'user', `群友说了一堆 ${GROUP_MARK} 的内容`, { person: 'person:contact:qq:group:10000000101' })
// 陌生人在他人私聊里说的（唯一标记，必须被挡）
put(PRIVATE_OTHER, 'user', `陌生人说 ${STRANGER_MARK} 不要外传`, { person: 'person:contact:qq:9100000001' })

const handlers = {}
const registered = {}
const services = new Map()
const ctx = {
  get(n) {
    if (n === 'tools') return { register: (d) => { registered[d.name] = d } }
    if (n === 'systemPrompt') return { context: () => () => {} }
    if (n === 'agents') return { list: () => [] }
    return services.get(n)
  },
  on(e, f) { handlers[e] = f },
  provide(n, v) { services.set(n, v); return () => services.delete(n) },
  logger: { info() {}, warn() {} },
}
const OWNER_QQ = '1000000001'
const mod = await import('../lib/index.js')
mod.apply(ctx, { ownerQQ: OWNER_QQ, trustedDirs: [HOME] })

const mount = (cwd, sid) => {
  const caps = []
  const agent = { session: { header: { cwd, id: sid } }, ctx: { systemPrompt: { context: (c) => { caps.push(c); return () => {} } } } }
  handlers['agent/created']({ agent })
  return caps
}
const digestOf = (caps) => caps.find((c) => c.name === 'dy-digest')?.text?.() ?? ''

const out = { test: 'digest-share-group', day, budget: BUDGET }

// ① 群会话：注入跨房摘要（含主人原话 + 她自己的行），第三方一行不进
{
  const caps = mount(GROUP_A, 's-group')
  const text = digestOf(caps)
  out.group = { chars: text.length, text }
  assert.ok(text, '群会话必须注册 dy-digest（D23=A）')
  assert.ok(text.length <= DIGEST_SHARE_BUDGET, `群摘要 ≤${DIGEST_SHARE_BUDGET} 字，实际 ${text.length}`)
  assert.ok(text.includes('[家]'), '应带 [家] 来源前缀')
  assert.ok(text.includes('晚上一起把那个网站收尾'), '应含主人的原话（跨房共享）')
  assert.ok(text.includes('我记得网站首页'), '应含她自己在家说过的一句')
  // 隐私边界：第三方一行都不进（唯一标记词是反向断言）
  assert.ok(!text.includes(GROUP_MARK), `群友的原话不许进摘要（出现「${GROUP_MARK}」即泄露）`)
  assert.ok(!text.includes(STRANGER_MARK), '陌生人的原话不许进摘要')
  assert.ok(!text.includes('群友'), '摘要里不该出现「群友」字样（第三方整段被排除）')
  // 敏感值遮盖
  assert.ok(!text.includes(ID_CARD), '身份证号必须被遮盖')
  assert.ok(!text.includes('abc12345'), '口令值必须被遮盖')
  assert.ok(text.includes('〔已屏蔽·'), '应出现遮盖占位符')
  // 日志留痕
  const logFile = join(DIR, 'logs', 'memory.log')
  assert.equal(existsSync(logFile), true, '应有 memory.log')
  const logs = readFileSync(logFile, 'utf8')
  assert.match(logs, /群摘要已注入（.+?，\d+ 字，来源 .*\[家\].*，第三方 0 行）/, '应写「群摘要已注入（cwd，字数，来源…，第三方 0 行）」')
}

// ② 他人私聊房（external）：同样成立，且陌生人的行不进
{
  const caps = mount(PRIVATE_OTHER, 's-private')
  const text = digestOf(caps)
  out.private = { chars: text.length, text }
  assert.ok(text, '他人私聊房也要有摘要')
  assert.ok(text.length <= DIGEST_SHARE_BUDGET)
  assert.ok(text.includes('[家]') && text.includes('晚上一起把那个网站收尾'))
  assert.ok(!text.includes(STRANGER_MARK), '陌生人自己的原话不许回流进摘要')
  assert.ok(!text.includes(GROUP_MARK), '群友的原话也不许进')
}

// ③ owner 会话：维持原摘要（与 buildDigest 一字不差）
{
  const caps = mount(HOME, 's-owner')
  const text = digestOf(caps)
  const expect = buildDigest(db, {
    cfg: { digest: { ownerPersonIds: [] } },
    owner: { ownerQQ: OWNER_QQ, ownerPrivateDir: `/root/qq-agent/QQ会话/私聊_${OWNER_QQ}` },
    trustedDirs: [HOME],
  })
  out.owner = { chars: text.length, same: text === expect }
  assert.ok(text, 'owner 会话仍要注入摘要')
  assert.equal(text, expect, 'owner 摘要必须与 buildDigest 原样一致（本包不改 home 行为）')
  // owner 摘要按设计是能看到群上下文的（那是 owner 视图），这里只钉「没被群摘要替换」
  assert.ok(text.includes('【家】'), 'owner 摘要结构不变（【家】段）')
}

// ④ 档位：self = 只她自己的行；off 的语义见 config 断言 + 独立集成测试
{
  const selfOnly = buildSharedDigest(db, { mode: 'self' })
  out.self = { chars: selfOnly.chars, text: selfOnly.text, ownerLines: selfOnly.ownerLines, selfLines: selfOnly.selfLines }
  assert.ok(selfOnly.text.includes('我记得网站首页'), 'self 档应含她自己的行')
  assert.ok(!selfOnly.text.includes('晚上一起把那个网站收尾'), 'self 档不含主人原话')
  assert.equal(selfOnly.ownerLines, 0)
  assert.ok(selfOnly.selfLines > 0)
  // 第三方仍然不进
  assert.ok(!selfOnly.text.includes(GROUP_MARK) && !selfOnly.text.includes(STRANGER_MARK))

  assert.equal(digestShareMode({}), 'full', '默认 full')
  assert.equal(digestShareMode({ digest: { shareToGroup: 'self' } }), 'self')
  assert.equal(digestShareMode({ digest: { shareToGroup: 'OFF' } }), 'off', '大小写不敏感')
  assert.equal(digestShareMode({ digest: { shareToGroup: '乱写' } }), 'full', '非法值回落 full')
}

// ⑤ 空数据：窗口内没有主人行 → 不注入空块、不抛
{
  const empty = buildSharedDigest(db, { now: now + 48 * 3600 * 1000 })
  out.empty = { text: empty.text, chars: empty.chars }
  assert.equal(empty.text, '', '窗口为空时不产出任何文本')
  assert.doesNotThrow(() => buildSharedDigest(db, { now: now + 48 * 3600 * 1000 }))
  // 新建一个空库也一样
  const DIR2 = DIR + '-empty'
  rmSync(DIR2, { recursive: true, force: true })
  const { openDb: openDb2 } = await import('../lib/store/db.js')
  const { RawArchive: RA2 } = await import('../lib/ingest/archive.js')
  const { db: db2 } = openDb2(DIR2)
  new RA2({ db: db2, dir: join(DIR2, 'raw'), cwdPrefixes: ['/sdcard/DSHA/渠道'], log: { info() {}, warn() {} } })
  const e2 = buildSharedDigest(db2, {})
  out.emptyFreshDb = { text: e2.text }
  assert.equal(e2.text, '', '空库不产出文本')
}

// ⑥ 预算：行很多时也必须 ≤250 字（且表头计入）
{
  for (let i = 0; i < 40; i++) put(HOME, 'user', `主人今天第${i}句话：我们在说很长的内容反复出现很多很多字`, { person: 'person:owner', at: now - 1000 - i * 10 })
  const big = buildSharedDigest(db, {})
  out.bigBudget = { chars: big.chars, lines: big.text.split('\n').length }
  assert.ok(big.chars <= DIGEST_SHARE_BUDGET, `预算必须 ≤${DIGEST_SHARE_BUDGET}，实际 ${big.chars}`)
  assert.ok(big.thirdPartyLines === 0, '第三方行数恒 0')
}

console.log(JSON.stringify({ ok: true, ...out }))
process.exit(0)
