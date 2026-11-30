/**
 * M-006 W1：L-13 总账重算（常驻 / 每轮 / 单轮 / 群，全部从源码常量复算）。
 *
 * 判据来源：reports/research/memory-w1w2-spec.md v2 §1.3（权威表）、§1.5（F1–F9 不改）、§3.3（L1–L9）。
 * 口径纪律（spec §1.3 口径陷阱）：
 *   - 「常驻」= systemPrompt.context 各块上限之和；「每轮」= pre-step notice/message 块上限之和；「单轮」= 常驻 + 每轮；
 *   - 所有数字都是 **cap 之和**，不是实测占用；计数单位是码点（本文件的账只做加法，不需要码点切分）；
 *   - L5–L7 一律用**显式列名变量**（RESIDENT_W2_NOIDX / RESIDENT_W2_IDX / +EXPECT_RESERVED），
 *     不许裸写 3600 / 6950 这类**跨状态同值**的数字（3360+240 与 3280+320 都是 3600，但不是同一状态）。
 * 护栏模型：L1 块内自裁（各段自己的 cap）→ L2 总账（本文件：常量复算逐项 ===）→ 不加运行时全局计数器。
 *   新块准入规则：任何新注入块必须同时给出 ①独立 cap 常量（export）②总账表新增一行 ③新断言。
 *
 * 测试隔离：库只建在 /tmp；本文件不引用生产库路径、不读生产库、不 execSync git（43 项脏树上也能跑）。
 *
 * @prd M-006
 * @prdVersion 2026-11-26（W1+W2 spec v2）
 */
import { test } from 'node:test'
import assert from 'node:assert'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join('/tmp', 'm006-ledger-' + process.pid)
const DIR = join(ROOT, 'db')
process.env.DY_MEMORY_DIR = DIR
rmSync(ROOT, { recursive: true, force: true })
mkdirSync(DIR, { recursive: true })

const { DEFAULTS, PROVENANCE_DEFAULTS } = await import('../lib/config.js')
const { QUOTES_BUDGET } = await import('../lib/inject/quotes.js')
const { DIGEST_BUDGET } = await import('../lib/inject/digest.js')
const { DECISION_LIMIT, DECISION_MAXLEN, DECISIONS_BUDGET } = await import('../lib/project/index.js')
const { SKILL_BODY_MAX_CHARS } = await import('../lib/inject/skills.js')
const { CARRYOVER_BUDGET } = await import('../lib/inject/carryover.js')
const { PREFERENCE_BUDGET } = await import('../lib/inject/preference.js')
const {
  STABLE_TOTAL_CAP, SKILLS_TOTAL_CAP, SKILLS_INDEX_BUDGET, effectiveStableCap, buildSkillsIndex,
} = await import('../lib/inject/stable.js')
const { openDb } = await import('../lib/store/db.js')
const { insertMemory } = await import('../lib/store/memories.js')

// ── 总账组件（全部来自源码导出常量，不抄数字） ───────────────────────────
const SESSION_INDEX = DEFAULTS.sessionIndexMaxChars
const HITS = DEFAULTS.hitsBudget.maxChars
const QUOTES = QUOTES_BUDGET
const PROVENANCE = PROVENANCE_DEFAULTS.maxChars
const SKILL_BODY = SKILL_BODY_MAX_CHARS
const NOTICE = SESSION_INDEX + HITS + QUOTES + PROVENANCE
const PER_TURN = NOTICE + SKILL_BODY
const STABLE = STABLE_TOTAL_CAP.owner
const RESIDENT_NOW_NOIDX = STABLE + CARRYOVER_BUDGET + DIGEST_BUDGET + PREFERENCE_BUDGET + DECISIONS_BUDGET
const RESIDENT_NOW_IDX = RESIDENT_NOW_NOIDX + SKILLS_INDEX_BUDGET

// W2 画像块（D-1 = B 案：正文 300 + 头尾 20 = 整块 320；总账记 320）。
// W2 合入后直接 import 画像块的 cap 常量（W2-6 的 1 行改动），不在这里另抄 320。
import { PROFILE_BLOCK_CAP as PROFILE_RESERVED } from '../lib/inject/profile.js'
const RESIDENT_W2_NOIDX = RESIDENT_NOW_NOIDX + PROFILE_RESERVED
const RESIDENT_W2_IDX = RESIDENT_NOW_IDX + PROFILE_RESERVED

// M-003 期望块（owner-only，D-2；代码零实现）。落地后改为 import 期望块 cap。
const EXPECT_RESERVED = 240
const RESIDENT_EXPECT_NOIDX = RESIDENT_W2_NOIDX + EXPECT_RESERVED
const RESIDENT_EXPECT_IDX = RESIDENT_W2_IDX + EXPECT_RESERVED

test('L1 基线常量不变：STABLE_TOTAL_CAP / SKILLS_TOTAL_CAP / SKILLS_INDEX_BUDGET（防 W1 误改）', (t) => {
  assert.deepEqual({ ...STABLE_TOTAL_CAP }, { owner: 1640, group: 1160 }, '常驻基线 cap 必须保持 1640/1160')
  assert.deepEqual({ ...SKILLS_TOTAL_CAP }, { owner: 1880, group: 1400 }, '有索引 cap 必须保持 1880/1400')
  assert.equal(SKILLS_INDEX_BUDGET, 240, '做法索引预算必须保持 240')
  t.diagnostic(`stable=${JSON.stringify(STABLE_TOTAL_CAP)} skills=${JSON.stringify(SKILLS_TOTAL_CAP)} idx=${SKILLS_INDEX_BUDGET}`)
})

test('L2 每轮五项来源可 import，且 notice = 300+520+465+1680 = 2965（对齐 M-002 AC-2）', (t) => {
  assert.equal(SESSION_INDEX, 300, 'sessionIndexMaxChars')
  assert.equal(HITS, 520, 'hitsBudget.maxChars')
  assert.equal(QUOTES, 465, 'QUOTES_BUDGET（W1-1 导出；P1-D 450→465：她自己的行 +15 字后最坏档仍要 5 条全在）')
  assert.equal(PROVENANCE, 1680, 'PROVENANCE_DEFAULTS.maxChars')
  assert.equal(SKILL_BODY, 400, 'SKILL_BODY_MAX_CHARS')
  assert.equal(NOTICE, 2965, `notice 应为 2965，实际 ${NOTICE}`)
  t.diagnostic(`notice=${SESSION_INDEX}+${HITS}+${QUOTES}+${PROVENANCE}=${NOTICE}`)
})

test('L3 每轮 = notice + 做法 body 400 = 3365（L-13 的每轮；P1-D 后 3350→3365）', (t) => {
  assert.equal(PER_TURN, 3365, `每轮应为 3365，实际 ${PER_TURN}`)
  t.diagnostic(`perTurn=${NOTICE}+${SKILL_BODY}=${PER_TURN}`)
})

test('L4 现状常驻：3040 = 1640+440+400+180+380；3280 = 3040+240（DIGEST/决策常量导出可核）', (t) => {
  assert.equal(DIGEST_BUDGET, 400, 'DIGEST_BUDGET（W1-2 导出）且作 buildDigest 默认参数')
  assert.equal(CARRYOVER_BUDGET, 440, 'CARRYOVER_BUDGET')
  assert.equal(PREFERENCE_BUDGET, 180, 'PREFERENCE_BUDGET')
  assert.equal(DECISION_LIMIT, 3, 'DECISION_LIMIT')
  assert.equal(DECISION_MAXLEN, 120, 'DECISION_MAXLEN')
  assert.equal(DECISIONS_BUDGET, 380, 'DECISIONS_BUDGET（W1-3 导出）')
  assert.equal(RESIDENT_NOW_NOIDX, 3040, `现状常驻（无索引）应为 3040，实际 ${RESIDENT_NOW_NOIDX}`)
  assert.equal(RESIDENT_NOW_IDX, 3280, `现状常驻（有索引）应为 3280，实际 ${RESIDENT_NOW_IDX}`)
  t.diagnostic(`residentNow=${STABLE}+${CARRYOVER_BUDGET}+${DIGEST_BUDGET}+${PREFERENCE_BUDGET}+${DECISIONS_BUDGET}=${RESIDENT_NOW_NOIDX} idx=${RESIDENT_NOW_IDX}`)
})

test('L5 W2 后常驻（D-1 B，画像账户记 320）：无索引 3360 / 有索引 3600（显式列名，不裸写同值数字）', (t) => {
  assert.equal(PROFILE_RESERVED, 320, '画像块上限 = 正文 300 + 头尾 20 = 320')
  assert.equal(RESIDENT_W2_NOIDX, 3360, `W2 常驻（无索引）应为 3360，实际 ${RESIDENT_W2_NOIDX}`)
  assert.equal(RESIDENT_W2_IDX, 3600, `W2 常驻（有索引）应为 3600，实际 ${RESIDENT_W2_IDX}`)
  // 口径陷阱：这两个 3600 不是同一个状态，必须仍来自各自的列名变量
  assert.notEqual(RESIDENT_W2_NOIDX, RESIDENT_W2_IDX, '无索引/有索引是两列，不能合并成一个数')
  t.diagnostic(`RESIDENT_W2_NOIDX=${RESIDENT_W2_NOIDX} RESIDENT_W2_IDX=${RESIDENT_W2_IDX} (profile=${PROFILE_RESERVED})`)
})

test('L6 单轮（W2 后）= 常驻 + 每轮：无索引 6725 / 有索引 6965（P1-D：每轮 +15）', (t) => {
  const singleNoIdx = RESIDENT_W2_NOIDX + PER_TURN
  const singleIdx = RESIDENT_W2_IDX + PER_TURN
  assert.equal(singleNoIdx, 6725, `单轮（无索引）应为 6725，实际 ${singleNoIdx}`)
  assert.equal(singleIdx, 6965, `单轮（有索引）应为 6965，实际 ${singleIdx}`)
  t.diagnostic(`singleW2=${RESIDENT_W2_NOIDX}+${PER_TURN}=${singleNoIdx} / ${RESIDENT_W2_IDX}+${PER_TURN}=${singleIdx}`)
})

test('L7 +期望块 240（M-003 未实现，owner-only D-2）：常驻 3600 / 3840，单轮 7205（P1-D：每轮 +15）', (t) => {
  assert.equal(EXPECT_RESERVED, 240, 'M-003 期望块 cap（代码零实现；落地后改 import）')
  assert.equal(RESIDENT_EXPECT_NOIDX, 3600, `+期望常驻（无索引）应为 3600，实际 ${RESIDENT_EXPECT_NOIDX}`)
  assert.equal(RESIDENT_EXPECT_IDX, 3840, `+期望常驻（有索引）应为 3840，实际 ${RESIDENT_EXPECT_IDX}`)
  assert.equal(RESIDENT_EXPECT_IDX + PER_TURN, 7205, '单轮（有索引 + 期望）应为 7205')
  t.diagnostic(`+expect: ${RESIDENT_EXPECT_NOIDX} / ${RESIDENT_EXPECT_IDX}，单轮 ${RESIDENT_EXPECT_IDX + PER_TURN}`)
})

test('L8 群常驻 1160 且 W2 不改变群账（画像 owner-only）；群永不触发 +240', (t) => {
  assert.equal(effectiveStableCap(false, false), 1160, '群基线 cap 应为 1160')
  // 死组合（仅记录）：buildStable 只在 ownerVisible 时调 buildSkillsIndex，群侧永远拿不到 +240
  assert.equal(effectiveStableCap(false, true), 1400, 'effectiveStableCap(false,true) 是死组合，值是 1400')
  assert.equal(STABLE_TOTAL_CAP.group, 1160, '群常驻 = stable group cap（无画像项）')
  t.diagnostic(`group=${STABLE_TOTAL_CAP.group} deadCombo=${effectiveStableCap(false, true)}`)
})

test('L9 判别性夹具：同款合格 triggers 的 owner/group 两条 skill，group 查询只返回 owner 那条（推翻 L-13 群 1640）', async (t) => {
  const { db } = openDb(join(DIR, 'l9'))
  const TRIGGERS = ['host:v.douyin.com', 'kw:图文短链', 'kw:分享页']
  const seed = async (scopeType, scopeId, title, i) => insertMemory(db, {
    kind: 'skill',
    text: `做法：${title}`,
    importance: 0.8,
    createdAt: Date.now() - i * 10,
    scopeType,
    scopeId,
    meta: { title, steps: ['先看标题', '再存图'], triggers: TRIGGERS },
  })
  // 注意：insertMemory 只认 rec.scopeType / rec.scopeId（store/memories.js）；传 scope:{…} 会被忽略 ⇒ 两条都落 owner，夹具失效。
  await seed('owner', '', '总账夹具甲', 1)
  await seed('group', '1001', '总账夹具乙', 2)

  const groupIdx = buildSkillsIndex(db, { scope: { level: 'group' } })
  const ownerIdx = buildSkillsIndex(db, { scope: { level: 'owner' } })
  const linesOf = (idx) => (Array.isArray(idx) ? idx.filter((l) => String(l).startsWith('- [做法] ')) : [])
  const groupLines = linesOf(groupIdx)
  const ownerLines = linesOf(ownerIdx)
  assert.equal(groupLines.length, 1, `群查询只应看到 owner 那条（SQL 硬编码 scope_type='owner'），实际 ${groupLines.length}`)
  assert.ok(groupLines[0].includes('总账夹具甲'), '群查询返回的应是 owner 那条')
  assert.ok(!groupLines.some((l) => l.includes('总账夹具乙')), 'group 那条不得出现在任何索引里（fail-closed）')
  assert.equal(ownerLines.length, 1, 'owner 查询同样只看到 owner 那条')
  assert.ok(ownerLines[0].includes('总账夹具甲'))
  t.diagnostic(`groupIdx=${groupLines.length} ownerIdx=${ownerLines.length} line=${JSON.stringify(groupLines[0] ?? '')}`)
  db.close()
})
