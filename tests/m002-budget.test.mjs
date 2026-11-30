/**
 * M-002 AC-2：预算不增 —— 常驻块在低负载时与 HEAD 逐字节相同；饱和时按优先级丢段且不超 cap；
 * 各段预算与「整块常驻总账 3040」口径可核。
 *
 * 判据来源：docs/process/input/M-002-需求核对件.md AC-2 / L-03 / L-05。
 * 基线做法：`git -C <影子树> archive HEAD | tar -x` 导出干净 HEAD 树到 /tmp，用绝对路径 import
 *          它的 `buildStable` 做 A/B；**不用 stash / checkout**（git 只读纪律）。
 * 装置自检：低负载用例先断言「HEAD 长度 ≤ cap」，饱和用例先断言「HEAD 长度 > cap」——
 *          否则「相同 / 丢段」是恒绿断言，测不出问题。
 * 边界：AC-2 的 hint / 新 index 预算属 S3（未实现）⇒ 本文件不测，报告「未覆盖」。
 *
 * @prd M-002
 * @prdVersion 2026-11-25
 */
import { test } from 'node:test'
import assert from 'node:assert'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'

const ROOT = join('/tmp', 'm002-budget-' + process.pid)
const DIR = join(ROOT, 'db')
const BASE_TREE = join(ROOT, 'base')
process.env.DY_MEMORY_DIR = DIR
rmSync(ROOT, { recursive: true, force: true })
mkdirSync(DIR, { recursive: true })
mkdirSync(BASE_TREE, { recursive: true })

const REPO = execFileSync('pwd', { encoding: 'utf8' }).trim()
// 干净 HEAD 树（只导出，不动工作树）
execFileSync('sh', ['-c', `git -C '${REPO}' archive HEAD | tar -x -C '${BASE_TREE}'`])

const { openDb } = await import('../lib/store/db.js')
const { insertMemory } = await import('../lib/store/memories.js')
const { addRule } = await import('../lib/inject/rules.js')
const { scopeForSession } = await import('../lib/scope.js')
const { DEFAULTS } = await import('../lib/config.js')
const cur = await import('../lib/inject/stable.js')
const base = await import(join(BASE_TREE, 'lib/inject/stable.js'))
const { carryoverFor, CARRYOVER_BUDGET, CARRYOVER_MAX_CHARS, CARRYOVER_OVERFLOW } = await import('../lib/inject/carryover.js')
const { buildSessionIndex } = await import('../lib/inject/session-index.js')
const { RawArchive } = await import('../lib/ingest/archive.js')
const { buildDigest } = await import('../lib/inject/digest.js')
const { buildPreferenceBlock, PREFERENCE_BUDGET } = await import('../lib/inject/preference.js')
const { ensureProjectSchema, upsertProject, addDecision, decisionsBlock } = await import('../lib/project/index.js')

// 用真实墙钟：shortterm.expires_at / rules.valid_from 在实现里按 Date.now() 过滤，
// fixture 若用「过去的固定时刻」会被判过期，导致段缺失（装置类假红）。
const NOW = Date.now()
let dbSeq = 0
const freshDb = () => openDb(join(DIR, 'db-' + (++dbSeq))).db
const dirOf = (name) => { const d = join(ROOT, name); mkdirSync(d, { recursive: true }); return d }
const sha = (s) => createHash('sha256').update(String(s)).digest('hex')

const writeFacts = (cwd, lines) => writeFileSync(join(cwd, '事实卡.md'), ['# 事实卡', '', ...lines].join('\n'))
const writePin = (cwd, lines) => writeFileSync(join(cwd, '话头.md'), lines.join('\n'))

const addShortterm = (db, content, { at = NOW - 3600_000, expiresAt = NOW + 7 * 86400_000, kind = '约定' } = {}) =>
  db.prepare(`INSERT INTO shortterm(self_id,scope_type,scope_id,kind,content,context,importance,at,expires_at,created_at,meta)
    VALUES('','owner','',?,?,?,0.7,?,?,?,'{}')`).run(kind, content, '主人提过', at, expiresAt, at)

const addMem = (db, text, { kind = 'relation', scope = 'owner', scopeId = '', importance = 0.6, createdAt = NOW - 1000 } = {}) =>
  insertMemory(db, { kind, text, importance, createdAt, scopeType: scope, scopeId })

const SECTION_SPANS = [
  ['rules', '【必须遵守的规则】', '【必须遵守的规则结束】'],
  ['facts', '【记忆·事实卡（必须遵守）】', '【事实卡结束】'],
  ['shortterm', '【记忆·最近三天（短期）】', '【最近三天结束】'],
  ['pin', '【记忆·便签（还没接上的话头）】', '【便签结束】'],
  ['group', '【这个群最近的事】', '【这个群的事结束】'],
  ['remembered', '【记得的事】', '【记得的事结束】'],
]
/** 失败诊断用：每段实际长度（段头到段尾，含头尾）。 */
const sectionLens = (text) => {
  const s = String(text); const out = {}
  for (const [name, head, tail] of SECTION_SPANS) {
    const i = s.indexOf(head)
    out[name] = i < 0 ? 0 : (() => { const j = s.indexOf(tail, i); return j < 0 ? s.length - i : j + tail.length - i })()
  }
  return out
}

const assertPairedSections = (text, pairs, where) => {
  for (const [head, tail] of pairs) {
    const h = (String(text).match(new RegExp(head.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) ?? []).length
    const t = (String(text).match(new RegExp(tail.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) ?? []).length
    assert.equal(h, t, `${where}：段头尾必须成对（${head} 出现 ${h} 次 / ${tail} 出现 ${t} 次）——不许留半标题`)
  }
}
const SECTION_PAIRS = [
  ['【记忆·事实卡（必须遵守）】', '【事实卡结束】'],
  ['【记忆·最近三天（短期）】', '【最近三天结束】'],
  ['【记忆·便签（还没接上的话头）】', '【便签结束】'],
  ['【这个群最近的事】', '【这个群的事结束】'],
  ['【记得的事】', '【记得的事结束】'],
  ['【必须遵守的规则】', '【必须遵守的规则结束】'],
]

/** 会话 scope 用生产同一函数推导（装置复刻义务）：owner = home，群 = qq-群/<群号>。 */
const ownerScope = () => scopeForSession({ cwd: '/tmp/m002-owner-cwd', isOwner: true })
const groupScope = () => scopeForSession({ cwd: '/sdcard/DSHA/渠道/qq-群/1001', isOwner: false })

/** 低负载：各段都远未顶到预算，段齐全。 */
const seedLow = async (db, scope) => {
  const isOwner = scope.level === 'owner'
  const groupId = scope.groupId ?? ''
  const cwd = dirOf(isOwner ? 'low-owner-cwd' : 'low-group-cwd')
  if (isOwner) {
    writeFacts(cwd, ['## 全局', '- 主人喜欢看海', '- 汐是数字生命', '## 主人', '- 家里有只猫', '- 周末常去看海'])
  } else {
    writeFacts(cwd, ['## 全局', '- 群里都是老朋友', '- 汐是数字生命', '## 群', '- 这个群喜欢深夜聊天', '- 群主怕冷'])
  }
  writePin(cwd, ['- [ ] 还没接上的话头一', '- [ ] 还没接上的话头二', '- [ ] 还没接上的话头三', '- [x] 已经做过的'])
  if (isOwner) {
    addShortterm(db, '周六一起看电影')
    addShortterm(db, '记得买猫粮')
    await addMem(db, '喜欢看海')
    await addMem(db, '爱吃海鲜')
    await addMem(db, '习惯晚睡')
    await addMem(db, '最怕冷')
    addRule(db, { text: '回答前先看事实卡', scope: { level: 'owner' } })
    addRule(db, { text: '不许猜没证据的事', scope: { level: 'owner' } })
    addRule(db, { text: '改动前先备份', scope: { level: 'owner' } })
  } else {
    // 群里可见的是 core/public 层（生产 scopeTypes = core/public/group），故 relation 用 core
    await addMem(db, '汐不喝酒', { scope: 'core' })
    await addMem(db, '汐怕辣', { scope: 'core' })
    db.prepare(`INSERT INTO memories(kind,text,status,scope_type,scope_id,created_at_epoch,meta)
      VALUES('episode','这个群上次一起看了海','active','group',?,?, '{}')`).run(groupId, NOW - 2000)
    db.prepare(`INSERT INTO memories(kind,text,status,scope_type,scope_id,created_at_epoch,meta)
      VALUES('episode','这个群周末约了爬山','active','group',?,?, '{}')`).run(groupId, NOW - 3000)
  }
  return cwd
}

/** 饱和：每段都顶满默认预算（facts 420 / rules 400 / shortterm 320 / pin 100 / remembered 400）。
 * 行宽按预算整除以**精确填满**，这样 HEAD 被各段预算之和+段头尾顶过 cap（装置自检会断言 > cap）。 */
const seedSaturated = async (db, scope) => {
  const isOwner = scope.level === 'owner'
  const groupId = scope.groupId ?? ''
  const cwd = dirOf(isOwner ? 'sat-owner-cwd' : 'sat-group-cwd')
  // facts：19 字/行 + 1 = 20，21 行恰好 420
  const factsLines = Array.from({ length: 24 }, (_, i) => `- 事实${String(i).padStart(2, '0')}：` + '内容'.repeat(6))
  writeFacts(cwd, [
    '## 全局', ...factsLines.slice(0, 12),
    ...(isOwner ? ['## 主人', ...factsLines.slice(12)] : ['## 群', ...factsLines.slice(12)]),
  ])
  // pin：'- [ ] '（6）+ 13 字 = 19 字/行；5 行 × 20 = 100（pickPin 上限 5 行）
  writePin(cwd, Array.from({ length: 5 }, (_, i) => `- [ ] 便签第${i} ` + '话'.repeat(8)))
  if (isOwner) {
    // shortterm：行 63 字（'- [约定]（MM-DD 记）' 15 + 48），5 行 × 64 = 320
    for (let i = 0; i < 5; i++) addShortterm(db, `短期第${i}条：` + '约定'.repeat(18))
    // rules：单条上限 70 字，5 条 → 5 × 71 = 355（maxItems 5 撑不到 400，这是实现上限）
    for (let i = 0; i < 5; i++) addRule(db, { text: `规则${i}：` + '必须遵守'.repeat(17), scope: { level: 'owner' } })
    // remembered：50 字截断后行 63 字，预算 400 ⇒ 6 行；多给行数保证填满
    for (let i = 0; i < 12; i++) await addMem(db, `记得第${i}条 ` + '重要'.repeat(17), { createdAt: NOW - 1000 - i })
  } else {
    for (let i = 0; i < 12; i++) await addMem(db, `群记第${i}条 ` + '重要'.repeat(17), { scope: 'core', createdAt: NOW - 1000 - i })
    // 群块：3 行 × 79 = 237 ≤ 240（clip 240，单条 80 字截断）
    for (let i = 0; i < 6; i++) {
      db.prepare(`INSERT INTO memories(kind,text,status,scope_type,scope_id,created_at_epoch,meta)
        VALUES('episode',?,'active','group',?,?, '{}')`).run(`群事第${i}条 ` + '热闹'.repeat(35), groupId, NOW - 1000 - i)
    }
  }
  return cwd
}

const buildBoth = async (db, cwd, opts) => ({
  before: base.buildStable(cwd, { ...opts, db }),
  after: cur.buildStable(cwd, { ...opts, db }),
})

test('低负载 owner：buildStable 输出与 HEAD 逐字节相同（AC-2）', async (t) => {
  // @case TC-M002-12
  const db = freshDb()
  const scope = ownerScope()
  const cwd = await seedLow(db, scope)
  const opts = { scope, ownerQQ: '1000000001', budget: DEFAULTS.injectBudget, rulesBudget: DEFAULTS.rulesBudget }
  const { before, after } = await buildBoth(db, cwd, opts)
  assert.ok(before.length > 0, '装置自检：低负载 fixture 应产出非空常驻块')
  assert.ok(before.length <= cur.STABLE_TOTAL_CAP.owner, `装置自检：低负载 HEAD 长度必须 ≤ cap，否则本用例应走饱和用例；实际 ${before.length}`)
  assert.equal(sha(after), sha(before), `低负载 owner 必须与 HEAD 逐字节相同（HEAD ${before.length} 字 / 新版 ${after.length} 字）`)
  assert.equal(after, before)
  t.diagnostic(`low-owner HEAD=${before.length} bytes NEW=${after.length} sha=${sha(after)} sections=${JSON.stringify(sectionLens(before))}`)
  db.close()
})

test('低负载 群/非 owner：buildStable 输出与 HEAD 逐字节相同（AC-2）', async (t) => {
  // @case TC-M002-13
  const db = freshDb()
  const scope = groupScope()
  const cwd = await seedLow(db, scope)
  const opts = { scope, budget: DEFAULTS.injectBudget, rulesBudget: DEFAULTS.rulesBudget }
  const { before, after } = await buildBoth(db, cwd, opts)
  assert.ok(before.length > 0, '装置自检：群低负载 fixture 应产出非空常驻块')
  assert.ok(before.length <= cur.STABLE_TOTAL_CAP.group, `装置自检：群低负载 HEAD 长度必须 ≤ 1160；实际 ${before.length}`)
  assert.equal(sha(after), sha(before), `低负载群必须与 HEAD 逐字节相同（HEAD ${before.length} 字 / 新版 ${after.length} 字）`)
  t.diagnostic(`low-group HEAD=${before.length} bytes NEW=${after.length} sha=${sha(after)} sections=${JSON.stringify(sectionLens(before))}`)
  db.close()
})

test('饱和 owner：丢段后 ≤1640，先丢 shortterm 且不留半标题（AC-2 / L-05）', async (t) => {
  // @case TC-M002-14
  const db = freshDb()
  const scope = ownerScope()
  const cwd = await seedSaturated(db, scope)
  const opts = { scope, ownerQQ: '1000000001', budget: DEFAULTS.injectBudget, rulesBudget: DEFAULTS.rulesBudget }
  const { before, after } = await buildBoth(db, cwd, opts)
  assert.ok(before.length > cur.STABLE_TOTAL_CAP.owner, `装置自检：饱和 fixture 的 HEAD 长度必须 > 1640，否则测不到丢段；实际 ${before.length}；分段=${JSON.stringify(sectionLens(before))}`)
  assert.ok(after.length <= cur.STABLE_TOTAL_CAP.owner, `饱和 owner 必须压到 ≤1640，实际 ${after.length}`)
  assert.ok(after.length > 0, '不能为了压预算把整块清空')
  assert.ok(!after.includes('【记忆·最近三天（短期）】'), '丢段优先级第一：shortterm 应先被整段丢掉')
  assert.ok(after.includes('【记忆·便签'), '丢完 shortterm 应恰好停手，pin 仍在')
  assert.ok(after.includes('【记忆·事实卡（必须遵守）】'), '事实卡应仍在')
  assert.ok(after.includes('【记得的事】'), '记得的事应仍在')
  assert.ok(after.includes('【必须遵守的规则】'), '规则应仍在')
  assertPairedSections(after, SECTION_PAIRS, '饱和 owner')
  t.diagnostic(`sat-owner HEAD=${before.length} (>cap) NEW=${after.length} (<=cap ${cur.STABLE_TOTAL_CAP.owner}) before=${JSON.stringify(sectionLens(before))} after=${JSON.stringify(sectionLens(after))}`)
  db.close()
})

test('饱和 群/非 owner：丢段后 ≤1160，先丢 pin 且不留半标题（AC-2 / L-05）', async (t) => {
  // @case TC-M002-15
  const db = freshDb()
  const scope = groupScope()
  const cwd = await seedSaturated(db, scope)
  const opts = { scope, budget: DEFAULTS.injectBudget, rulesBudget: DEFAULTS.rulesBudget }
  const { before, after } = await buildBoth(db, cwd, opts)
  assert.ok(before.length > cur.STABLE_TOTAL_CAP.group, `装置自检：群饱和 fixture 的 HEAD 长度必须 > 1160；实际 ${before.length}；分段=${JSON.stringify(sectionLens(before))}`)
  assert.ok(after.length <= cur.STABLE_TOTAL_CAP.group, `饱和群必须压到 ≤1160，实际 ${after.length}`)
  assert.ok(!after.includes('【记忆·便签'), '群侧丢段优先级第一：pin 应先被整段丢掉')
  assert.ok(after.includes('【这个群最近的事】'), '群块应仍在')
  assert.ok(after.includes('【记忆·事实卡（必须遵守）】'), '事实卡应仍在')
  assertPairedSections(after, SECTION_PAIRS, '饱和群')
  t.diagnostic(`sat-group HEAD=${before.length} (>cap) NEW=${after.length} (<=cap ${cur.STABLE_TOTAL_CAP.group}) before=${JSON.stringify(sectionLens(before))} after=${JSON.stringify(sectionLens(after))}`)
  db.close()
})

test('enforceStableCap 丢段顺序：shortterm → pin → 事实卡尾部 → group/remembered/facts/rules → 硬截断（AC-2）', () => {
  // @case TC-M002-16
  const mk = () => ([
    { name: 'rules', lines: ['【必须遵守的规则】', 'R'.repeat(80), '【必须遵守的规则结束】'] },
    { name: 'facts', lines: ['【记忆·事实卡（必须遵守）】', 'F'.repeat(80), 'G'.repeat(80), '（事实卡还有 2 条没注入，超预算了）', '【事实卡结束】'] },
    { name: 'shortterm', lines: ['【记忆·最近三天（短期）】', 'S'.repeat(80), '【最近三天结束】'] },
    { name: 'pin', lines: ['【记忆·便签（还没接上的话头）】', 'P'.repeat(80), '【便签结束】'] },
    { name: 'group', lines: ['【这个群最近的事】', 'G'.repeat(80), '【这个群的事结束】'] },
    { name: 'remembered', lines: ['【记得的事】', 'M'.repeat(80), '【记得的事结束】'] },
  ])
  const joinAll = (sections) => sections.flatMap((s) => s.lines).join('\n')
  const without = (...names) => mk().filter((s) => !names.includes(s.name))

  const full = cur.enforceStableCap(mk(), 1_000_000)
  assert.equal(full, joinAll(mk()), '未超 cap 时应原样返回（不丢任何段）')

  const noShort = joinAll(without('shortterm'))
  assert.equal(cur.enforceStableCap(mk(), noShort.length), noShort, '超一点时：只该丢 shortterm')

  const noShortNoPin = joinAll(without('shortterm', 'pin'))
  assert.equal(cur.enforceStableCap(mk(), noShortNoPin.length), noShortNoPin, '再超：第二步丢 pin')

  // 再往下：开始从事实卡尾部逐条删内容，但必须保留段头尾（不许半标题）
  const trimmed = cur.enforceStableCap(mk(), noShortNoPin.length - 1)
  assert.ok(trimmed.length <= noShortNoPin.length - 1, '应继续压实到 ≤ cap')
  assert.ok(trimmed.includes('【记忆·事实卡（必须遵守）】') && trimmed.includes('【事实卡结束】'), '事实卡段头尾仍在（无半标题）')
  assert.ok(!trimmed.includes('（事实卡还有'), '事实卡尾部先删「超预算提示」，再删内容')

  // 极小 cap：整段清空后仍要硬截断到 cap
  const tiny = cur.enforceStableCap(mk(), 120)
  assert.ok(tiny.length <= 120, `极小 cap 必须硬截断到 ≤120，实际 ${tiny.length}`)
  // cap=0 → 空串
  assert.equal(cur.enforceStableCap(mk(), 0), '', 'cap=0 应返回空串（不注入）')
})

test('各段预算与总账口径：3040 = 1640 + 440 + 400 + 180 + 380，且实测各段不超（AC-2 / L-03）', async (t) => {
  // @case TC-M002-17
  const cap = cur.STABLE_TOTAL_CAP
  assert.deepEqual({ ...cap }, { owner: 1640, group: 1160 }, 'STABLE_TOTAL_CAP 必须是 owner 1640 / 群 1160')
  assert.equal(CARRYOVER_MAX_CHARS, 400)
  assert.equal(CARRYOVER_OVERFLOW, 40)
  assert.equal(CARRYOVER_BUDGET, 440, 'carryover 总账口径按 440 计（历史 maxChars+40）')
  assert.equal(DEFAULTS.sessionIndexMaxChars, 300, '首屏 index 段预算 300')
  assert.equal(PREFERENCE_BUDGET, 180)

  // ① carryover：塞满历史会话，块长必须 ≤440
  const db = freshDb()
  new RawArchive({ db, dir: join(DIR, 'raw'), cwdPrefixes: ['/tmp/m002-carry-cwd'], log: { info() {}, warn() {} } })
  db.exec("ALTER TABLE raw_meta ADD COLUMN speaker_id TEXT DEFAULT ''")
  const putRaw = (target, cwd, role, text, at) => target.prepare(`INSERT INTO raw_meta(day,file,line_no,seq,role,speaker,channel,tombstone,chars,raw_text,at,extra,cwd)
    VALUES('2026-11-25','d/s.md',1,1,?,'','qq',0,?,?,?,'{}',?)`).run(role, text.length, text, at, cwd)
  for (let i = 0; i < 22; i++) putRaw(db, '/tmp/m002-carry-cwd', i % 2 ? 'self' : 'user', `第${i}句：` + '看海和搬家 '.repeat(6), NOW - 22_000 + i * 1000)
  const carry = carryoverFor(db, '/tmp/m002-carry-cwd')
  assert.ok(carry.includes('【上次聊到】'), 'carryover 应有块')
  assert.ok(carry.length <= CARRYOVER_BUDGET, `carryover 必须 ≤440，实际 ${carry.length}`)
  // 口径核验：默认参数下 head≤160、tail≤190、包裹 27 字 ⇒ 构造上界 377 ≤ 440（440 是取不到的上限，仅作总账口径）
  const CARRY_BODY_MAX = 160 + 190 + 27
  assert.ok(carry.length <= CARRY_BODY_MAX, `carryover 默认参数下应 ≤377，实际 ${carry.length}`)
  assert.ok(CARRY_BODY_MAX <= CARRYOVER_BUDGET, '构造上界必须落在 440 总账口径内')

  // ② 首屏 index：塞满 episode，块长必须 ≤300
  const siDb = freshDb()
  for (let i = 0; i < 12; i++) {
    await insertMemory(siDb, { kind: 'episode', text: `经历第${i}条 ` + '很长的经历'.repeat(6), createdAt: NOW - i * 10, importance: 0.5 })
  }
  const index = buildSessionIndex(siDb, { episodes: 3, agreements: 2, maxChars: DEFAULTS.sessionIndexMaxChars, now: NOW })
  assert.ok(index.length > 0, 'index 应有内容')
  assert.ok(index.length <= DEFAULTS.sessionIndexMaxChars, `首屏 index 必须 ≤300，实际 ${index.length}`)

  // ③ 常驻块各段：facts/pin/shortterm 的正文行和各自预算；remembered 整块 ≤400
  const satDb = freshDb()
  const oScope = ownerScope()
  const satCwd = await seedSaturated(satDb, oScope)
  const stableOpts = { db: satDb, scope: oScope, ownerQQ: '1000000001', budget: DEFAULTS.injectBudget, rulesBudget: DEFAULTS.rulesBudget }
  const lowDb = freshDb()
  const lowCwd = await seedLow(lowDb, oScope)
  const lowStable = cur.buildStable(lowCwd, { ...stableOpts, db: lowDb })
  const satStable = cur.buildStable(satCwd, stableOpts)
  const pickSection = (text, head, tail) => {
    const i = text.indexOf(head); if (i < 0) return { content: '', lines: [] }
    const j = text.indexOf(tail, i); const body = text.slice(i + head.length, j < 0 ? undefined : j)
    const lines = body.split('\n').map((l) => l.trim()).filter(Boolean)
    return { content: lines.join('\n'), lines }
  }
  const facts = pickSection(lowStable, '【记忆·事实卡（必须遵守）】', '【事实卡结束】')
  assert.ok(facts.content.length <= DEFAULTS.injectBudget.facts, `事实卡正文应 ≤420，实际 ${facts.content.length}`)
  const pin = pickSection(lowStable, '【记忆·便签（还没接上的话头）】', '【便签结束】')
  assert.ok(pin.content.length <= DEFAULTS.injectBudget.pin, `便签正文应 ≤100，实际 ${pin.content.length}`)
  const shortterm = pickSection(lowStable, '【记忆·最近三天（短期）】', '【最近三天结束】')
  assert.ok(shortterm.content.length <= DEFAULTS.injectBudget.shortterm, `短期正文应 ≤320，实际 ${shortterm.content.length}`)
  const remembered = pickSection(lowStable, '【记得的事】', '【记得的事结束】')
  // remembered 的 BUDGET 是整块（含头尾），取段长断言
  const remBlock = '【记得的事】' + (remembered.content ? '\n' + remembered.content + '\n' : '') + '【记得的事结束】'
  assert.ok(remBlock.length <= 400, `记得的事整块应 ≤400，实际 ${remBlock.length}`)
  const rules = pickSection(lowStable, '【必须遵守的规则】', '【必须遵守的规则结束】')
  assert.ok(rules.lines.every((l) => Array.from(l).length <= DEFAULTS.rulesBudget.itemChars), '规则单条 ≤70 字')
  assert.ok(satStable.length <= cur.STABLE_TOTAL_CAP.owner, '饱和常驻块 ≤1640（同 TC-M002-14）')

  // ④ 常驻可见段之外三块：digest ≤400、preference ≤180、decisions ≤380（3×120 + 段头尾）
  const digestDb = freshDb()
  new RawArchive({ db: digestDb, dir: join(DIR, 'raw2'), cwdPrefixes: ['/sdcard/DSHA/生活/数据/home'], log: { info() {}, warn() {} } })
  digestDb.exec("ALTER TABLE raw_meta ADD COLUMN speaker_id TEXT DEFAULT ''")
  const rooms = ['/sdcard/DSHA/生活/数据/home', '/sdcard/DSHA/渠道/qq', '/sdcard/DSHA/渠道/qq-群', '/sdcard/DSHA/渠道/email']
  for (const cwd of rooms) {
    for (let i = 0; i < 4; i++) putRaw(digestDb, cwd, i % 2 ? 'self' : 'user', `${cwd} 第${i}条：` + '今天聊了很多'.repeat(6), NOW - 1000 - i)
  }
  const digest = buildDigest(digestDb, { now: NOW })
  assert.ok(digest.length > 0, 'digest 应有内容')
  assert.ok(digest.length <= 400, `digest 应 ≤400，实际 ${digest.length}`)

  const prefDb = freshDb()
  for (let i = 0; i < 4; i++) {
    await insertMemory(prefDb, { kind: 'preference', text: `长期偏好第${i}条 ` + '偏好'.repeat(20), importance: 0.7, createdAt: NOW - i, meta: { persist: true, persistence: 'long_term' } })
  }
  const pref = buildPreferenceBlock(prefDb, { scope: { level: 'owner' }, now: NOW })
  assert.ok(pref.length > 0, '长期偏好块应有内容')
  assert.ok(pref.length <= PREFERENCE_BUDGET, `长期偏好块应 ≤180，实际 ${pref.length}`)

  const decDb = freshDb()
  ensureProjectSchema(decDb)
  upsertProject(decDb, { id: 'p1', name: '测试项目', root: '/tmp/m002-proj' })
  for (let i = 0; i < 4; i++) {
    addDecision(decDb, { id: `d-${i}`, project: 'p1', title: `决策标题第${i}条 ` + '标题'.repeat(14), choice: `选择第${i}条 ` + '选择'.repeat(14), reason: `理由第${i}条 ` + '理由'.repeat(9), status: 'decided', decidedAt: NOW - i })
  }
  const dec = decisionsBlock(decDb, 'p1')
  assert.ok(dec.length > 0, '项目决策块应有内容')
  assert.ok(dec.length <= 380, `项目决策块应 ≤380（3×120+段头尾），实际 ${dec.length}`)

  const total = cap.owner + CARRYOVER_BUDGET + 400 + PREFERENCE_BUDGET + 380
  assert.equal(total, 3040, `整块常驻总账口径应为 3040，实际 ${total}`)
  t.diagnostic(`budgets: stable=${cap.owner} carryover=${CARRYOVER_BUDGET} digest=${digest.length}(<=400) preference=${pref.length}(<=180) decisions=${dec.length}(<=380) index=${index.length}(<=300) total=${total}`)
  db.close(); siDb.close(); satDb.close(); lowDb.close(); digestDb.close(); prefDb.close(); decDb.close()
})
