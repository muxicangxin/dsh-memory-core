/**
 * P2 人粒度（task-8，主人 2026-11-28 裁定 D11=A / D12=A / D14=C）
 *
 * 三件同源，共用一份判定：`lib/owner-person.js`（摘要与日结都调它）。本测试覆盖任务卡要求的四类：
 *   ① 主人 / 第三方 / 她自己的行三类判定（含 alias 配置）；
 *   ② 摘要 D11=A：第三方只计数、原文不进正文；提示行不参与预算裁剪；
 *   ③ 群聊 D12=A：群友标签 + 群根房按群号拆段 + `群·未知` 兜底；
 *   ④ 日结 D14=C：按人粒度取数（不再依赖 ownerCwds 是否为空），以及 `identityMode:'cwd'` 回滚开关。
 *
 * 全部在隔离目录跑（DY_MEMORY_DIR → mkdtemp），**不打开生产库**。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const DIR = mkdtempSync(join(tmpdir(), 'dy-p2-person-'))
process.env.DY_MEMORY_DIR = DIR

const { openDb } = await import('../lib/store/db.js')
const { buildDigest, DIGEST_BUDGET, groupSegmentLabel, renderThirdPartyNotice } = await import('../lib/inject/digest.js')
const { classifyPersonRow, isOwnerPersonRow, ownerPersonIdsOf, ownerPersonSql, groupIdOfPerson, personSourceLabel, isHardPersonId, rejectedOwnerPersonIdsOf } = await import('../lib/owner-person.js')
const { gatherWindow, dailyConsolidate } = await import('../lib/consolidate/daily.js')

const HOME = '/sdcard/DSHA/生活/数据/home'
const QQ = '/sdcard/DSHA/渠道/qq'
const GROUP_ROOT = '/sdcard/DSHA/渠道/qq-群'
const EMAIL = '/sdcard/DSHA/渠道/email'

let dbSeq = 0
/** 手工建 raw_meta（带 person_id，模拟生产库；不给 person_id 列的兼容分支见用例 ⑧） */
function makeDb({ withPerson = true } = {}) {
  const db = openDb(join(DIR, `db-${++dbSeq}`)).db
  db.exec(`CREATE TABLE IF NOT EXISTS raw_meta (
    id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT, file TEXT, line_no INTEGER,
    seq INTEGER, role TEXT, speaker TEXT, channel TEXT, tombstone INTEGER DEFAULT 0,
    chars INTEGER DEFAULT 0, raw_text TEXT DEFAULT '', at INTEGER, extra TEXT DEFAULT '{}', cwd TEXT DEFAULT '',
    ${withPerson ? 'person_id TEXT DEFAULT \'\',' : ''} speaker_id TEXT DEFAULT '')`)
  return db
}
let rowSeq = 0
/** withPerson:false = 模拟没有 person_id 列的老库（写入端也不会写这一列） */
const put = (db, { cwd = HOME, role = 'user', person = 'person:owner', text = '', at = Date.now(), withPerson = true }) => {
  rowSeq += 1
  if (withPerson) {
    db.prepare(`INSERT INTO raw_meta(day,file,line_no,seq,role,speaker,channel,tombstone,chars,raw_text,at,extra,cwd,person_id)
      VALUES('2026-11-28','d/x.md',?,?,?,'','qq',0,?,?,?,'{}',?,?)`)
      .run(rowSeq, rowSeq, role, text.length, text, at, cwd, person)
  } else {
    db.prepare(`INSERT INTO raw_meta(day,file,line_no,seq,role,speaker,channel,tombstone,chars,raw_text,at,extra,cwd)
      VALUES('2026-11-28','d/x.md',?,?,?,'','qq',0,?,?,?,'{}',?)`)
      .run(rowSeq, rowSeq, role, text.length, text, at, cwd)
  }
}

// ── ① 三类行判定（isOwnerPersonRow 是任务卡点名的共享入口）────────────────────
test('① 人粒度判定：主人 / 第三方 / 她自己的行', () => {
  const owner = { role: 'user', person_id: 'person:owner' }
  const third = { role: 'user', person_id: 'person:contact:qq:9100000001' }
  const self = { role: 'self', person_id: '' }
  const thought = { role: 'self-thought', person_id: '' }
  const unknown = { role: 'user', person_id: '' }
  const tool = { role: '具', person_id: '' }

  assert.equal(classifyPersonRow(owner).kind, 'owner')
  assert.equal(classifyPersonRow(third).kind, 'third')
  assert.equal(classifyPersonRow(self).kind, 'self', '她的行 person_id 恒为空，必须按 role 算她')
  assert.equal(classifyPersonRow(thought).kind, 'self')
  assert.equal(classifyPersonRow(unknown).kind, 'unknown', '身份没解析出来 ≠ 主人')
  assert.equal(classifyPersonRow(tool).kind, 'other')

  assert.equal(isOwnerPersonRow(owner), true)
  assert.equal(isOwnerPersonRow(self), true)
  assert.equal(isOwnerPersonRow(thought), true)
  assert.equal(isOwnerPersonRow(third), false)
  assert.equal(isOwnerPersonRow(unknown), false, '未知不得算主人（否则又是冒认）')
  assert.equal(isOwnerPersonRow({ role: 'user', person_id: 'person:contact:qq:group:10000000101' }), false, '群友是群级身份，不是主人')
  assert.equal(groupIdOfPerson('person:contact:qq:group:10000000101'), '10000000101')
  assert.equal(groupIdOfPerson('person:owner'), '')
})

// ── ② 主人身份集：默认空 + 只认硬身份 + 名称类被拒（RT-05 修 2）──────────────
test('② 主人身份集默认空；只认硬身份（号/邮箱/机器 id），名称类写了也拒', () => {
  const dflt = ownerPersonIdsOf({})
  assert.deepEqual(dflt, ['person:owner'], '默认不预置任何别名（抖音显示名不唯一，谁改昵称都能冒充）')

  // 硬身份：数字号 / 邮箱。
  // D-RT-34 / D15：`dmc_*` 会话 id 与 `notify:*` 通知 id **不是**硬身份 —— 它们指不到确定的人
  // （`dmc_*` 本质是名称的哈希，谁都能把昵称改成同一个；通知 id 只代表一条通知）。
  const hard = ownerPersonIdsOf({ digest: { ownerPersonIds: [
    'person:contact:qq:9100000001',
    'person:contact:email:someone@example.invalid',
    'person:contact:qq:dmc_8588b83db302',
    'person:contact:qq:notify:ntf_1518052cf213',
  ] } })
  assert.ok(hard.includes('person:owner'), 'person:owner 永远在内')
  assert.deepEqual(hard.slice(1), [
    'person:contact:qq:9100000001',
    'person:contact:email:someone@example.invalid',
  ])
  for (const pid of ['person:contact:qq:dmc_8588b83db302', 'person:contact:qq:notify:ntf_1518052cf213']) {
    assert.equal(isHardPersonId(pid), false, `不许是硬身份：${pid}`)
    assert.equal(classifyPersonRow({ role: 'user', person_id: pid }, { digest: { ownerPersonIds: [pid] } }).kind, 'third', `配了也不许判 owner：${pid}`)
  }

  // 名称类：中文昵称 / 短显示名 / 群级 person —— 一律拒，并可在 rejected 里看到
  const cfgNames = { digest: { ownerPersonIds: [
    'person:contact:qq:样例主号', 'person:contact:qq:半夏动漫',
    'person:contact:qq:douyin', 'person:contact:qq:group:10000000101',
    'person:contact:qq:9100000001',
  ] } }
  assert.deepEqual(ownerPersonIdsOf(cfgNames), ['person:owner', 'person:contact:qq:9100000001'])
  assert.deepEqual(rejectedOwnerPersonIdsOf(cfgNames), [
    'person:contact:qq:样例主号', 'person:contact:qq:半夏动漫',
    'person:contact:qq:douyin', 'person:contact:qq:group:10000000101',
  ])
  assert.equal(isHardPersonId('person:owner'), true)
  assert.equal(isHardPersonId('person:contact:qq:9100000001'), true)
  assert.equal(isHardPersonId('person:contact:qq:样例主号'), false)
  assert.equal(isHardPersonId('person:contact:qq:group:10000000101'), false, '群级 person 永远不是某个人')

  // SQL 片段与 JS 判定同口径（只出现硬身份）
  const { sql, args } = ownerPersonSql(cfgNames)
  assert.match(sql, /person_id IN \(\?,\?\)/)
  assert.deepEqual(args, ['person:owner', 'person:contact:qq:9100000001'])
})

// ── ②b 冒名反例（RT-05 修 2）：同名两条行不能被都认成主人 ────────────────────
test('②b 冒名反例：陌生人把昵称改成同一个名字，两条行都只计数（不当主人）', () => {
  const db = makeDb()
  const now = Date.now()
  const NAME = 'person:contact:qq:样例主号'
  // 同一个人身份 id：一行是主人在抖音说的话，一行是冒充者（同 id 同 cwd，行级无法区分）
  // 生产形态：抖音私信的行落在「家」汇总房里（渠道/douyin 不是摘要房间）
  put(db, { cwd: HOME, role: 'user', person: NAME, text: '主人-真·抖音私信哨兵A', at: now - 2000 })
  put(db, { cwd: HOME, role: 'user', person: NAME, text: '冒充者-哨兵B', at: now - 1000 })
  const cfg = { digest: { ownerPersonIds: [NAME] } }  // 就算配置显式写了这个名字
  const d = buildDigest(db, { now, cfg })
  assert.ok(!d.includes('哨兵A') && !d.includes('哨兵B'), '两条都不许进正文（名称不唯一，认了就是冒名）：' + d)
  assert.ok(d.includes('有 2 条'), '两条都只计数：' + d)
  assert.equal(classifyPersonRow({ role: 'user', person_id: NAME }, cfg).kind, 'third')
  // D-RT-34 / D15：配 `dmc_*` 会话 id **也不算**主人 —— 它是名称的哈希，指不到确定的人
  const cfgDmc = { digest: { ownerPersonIds: ['person:contact:qq:dmc_8588b83db302'] } }
  assert.equal(classifyPersonRow({ role: 'user', person_id: 'person:contact:qq:dmc_8588b83db302' }, cfgDmc).kind, 'third')
})

// ── ③ 摘要 D11=A：主人/她进正文，第三方与「身份未知」只计数 ──────────────────
test('③ 摘要按人过滤：第三方原文一个字符都不进正文，只留计数提示行', () => {
  const db = makeDb()
  const now = Date.now()
  put(db, { cwd: HOME, role: 'user', person: 'person:owner', text: '家里说想看海', at: now - 9000 })
  put(db, { cwd: HOME, role: 'self', person: '', text: '我说好', at: now - 8000 })
  put(db, { cwd: HOME, role: 'user', person: 'person:contact:qq:dmc_8588b83db302', text: '抖音私信机密SECRET1', at: now - 7000 })
  put(db, { cwd: HOME, role: 'user', person: 'person:contact:qq:notify:ntf_1518052cf213', text: '互动通知机密SECRET2', at: now - 6000 })
  put(db, { cwd: QQ, role: 'user', person: 'person:owner', text: 'qq说晚安', at: now - 5000 })
  put(db, { cwd: QQ, role: 'user', person: 'person:contact:qq:9100000001', text: '陌生人隐私SECRET3', at: now - 4000 })
  put(db, { cwd: EMAIL, role: 'user', person: 'person:contact:email:9100000002@qq.com', text: '别人邮件SECRET4', at: now - 3000 })
  put(db, { cwd: EMAIL, role: 'user', person: '', text: '身份没解析出来SECRET5', at: now - 2000 })

  const d = buildDigest(db, { now })
  assert.ok(d.includes('【家】') && d.includes('家里说想看海') && d.includes('我说好'), '主人与她的行要进正文：' + d)
  assert.ok(d.includes('【QQ】') && d.includes('qq说晚安'), '主人私聊要进正文：' + d)
  for (const secret of ['SECRET1', 'SECRET2', 'SECRET3', 'SECRET4', 'SECRET5']) {
    assert.ok(!d.includes(secret), `${secret} 不许进摘要（第三方 / 身份未知都只计数）：` + d)
  }
  assert.ok(d.includes('【第三方消息·原文不进摘要】'), '要有计数的提示行：' + d)
  assert.ok(d.includes('有 5 条'), '第三方 4 条 + 身份未知 1 条 = 5 条：' + d)
  assert.ok(d.includes('未知来源'), '「身份未知」也要在提示行里标出来（可审计，不是静默）：' + d)
  assert.ok(d.includes('互动通知'), '提示行给来源标签（不带正文）：' + d)
  assert.ok(!d.includes('9100000002@qq.com'), '提示行里的邮箱要脱敏：' + d)
  assert.ok(d.length <= DIGEST_BUDGET, `摘要仍 ≤${DIGEST_BUDGET}，实际 ${d.length}`)
})

test('③b 提示行不参与预算裁剪：提示行整段保留，正文先被裁', () => {
  const db = makeDb()
  const now = Date.now()
  for (const cwd of [HOME, QQ]) {
    for (let i = 0; i < 3; i++) put(db, { cwd, role: 'user', person: 'person:owner', text: `${cwd === HOME ? '家里' : '私聊'}第${i}句` + '今天聊了很多'.repeat(6), at: now - 1000 - i })
  }
  for (let i = 0; i < 6; i++) put(db, { cwd: HOME, role: 'user', person: `person:contact:qq:third${i}`, text: `第三方${i}机密X${i}`, at: now - 2000 - i })
  const d = buildDigest(db, { now })
  assert.ok(d.includes('【第三方消息·原文不进摘要】'), d)
  assert.ok(d.includes('有 6 条'), '计数完整（不被截断）：' + d)
  assert.ok(d.length <= DIGEST_BUDGET, `整段（含提示行）仍 ≤${DIGEST_BUDGET}，实际 ${d.length}`)
  assert.ok(d.trimEnd().endsWith(d.slice(d.lastIndexOf('【第三方消息'))), '提示行在末尾')
})

test('③c RT-05 修 1 反例：email 房的「身份未知」行不许进正文（改前会渲染成 未知：…)', () => {
  const db = makeDb()
  const now = Date.now()
  put(db, { cwd: EMAIL, role: 'user', person: '', text: '哨兵-未知身份-邮件正文-Qz1', at: now - 1000 })
  const d = buildDigest(db, { now })
  assert.ok(!d.includes('Qz1'), 'unknown 行正文一个字都不许进（D11=A「其余只计数」）：' + d)
  assert.ok(!d.includes('未知：'), '也不许以「未知：」渲染成正文行：' + d)
  assert.ok(d.includes('【第三方消息·原文不进摘要】有 1 条'), '只留计数：' + d)
  assert.ok(d.includes('未知来源'), '来源标「未知来源」：' + d)
})

test('③d 提示行渲染：来源去重、超 5 个合并计数、超占比退化成纯计数', () => {
  const notices = new Map([['a', 2], ['b', 1], ['c', 1], ['d', 1], ['e', 1], ['f', 1], ['g', 1]])
  const rooms = new Map([['家', 5], ['QQ', 3]])
  const full = renderThirdPartyNotice(notices, rooms, 400)
  assert.ok(full.includes('有 8 条'), full)
  assert.ok(full.includes('来自 a、'), full)
  assert.ok(full.includes('等 7 个来源'), '超过 5 个来源要合并计数：' + full)
  const tiny = renderThirdPartyNotice(notices, rooms, 20)
  assert.ok(tiny.length < full.length, `预算太小时退化成纯计数：${tiny}`)
  assert.ok(tiny.includes('有 8 条'), tiny)
  assert.equal(renderThirdPartyNotice(new Map(), rooms, 400), '', '没有第三方 → 不出提示行')
})

// ── ④ 群聊 D12=A：群友标签 + 群根房按群号拆段（RT-05 修 4：全号 + 每群保底）──
test('④ 群房：群友不再叫主人，按群号拆段，空 person_id 归「群·未知」', () => {
  const db = makeDb()
  const now = Date.now()
  put(db, { cwd: GROUP_ROOT, role: 'user', person: 'person:contact:qq:group:10000000101', text: '阿岚在群里说要去看海', at: now - 9000 })
  put(db, { cwd: GROUP_ROOT, role: 'user', person: 'person:contact:qq:group:10000000101', text: '群里第二句', at: now - 8500 })
  put(db, { cwd: GROUP_ROOT, role: 'user', person: 'person:contact:qq:group:900000003', text: '另一个群说周末聚', at: now - 8000 })
  put(db, { cwd: GROUP_ROOT, role: 'user', person: '', text: '无法归属群号的一句', at: now - 7000 })
  put(db, { cwd: GROUP_ROOT, role: 'self', person: '', text: '她自己在群里接话', at: now - 6000 })

  const d = buildDigest(db, { now })
  assert.ok(d.includes('【群】'), '群段仍在（群上下文要给她看）：' + d)
  assert.ok(d.includes('群友：阿岚在群里说要去看海'), '群友标签：' + d)
  assert.ok(!d.includes('主人：阿岚'), '群友绝不冒认主人：' + d)
  assert.ok(d.includes('[群·10000000101]'), `群号用全号（尾号会撞）：${d}`)
  assert.ok(d.includes('[群·900000003]'), `第二个群单独一段：${d}`)
  assert.ok(d.includes('另一个群说周末聚'), '第二个群的原话也要在：' + d)
  assert.ok(d.includes('[群·未知] 群友：无法归属群号的一句'), 'person_id 为空 → 群·未知：' + d)
  assert.ok(d.includes('她自己在群里接话'), '她自己的话要进（群·未知 段）：' + d)
  assert.equal(groupSegmentLabel('person:contact:qq:group:10000000101'), '群·10000000101')
  assert.equal(groupSegmentLabel(''), '群·未知')
})

test('④b 每个群各自限流：一个群刷屏不把另一个群挤掉', () => {
  const db = makeDb()
  const now = Date.now()
  for (let i = 0; i < 6; i++) put(db, { cwd: GROUP_ROOT, role: 'user', person: 'person:contact:qq:group:10000000101', text: `大群刷屏${i}`, at: now - 1000 - i })
  put(db, { cwd: GROUP_ROOT, role: 'user', person: 'person:contact:qq:group:900000003', text: '小群唯一一句', at: now - 9000 })
  const d = buildDigest(db, { now })
  assert.ok(d.includes('小群唯一一句'), '小群不被大群挤掉：' + d)
  const bigLines = (d.match(/大群刷屏/g) ?? []).length
  assert.equal(bigLines, 2, `每个群最多 2 条，实际 ${bigLines}：${d}`)
})

test('④c RT-05 修 4：4 个群时第 4 个群也必须有 1 条（旧实现会一条都不给）', () => {
  const db = makeDb()
  const now = Date.now()
  const gids = ['10000000101', '900000003', '111222333', '444555666']
  // 每个群都给 2 条候选；第 1 个群刷得最多，故意让它把「先到先得」的名额吃满
  for (let i = 0; i < 6; i++) put(db, { cwd: GROUP_ROOT, role: 'user', person: `person:contact:qq:group:${gids[0]}`, text: `G1刷屏${i}`, at: now - 100 - i })
  for (let i = 0; i < 2; i++) put(db, { cwd: GROUP_ROOT, role: 'user', person: `person:contact:qq:group:${gids[1]}`, text: `G2第${i}句`, at: now - 200 - i })
  for (let i = 0; i < 2; i++) put(db, { cwd: GROUP_ROOT, role: 'user', person: `person:contact:qq:group:${gids[2]}`, text: `G3第${i}句`, at: now - 300 - i })
  for (let i = 0; i < 2; i++) put(db, { cwd: GROUP_ROOT, role: 'user', person: `person:contact:qq:group:${gids[3]}`, text: `G4第${i}句`, at: now - 400 - i })
  const d = buildDigest(db, { now })
  for (const gid of gids) assert.ok(d.includes(`[群·${gid}]`), `四个群都要出现（缺 ${gid}）：` + d)
  for (const needle of ['G2第', 'G3第', 'G4第']) assert.ok(d.includes(needle), `每群至少 1 条（缺 ${needle}）：` + d)
  assert.ok(d.includes('G1刷屏'), '刷屏那个群也要出现（至少 1 条）：' + d)
  // 名额 6：4 群各 1 条 = 4，剩 2 → 按段序补给第 1、第 2 个群各自第 2 条
  assert.equal((d.match(/G1刷屏/g) ?? []).length, 2, `第 1 个群拿到第 2 条：${d}`)
  assert.equal((d.match(/G2第/g) ?? []).length, 2, `第 2 个群拿到第 2 条：${d}`)
  assert.equal((d.match(/G3第/g) ?? []).length, 1, `第 3 个群只有 1 条（名额用完）：${d}`)
  assert.equal((d.match(/G4第/g) ?? []).length, 1, `第 4 个群只有 1 条（名额用完）：${d}`)
  assert.ok(!d.includes('G3第1句') && !d.includes('G4第1句'), '名额用完后不再补第 2 条：' + d)
})

test('④d RT-05 修 4：群号尾号会撞，全号不撞（10000000101 vs 999000101）', () => {
  const db = makeDb()
  const now = Date.now()
  put(db, { cwd: GROUP_ROOT, role: 'user', person: 'person:contact:qq:group:10000000101', text: '前一个群的话', at: now - 2000 })
  // E9：合成群号 10000000101 的尾 6 位是 000101 ⇒ 撞号搭档取 999000101（原本是真实群号的尾号搭档，随合成值同步）
  put(db, { cwd: GROUP_ROOT, role: 'user', person: 'person:contact:qq:group:999000101', text: '后一个群的话', at: now - 1000 })
  const d = buildDigest(db, { now })
  assert.ok(d.includes('[群·10000000101]') && d.includes('[群·999000101]'), '两个群要能分开：' + d)
  assert.notEqual(groupSegmentLabel('person:contact:qq:group:10000000101'), groupSegmentLabel('person:contact:qq:group:999000101'))
  // 反证：尾 6 位确实一样（这就是不能再用尾号的原因）
  assert.equal('10000000101'.slice(-6), '999000101'.slice(-6))
})

// ── ④e 合并语义（RT-05 修 3）：人级优先、房间级只兜底、一条消息只落一处 ──────
test('④e 人级优先：她/第三方都不问房间级；只有 qq 房的 unknown 才回落，且只落一处', () => {
  const db = makeDb()
  const now = Date.now()
  const STRANGER = '/sdcard/DSHA/渠道/qq-私聊/9100000001'  // 陌生人私聊房（P0-A 的房间级判定对象）
  const QQ_OWNER = '/sdcard/DSHA/渠道/qq'                  // 统一房：P0-A 判定为 owner
  const QQ_OTHER = '/sdcard/DSHA/渠道/qq-私聊/999999999'    // 另一个判不出身份的私聊房
  put(db, { cwd: STRANGER, role: 'self', person: '', text: '她-在陌生人房的回话-SELF1', at: now - 5000 })
  put(db, { cwd: STRANGER, role: 'user', person: 'person:contact:qq:9100000001', text: '陌生人-发出的-USER1', at: now - 4000 })
  put(db, { cwd: QQ_OWNER, role: 'user', person: '', text: '空身份的-主人统一房-OWNER1', at: now - 3000 })
  put(db, { cwd: QQ_OTHER, role: 'user', person: '', text: '空身份的-判不出-UNK1', at: now - 2000 })

  const calls = []
  // 模拟 P0-A 的 classifyQQRoom：统一房判 owner，陌生人私聊房判第三方
  const roomIdentity = (cwd) => {
    calls.push(cwd)
    return { isOwner: String(cwd) === QQ_OWNER }
  }
  const d = buildDigest(db, { now, roomIdentity })
  const lines = d.split('\n')
  const noticeLine = lines.find((l) => l.startsWith('【第三方消息')) ?? ''
  const bodyText = lines.filter((l) => !l.startsWith('【第三方消息')).join('\n')
  const count = (hay, needle) => hay.split(needle).length - 1

  // ① 她在陌生人房的回话：人级=self → 进正文，**不问房间级**、**不被计数**
  assert.ok(bodyText.includes('她-在陌生人房的回话-SELF1'), '她的话要进正文：' + d)
  assert.equal(count(bodyText, '她-在陌生人房的回话-SELF1'), 1, '只出现一次：' + d)
  assert.ok(!noticeLine.includes('SELF1'), '她的话不许被计数（P0-A 口径会把它算第三方）：' + d)
  assert.ok(!calls.includes(STRANGER), '人级判得出（self/third）就不该调用房间级判定：' + JSON.stringify(calls))

  // ② 第三方：只计数一次，正文里没有
  assert.ok(!bodyText.includes('陌生人-发出的-USER1'), '第三方正文不许进：' + d)
  assert.equal(count(noticeLine, '9100000001'), 1, '只计数一次：' + d)

  // ③ qq 房的 unknown + 房间级说主人 → 抬成正文（P0-A 的房间级兜底仍然有效），不计入提示行
  assert.ok(bodyText.includes('空身份的-主人统一房-OWNER1'), 'qq 房的房间级兜底要把主人行救回来：' + d)
  assert.ok(!noticeLine.includes('OWNER1'), '抬成正文后不许再计数：' + d)

  // ④ qq 房 unknown + 房间级判不出 → 只计数（fail-closed）
  assert.ok(!bodyText.includes('空身份的-判不出-UNK1'), '判不出就不进正文：' + d)
  // task-13 合并：qq 房的 unknown 走 P0-A 的房间级判定，来源标识用 sourceOf()（qq:private:<id>），
  // 落在【第三方私聊·原文不进摘要】那一段；非 qq 房才是「未知来源」（用例 ④g 守）
  assert.ok(noticeLine.includes(`qq:private:999999999`), 'qq 房判不出的行用房间级来源标识：' + d)
  assert.ok(noticeLine.includes('第三方私聊·原文不进摘要'), 'P0-A 那一段要在：' + d)
  assert.ok(noticeLine.includes('有 1 条第三方私聊'), '第 1 段计数 1 条（UNK1）：' + d)
  assert.ok(noticeLine.includes('有 1 条（QQ 1）'), '第 2 段（人粒度第三方）计数 1 条（USER1）：' + d)
  // ⑤ 全流程只有一张计数行
  assert.equal(lines.filter((l) => l.startsWith('【第三方消息')).length, 1, '只允许一条计数行：' + d)
  assert.equal(lines.filter((l) => l.includes('原文不进摘要')).length, 1, '两段提示也在同一行（不拆成两行）：' + d)
})

test('④f 房间级判定抛错 → fail-closed（只计数，不崩）', () => {
  const db = makeDb()
  const now = Date.now()
  put(db, { cwd: '/sdcard/DSHA/渠道/qq', role: 'user', person: '', text: '空身份的-抛错房-ERR1', at: now - 1000 })
  const d = buildDigest(db, { now, roomIdentity: () => { throw new Error('boom') } })
  assert.ok(!d.includes('ERR1'), '抛错时不许进正文：' + d)
  // task-13 合并：qq 房判不出（含抛错）仍然给出来源标识（P0-A 的 sourceOf），不冒认主人、不进正文
  // 统一房 `/渠道/qq` 的来源标识是 `qq:unified`；分号房才是 `qq:private:<id>`
  assert.ok(d.includes('来自 qq:'), '抛错时按 qq 房来源标识只计数：' + d)
  assert.ok(d.includes('第三方私聊·原文不进摘要'), '提示行仍在：' + d)
})

// ── ④g RT-06 修 1：房间级兜底只在 qq 房生效 ────────────────────────────────
test('④g 家房 / email 的「身份未知」行不许被房间级兜底抬进正文（兜底只在 qq 房）', () => {
  const db = makeDb()
  const now = Date.now()
  put(db, { cwd: HOME, role: 'user', person: '', text: '家房-身份未知-哨兵H1', at: now - 3000 })
  put(db, { cwd: EMAIL, role: 'user', person: '', text: 'email-身份未知-哨兵E1', at: now - 2000 })
  const calls = []
  // 模拟 P0-A 的 classifyQQRoom：对**所有**房间都返回 owner（红队实测它的行为就是这样）
  const roomIdentity = (cwd) => { calls.push(cwd); return { isOwner: true } }
  const d = buildDigest(db, { now, roomIdentity })
  assert.ok(!d.includes('H1'), '家房 unknown 不许进正文：' + d)
  assert.ok(!d.includes('E1'), 'email 房 unknown 不许进正文：' + d)
  assert.deepEqual(calls, [], '非 qq 房根本不该调用房间级兜底：' + JSON.stringify(calls))
  assert.ok(d.includes('未知来源'), '两条都只计数：' + d)
  assert.ok(d.includes('有 2 条'), '家 1 + email 1 = 2 条：' + d)
})

// ── ④h RT-06 修 2：群段超上限必须留痕 ─────────────────────────────────────
test('④h 7 个群：正文只留 6 段，被挤掉的那段进提示行（不静默丢）', () => {
  const db = makeDb()
  const now = Date.now()
  const gids = ['700000001', '700000002', '700000003', '700000004', '700000005', '700000006', '700000007']
  gids.forEach((gid, k) => {
    for (let i = 0; i < 2; i++) {
      put(db, { cwd: GROUP_ROOT, role: 'user', person: `person:contact:qq:group:${gid}`, text: `GY${k + 1}第${i}句`, at: now - 1000 * (k + 1) - i })
    }
  })
  const d = buildDigest(db, { now })
  const shown = gids.filter((gid) => d.includes(`[群·${gid}]`))
  assert.equal(shown.length, 6, `正文只保留 6 个群（上限 6），实际 ${shown.length}：${d}`)
  assert.ok(!d.includes('GY7'), '第 7 个群的原文不许进正文：' + d)
  assert.ok(d.includes('另有 2 条来自 1 个群'), '被挤掉的 2 条（每群候选 2 条）必须留痕：' + d)
  assert.ok(d.includes('群段上限 6'), '留痕要写清上限原因：' + d)
  // 留痕行仍是唯一一行提示行
  assert.equal(d.split('\n').filter((l) => l.startsWith('【第三方消息')).length, 1, d)
})

// ── ⑤ 日结 D14=C：按人粒度取数 ───────────────────────────────────────────────
test('⑤ 日结取数：只收主人与她的行，别人的私聊不再当主人内容', () => {
  const db = makeDb()
  const now = Date.now()
  const since = now - 24 * 3600 * 1000
  put(db, { cwd: HOME, role: 'user', person: 'person:owner', text: '主人说想吃烤鱼', at: now - 9000 })
  put(db, { cwd: HOME, role: 'self', person: '', text: '她说好啊', at: now - 8000 })
  put(db, { cwd: HOME, role: 'self-thought', person: '', text: '记一下他爱吃烤鱼', at: now - 7000 })
  put(db, { cwd: QQ, role: 'user', person: 'person:contact:qq:9100000001', text: '陌生人说借点钱STRANGER', at: now - 6000 })
  put(db, { cwd: HOME, role: 'user', person: 'person:contact:qq:dmc_8588b83db302', text: '抖音私信DM', at: now - 5000 })
  put(db, { cwd: `${GROUP_ROOT}/10000000101`, role: 'user', person: 'person:contact:qq:group:10000000101', text: '群友刷屏GROUP', at: now - 4000 })
  put(db, { cwd: HOME, role: 'user', person: '', text: '身份没解析出来UNKNOWN', at: now - 3500 })

  const person = gatherWindow(db, { since, until: now, limit: 100 })
  const texts = person.map((r) => r.text)
  assert.ok(!texts.includes('身份没解析出来UNKNOWN'), 'RT-05 修 1：日结里「身份未知」的行同样不进窗口（SQL 只认硬身份 + 她的行）')
  assert.deepEqual(texts, ['主人说想吃烤鱼', '她说好啊', '记一下他爱吃烤鱼'], 'ROWS=' + JSON.stringify(person.map((r) => [r.role, r.personKind, r.text])))
  assert.deepEqual(person.map((r) => r.personKind), ['owner', 'self', 'self'])

  // 回滚口径（旧行为）：identityMode:'cwd' + 空白名单 → 只排群，别人的私聊会被当主人内容
  const legacy = gatherWindow(db, { since, until: now, limit: 100, identityMode: 'cwd' })
  assert.ok(legacy.some((r) => r.text.includes('STRANGER')), '旧口径确实会收进陌生人的私聊（这就是 D14 要修的问题）：' + JSON.stringify(legacy.map((r) => r.text)))
  assert.ok(!legacy.some((r) => r.text.includes('GROUP')), '新旧口径都排除群房')

  // 白名单仍然可用（信任目录里也只收主人/她的）
  const wl = gatherWindow(db, { since, until: now, limit: 100, ownerCwds: [HOME] })
  assert.ok(wl.every((r) => r.cwd === HOME), 'JSON=' + JSON.stringify(wl.map((r) => r.cwd)))
})

test('⑤b identityMode:"cwd" 回到旧白名单行为（回滚开关）', () => {
  const db = makeDb()
  const now = Date.now()
  const since = now - 24 * 3600 * 1000
  put(db, { cwd: HOME, role: 'user', person: 'person:owner', text: 'home 里的主人话', at: now - 3000 })
  put(db, { cwd: QQ, role: 'user', person: 'person:owner', text: 'QQ 房的主人话', at: now - 2000 })
  const cwdMode = gatherWindow(db, { since, until: now, limit: 100, identityMode: 'cwd', ownerCwds: [HOME] })
  assert.deepEqual(cwdMode.map((r) => r.text), ['home 里的主人话'], '旧白名单：只收白名单目录')
  const personMode = gatherWindow(db, { since, until: now, limit: 100, ownerCwds: [HOME] })
  assert.deepEqual(personMode.map((r) => r.text), ['home 里的主人话', 'QQ 房的主人话'], '新口径：白名单不影响人粒度取数（不再依赖 ownerCwds）')
})

// ── ⑥ 兼容：库没有 person_id 列 → 退回旧行为，不丢历史数据 ────────────────────
test('⑥ 老库（无 person_id 列）：摘要与日结都退回旧行为，不丢历史行', () => {
  const db = makeDb({ withPerson: false })
  const now = Date.now()
  put(db, { cwd: HOME, role: 'user', text: '老库里的主人消息', at: now - 3000, withPerson: false })
  put(db, { cwd: HOME, role: 'self', text: '老库里的她的消息', at: now - 2000, withPerson: false })
  const d = buildDigest(db, { now })
  assert.ok(d.includes('主人：老库里的主人消息') && d.includes('老库里的她的消息'), '老库按 role 渲染（旧行为）：' + d)
  const rows = gatherWindow(db, { since: now - 3600000, until: now, limit: 100 })
  assert.equal(rows.length, 2, 'JSON=' + JSON.stringify(rows.map((r) => r.text)))
  assert.ok(rows.every((r) => r.personKind === 'legacy'), '老库不走人粒度')
})

// ── ⑦ dailyConsolidate：window 里看得见「按人取数」 ──────────────────────────
function fakeCtx(handler) {
  const calls = []
  const llm = {
    prepareCall: async () => ({
      config: {},
      stream: async function* (args) {
        calls.push({ system: String(args?.system ?? ''), text: String(args?.messages?.[0]?.content?.[0]?.text ?? '') })
        yield { type: 'text-delta', text: String(handler(String(args?.system ?? '')) ?? '') }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }),
  }
  const ctx = {
    get: (name) => (name === 'llm' ? llm : name === 'agentDefaultModel' ? { currentSelection: () => ({ provider: 'mock', model: 'mock' }) } : null),
  }
  return { ctx, calls }
}

test('⑦ 日结结果里带 identityMode 与人粒度分布（可核「别人的话没进来」）', async () => {
  const db = makeDb()
  const now = Date.parse('2026-11-28T04:10:00+08:00')
  put(db, { role: 'user', person: 'person:owner', text: '主人说想吃烤鱼', at: now - 6000 })
  put(db, { role: 'user', person: 'person:owner', text: '主人说周末有空', at: now - 5500 })
  put(db, { role: 'self', person: '', text: '汐说去海边', at: now - 5000 })
  put(db, { role: 'self-thought', person: '', text: '记一下他爱吃烤鱼', at: now - 4500 })
  put(db, { role: 'self', person: '', text: '汐又说早点睡', at: now - 4000 })
  put(db, { cwd: QQ, role: 'user', person: 'person:contact:qq:9100000001', text: '陌生人推销保险', at: now - 3000 })
  const { ctx, calls } = fakeCtx((system) => (String(system).includes('长期记忆归纳器') ? '{"facts":[]}' : '{}'))
  const r = await dailyConsolidate({ db, ctx, cfg: { enabled: true, dryRun: true }, now, log: null })
  assert.equal(r.ok, true, 'ERR=' + JSON.stringify(r.reason ?? ''))
  assert.equal(r.window.identityMode, 'person', 'WINDOW=' + JSON.stringify(r.window))
  assert.equal(r.window.rows, 5, 'WINDOW=' + JSON.stringify(r.window))
  assert.deepEqual(r.window.person, { owner: 2, self: 3, legacy: 0 }, 'WINDOW=' + JSON.stringify(r.window))
  const fed = calls.map((c) => c.text).join('\n')
  assert.ok(!fed.includes('陌生人推销保险'), '喂给模型的摘录里不许有第三方原话：' + fed)
  assert.ok(fed.includes('主人说想吃烤鱼'), fed)

  // 回滚开关：identityMode:'cwd' + 空白名单 → 旧的「只排群」口径（陌生人话会进来，这就是修掉的 bug）
  const legacyCtx = fakeCtx(() => '{"facts":[]}')
  // 换一个 1h 后的窗口（operations 账本按 requestId 去重，同窗口重跑会 E_OPERATION_CONFLICT）
  const legacy = await dailyConsolidate({ db, ctx: legacyCtx.ctx, cfg: { enabled: true, dryRun: true, identityMode: 'cwd' }, now: now + 3600 * 1000, log: null })
  assert.equal(legacy.window.identityMode, 'cwd')
  assert.equal(legacy.window.person.legacy, legacy.window.rows, 'WINDOW=' + JSON.stringify(legacy.window))
  assert.ok(legacyCtx.calls.map((c) => c.text).join('\n').includes('陌生人推销保险'), '旧口径确实收进陌生人（修前行为）')
})
