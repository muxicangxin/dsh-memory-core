/**
 * M-002 AC-3 / AC-4（S3b 做法提示：触发词派生 → 匹配 → 注入 → 频控 → 常驻索引 → 条件 cap）。
 *
 * 判据来源：docs/process/input/M-002-需求核对件.md（AC-3 / AC-4 / AC-2 的 3280 口径）
 *          + reports/research/procedural-scan.md v3 §3（P1 触发层 / P2 条目结构 / P3 注入时机）
 *          + reports/research/recall-scan.md v3 §4.3（预算 / 去重 / 不污染）。
 * 被测版本：S3b v2（RT-14 复审前；skills.js sha 见报告）。
 * 纪律：只新增本文件；不改任何既有测试（tests/m002-budget.test.mjs 冻结）与源码；
 *      库一律建在 /tmp；不打开生产库；不 commit。
 * 装置：e2e 用真实插件挂载（apply + agent/pre-step，同 tests/prestep.test.mjs），
 *      纯函数面直接调用；无索引 A/B 用 `git archive HEAD` 干净树。
 *
 * @prd M-002
 * @prdVersion 2026-11-25
 */
import { test } from 'node:test'
import assert from 'node:assert'
import { mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'

const ROOT = join('/tmp', 'm002-s3-' + process.pid)
const DIR = join(ROOT, 'db')
process.env.DY_MEMORY_DIR = DIR
rmSync(ROOT, { recursive: true, force: true })
mkdirSync(DIR, { recursive: true })

const { openDb } = await import('../lib/store/db.js')
const { insertMemory } = await import('../lib/store/memories.js')
const { addRule } = await import('../lib/inject/rules.js')
const { DEFAULTS } = await import('../lib/config.js')
const { scopeForSession } = await import('../lib/scope.js')
const { noticeMessage } = await import('../lib/inject/notice.js')
const { RawArchive } = await import('../lib/ingest/archive.js')
const { CARRYOVER_BUDGET } = await import('../lib/inject/carryover.js')
const { PREFERENCE_BUDGET } = await import('../lib/inject/preference.js')
const { deriveSkillTriggers, extractSkill } = await import('../lib/ingest/classes.js')
const skills = await import('../lib/inject/skills.js')
const stable = await import('../lib/inject/stable.js')
const {
  matchSkills, validateTriggers, parseTriggers, renderHint, renderBody,
  createSkillState, commitSkillInjection, shouldInjectSkill, resetSkillProcessState,
  SKILL_HINT_MAX_CHARS, SKILL_BODY_MAX_CHARS, SKILL_DAY_CAP,
} = skills
const {
  buildStable, buildSkillsIndex, STABLE_TOTAL_CAP, SKILLS_TOTAL_CAP, SKILLS_INDEX_BUDGET, effectiveStableCap,
} = stable

const pathOf = (p) => p
const sha = (s) => createHash('sha256').update(String(s)).digest('hex')
const SEG = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const graphemes = (value) => Array.from(SEG.segment(String(value ?? '')), (x) => x.segment)
const glen = (value) => graphemes(value).length

const ownerScope = () => scopeForSession({ cwd: '/tmp/m002-s3-owner', isOwner: true })
const groupScope = () => scopeForSession({ cwd: '/sdcard/DSHA/渠道/qq-群/1001', isOwner: false })
const freshDb = (name) => openDb(join(DIR, 'db-' + name)).db

const RT_SENTENCE = '以后遇到 v.douyin.com 的分享页，就按这个流程做：先看标题，再存图'
const PURE_LINK = 'https://v.douyin.com/abc123/'
const SHARE_TEXT = '复制打开抖音，看看【汐的作品】 https://v.douyin.com/abc123/ 复制此链接'
const VALID_TRIGGERS = ['host:v.douyin.com', 'kw:图文短链', 'kw:分享页']

let skillSeq = 0
/** 插一条 skill；默认带「合法 triggers（host + 2 kw）」与真标题/步骤。 */
const seedSkill = async (db, {
  title = '抖音图文短链处理', triggers = VALID_TRIGGERS, steps = ['走 share 页', '取 SSR JSON', '存图集'],
  text = null, importance = 0.8, createdAt = Date.now() - (++skillSeq * 10), meta = {},
} = {}) => insertMemory(db, {
  kind: 'skill',
  text: text ?? `做法：${title}`,
  importance,
  createdAt,
  meta: { title, steps, ...(triggers ? { triggers } : {}), ...meta },
})

const countSummary = (messages, summary) => messages.filter((m) => m?.source?.summary === summary).length
const hasSkillBlock = (messages) => messages.some((m) => String(m?.content?.[0]?.text ?? '').includes('【做法·'))

/** 真实插件挂载（e2e）：与 tests/prestep.test.mjs 同装置。 */
const mountPlugin = async (overrides = {}) => {
  const handlers = {}
  const ctx = {
    get(name) {
      if (name === 'tools') return { register: () => {} }
      if (name === 'systemPrompt') return { context: () => () => {} }
      if (name === 'agents') return {}
      return undefined
    },
    on(evt, fn) { handlers[evt] = fn },
    logger: { info() {}, warn() {} },
    provide() { return () => {} },
  }
  const mod = await import('../lib/index.js')
  mod.apply(ctx, { ownerQQ: '1000000001', ...overrides })
  const OWNER_CWD = '/root/qq-agent/QQ会话/私聊_1000000001'
  const call = async (sid, text, turn = 1) => {
    const agent = { session: { header: { cwd: OWNER_CWD, id: sid } } }
    const messages = [{ source: { kind: 'user' }, content: [{ type: 'text', text }] }]
    const out = await handlers['agent/pre-step']({ agent, messages, step: 1, turn }, async () => ({ kind: 'enter', messages: [...messages] }))
    return out.messages.slice(1)
  }
  return { call }
}

// ───────────────────────────── AC-3 触发词派生 ─────────────────────────────

test('derive triggers：RT 句只出 host、不造假 kw；普通文本/单短语不派生（AC-3）', (t) => {
  // @case TC-M002-S3-01
  const rt = deriveSkillTriggers(RT_SENTENCE)
  assert.deepEqual(rt, ['host:v.douyin.com'], 'RT 句只应有 host 触发，不得有假 kw（douyin/com/的分享页/就按这个流程做）')
  assert.ok(rt.every((x) => x.startsWith('host:')), 'RT 句派生结果里不应出现任何 kw:')
  for (const fake of ['kw:douyin', 'kw:com', 'kw:的分享页', 'kw:就按这个流程做', 'kw:https']) {
    assert.ok(!rt.some((x) => x.toLowerCase() === fake), `不得造出假 kw：${fake}`)
  }
  assert.deepEqual(deriveSkillTriggers('douyin com'), [], '裸词 douyin com 不在教学句里 → 不派生')
  assert.deepEqual(deriveSkillTriggers('分享页'), [], '单个短语不在教学句里 → 不派生')

  // 真实教学句（带主谓谓词）：至少 2 个不同 kw，且整体通过登记校验
  const teaching = '以后遇到抖音图文短链就这样做：先走 share 页取 SSR，再存图集'
  const good = deriveSkillTriggers(teaching)
  const kws = good.filter((x) => x.startsWith('kw:'))
  assert.ok(new Set(kws.map((x) => x.toLowerCase())).size >= 2, `真实教学句应派生 ≥2 个不同 kw，实际 ${JSON.stringify(good)}`)
  assert.equal(validateTriggers(good).ok, true, '派生结果应能通过登记校验（kw 有效、无泛词）')
  // 带 URL 的教学句：URL 已被 strip 成 host，不得把 host label 再变成 kw
  const withUrl = deriveSkillTriggers('以后遇到 https://v.douyin.com/abc/ 这种分享页，就按这个流程做：先看标题再存图')
  assert.deepEqual(withUrl, ['host:v.douyin.com'], '带 URL 的教学句只出 host（URL/host token 不得变 kw）')
  // extractSkill 的出口同样带 triggers（写入侧契约）
  const ext = extractSkill(teaching)
  assert.equal(ext?.kind, 'skill')
  assert.ok((ext.triggers ?? []).filter((x) => x.startsWith('kw:')).length >= 2, 'extractSkill 应把派生 triggers 一并返回')
  t.diagnostic(`RT=${JSON.stringify(rt)} good=${JSON.stringify(good)} withUrl=${JSON.stringify(withUrl)}`)
})

test('AC-3 主路径：教学句 → 落库 triggers → 纯短链/整段分享文案必须命中（AC-3）', async (t) => {
  // @case TC-M002-S3-02
  // 真实链路：deriveSkillTriggers(RT 句) 只出 host ⇒ 落库后 triggers 只有 host ⇒ 纯短链应命中。
  // 这是 AC-3 的 ①纯短链 ②整段分享文案 两种输入形态；当前实现若不命中，即为被测缺陷（不得放宽断言）。
  const db = freshDb('hostonly')
  const triggers = deriveSkillTriggers(RT_SENTENCE)
  assert.deepEqual(triggers, ['host:v.douyin.com'], '前置：RT 句派生只有 host')
  const id = await seedSkill(db, { title: '抖音图文短链处理', triggers, steps: ['走 share 页', '存图集'] })
  const owner = ownerScope()
  const hitLink = matchSkills(db, PURE_LINK, { scope: owner })
  const hitShare = matchSkills(db, SHARE_TEXT, { scope: owner })
  t.diagnostic(`trigger=${JSON.stringify(triggers)} validateOk=${validateTriggers(triggers).ok} indexLines=${buildSkillsIndex(db).length} linkHits=${JSON.stringify(hitLink.map((x) => x.id))} shareHits=${JSON.stringify(hitShare.map((x) => x.id))} id=${id}`)
  assert.deepEqual(hitLink.map((x) => x.id), [id], '纯短链（AC-3 ①）必须命中该做法')
  assert.deepEqual(hitShare.map((x) => x.id), [id], '整段分享文案（AC-3 ②）必须命中该做法')
  assert.match(hitLink[0]?.hint ?? '', new RegExp(`dy_memory_detail\\(${id}\\)`), '命中条目应给展开入口')
  db.close()
})

test('误触发回归（端到端）：douyin com / 分享页 / 泛词 / 子域伪装都不注入（AC-3）', async (t) => {
  // @case TC-M002-S3-03
  const db = freshDb('falsepos')
  // 合法条目：host 边界 + 2 个登记 kw（分享页/存图集）；旧的「无 triggers」条目永远不该命中
  const validId = await seedSkill(db, { title: '深链处理', triggers: ['host:v.douyin.com', 'kw:分享页', 'kw:存图集'] })
  const oldId = await seedSkill(db, { title: '旧的无 triggers', triggers: null })
  const owner = ownerScope()
  const ids = (text, scope = owner) => matchSkills(db, text, { scope }).map((x) => x.id)
  assert.deepEqual(ids('douyin com'), [], '裸词 douyin com 不得命中')
  assert.deepEqual(ids('分享页'), [], '单个登记 kw 不得命中（≥2 kw 才触发）')
  assert.deepEqual(ids('抖音'), [], '泛词不得命中')
  assert.deepEqual(ids('https://evilv.douyin.com/x'), [], 'evilv.douyin.com 不属 v.douyin.com（label 边界）')
  assert.deepEqual(ids('https://v.douyin.com.evil.com/x'), [], 'v.douyin.com.evil.com 不属 v.douyin.com')
  // 对照（证明上面的 [] 不是恒绿）：host 命中 + 两个 kw 同时命中都能触发
  assert.deepEqual(ids('https://v.douyin.com/x'), [validId], '对照：host 命中应触发合法条目')
  assert.deepEqual(ids('分享页 存图集'), [validId], '对照：≥2 个登记 kw 命中应触发')
  assert.ok(oldId && !ids('分享页 存图集').includes(oldId), '旧的无 triggers 条目永远不命中')

  // scope 闸（L-04）：group/缺 scope 不得命中 owner 的做法，并留审计原因
  const audits = []
  assert.deepEqual(matchSkills(db, 'https://v.douyin.com/x', { scope: groupScope(), audit: (e) => audits.push(e) }).map((x) => x.id), [], 'group scope 不命中 owner 做法')
  assert.deepEqual(matchSkills(db, 'https://v.douyin.com/x', { audit: (e) => audits.push(e) }).map((x) => x.id), [], '缺 scope 不命中')
  assert.ok(audits.some((e) => e?.reason === 'scope-not-owner'), 'scope 拒绝应可审计')

  // 端到端：真实 pre-step 用普通文本不得出现做法提示
  resetSkillProcessState()
  const { call } = await mountPlugin()
  const out = await call('fp-s1', 'douyin com')
  assert.equal(countSummary(out, '做法提示'), 0, 'e2e：douyin com 不得注入做法提示')
  assert.equal(hasSkillBlock(out), false, 'e2e：任何注入消息都不应含【做法·')
  db.close()
})

// ───────────────────────────── AC-3 渲染与不污染 ─────────────────────────────

test('注入形态：body 含 dy_memory_detail(id) 且 ≤400 grapheme；hint ≤60；noBody 降级（AC-3）', async (t) => {
  // @case TC-M002-S3-04
  const db = freshDb('render')
  const LONG_TRIGGERS = ['host:long.example.com', 'kw:长步甲', 'kw:长步乙']
  const SUS_TRIGGERS = ['host:sus.example.com', 'kw:疑甲', 'kw:疑乙']
  const id = await seedSkill(db, {
    title: '长步骤做法', triggers: LONG_TRIGGERS,
    steps: Array.from({ length: 40 }, (_, i) => `第${i + 1}步：` + '很长的步骤'.repeat(6)),
  })
  const suspectId = await seedSkill(db, { title: '可疑做法', triggers: SUS_TRIGGERS, meta: { suspect: true } })
  const hit = matchSkills(db, 'https://long.example.com/x', { scope: ownerScope() })
  assert.deepEqual(hit.map((x) => x.id), [id], '前置：命中长步骤做法')
  const body = renderBody(hit[0])
  assert.ok(body.includes(`→ dy_memory_detail(${id})`), 'body 必须带展开入口（末行）')
  assert.ok(glen(body) <= SKILL_BODY_MAX_CHARS, `body 应 ≤${SKILL_BODY_MAX_CHARS} grapheme，实际 ${glen(body)}`)
  assert.ok(body.trimEnd().endsWith(`dy_memory_detail(${id})`), '长 steps 截断后展开入口仍须在末行')
  const hint = renderHint(hit[0])
  assert.ok(glen(hint) <= SKILL_HINT_MAX_CHARS, `hint 应 ≤${SKILL_HINT_MAX_CHARS} grapheme，实际 ${glen(hint)}`)
  assert.ok(hint.includes(`dy_memory_detail(${id})`), 'hint 必须带展开入口')
  assert.equal(hit[0].noBody, false)

  // suspect → noBody：不注 body，但 hint 仍可用（降级而不是消失）
  const sus = matchSkills(db, 'https://sus.example.com/x', { scope: ownerScope() }).find((x) => x.id === suspectId)
  assert.ok(sus, '可疑做法仍可被匹配到（用于降级）')
  assert.equal(sus.noBody, true, 'suspect 应标 noBody')
  assert.equal(renderBody(sus), '', 'noBody 条目不得渲染 body')
  assert.ok(renderHint(sus).includes(`dy_memory_detail(${suspectId})`), 'noBody 条目降级为 hint（仍给入口）')
  t.diagnostic(`bodyLen=${glen(body)} hintLen=${glen(hint)} noBody=${sus.noBody}`)
  db.close()
})

test('不污染：noticeMessage 的注入消息被 linesFor() 丢弃（不归档、不回写 P4）（AC-4）', async (t) => {
  // @case TC-M002-S3-05
  const db = freshDb('pollution')
  const archive = new RawArchive({ db, dir: join(ROOT, 'raw'), cwdPrefixes: ['/sdcard/DSHA/渠道/qq'], log: { info() {}, warn() {} } })
  const notice = noticeMessage('【做法·测试】\n1. 一步\n→ dy_memory_detail(9)', '做法提示')
  assert.equal(notice.source?.kind, 'plugin:dy-memory')
  assert.equal(notice.source?.summary, '做法提示')
  assert.deepEqual(archive.linesFor('user/message', { data: { message: notice } }), [], '注入消息不得被归档')
  // 装置自检：真实用户消息必须被归档，否则上面的 [] 是恒绿
  const real = archive.linesFor('user/message', { data: { message: { role: 'user', content: [{ type: 'text', text: '真实用户：今天去看海' }] } } })
  assert.equal(real.length, 1, '装置自检：真实用户消息应归档 1 行')
  t.diagnostic(`notice.source=${JSON.stringify(notice.source)} injectedLines=0 realLines=${real.length}`)
  db.close()
})

// ───────────────────────────── 频控（两阶段 + 双保险） ─────────────────────────────

test('频控两阶段：should 纯判定（不改 state）→ commit 才计数；同会话 1 次、24h 2 次（AC-3）', (t) => {
  // @case TC-M002-S3-06
  const T0 = 1_800_000_000_000
  resetSkillProcessState()
  const skill = { id: 7001, text: '做法：频控', meta: {} }
  const state = createSkillState()
  const first = shouldInjectSkill(state, skill, { now: T0 })
  assert.equal(first.inject, true)
  assert.equal(first.reason, 'ok')
  assert.equal(state.injected.size, 0, 'shouldInjectSkill 不得写 state（否则「试探即消耗额度」）')
  const commit = commitSkillInjection(state, skill, { now: T0 })
  assert.equal(commit.ok, true)
  assert.ok(state.injected.has(7001), 'commit 之后才记 state')
  const same = shouldInjectSkill(state, skill, { now: T0 + 3600_000 })
  assert.deepEqual([same.inject, same.reason], [false, 'session-done'], '同会话第二次不得再注')
  const state2 = createSkillState()
  const second = shouldInjectSkill(state2, skill, { now: T0 + 3600_000 })
  assert.deepEqual([second.inject, second.reason], [true, 'ok'], '新会话 24h 内第二次可注')
  commitSkillInjection(state2, skill, { now: T0 + 3600_000 })
  const state3 = createSkillState()
  const third = shouldInjectSkill(state3, skill, { now: T0 + 2 * 3600_000 })
  assert.deepEqual([third.inject, third.reason], [false, 'day-cap'], `24h 内第三次应 day-cap（cap=${SKILL_DAY_CAP}）`)
  t.diagnostic(`first=${first.reason} same=${same.reason} second=${second.reason} third=${third.reason}`)
})

test('频控双保险不重复计数：Map+meta 同一笔只算 1 次；未来时间戳 clamp；脏值 fail-open（AC-3）', (t) => {
  // @case TC-M002-S3-07
  const T0 = 1_800_000_000_000
  resetSkillProcessState()
  // 同一笔注入（同一时间戳）同时落在进程 Map 与 meta → 只算 1 次（旧版 double count 回归）
  const skillMeta = { id: 7002, text: '做法：双保险', meta: { lastInjectedAt: T0 } }
  const st = createSkillState()
  assert.equal(shouldInjectSkill(st, skillMeta, { now: T0 + 3600_000 }).inject, true, 'meta 只算 1 次 → 新会话第二次仍可注')
  commitSkillInjection(st, skillMeta, { now: T0 })
  const st2 = createSkillState()
  const after = shouldInjectSkill(st2, skillMeta, { now: T0 + 3600_000 })
  assert.equal(after.inject, true, 'Map 与 meta 同一时间戳不得叠加成 day-cap')

  // 未来时间戳 → clamp 到 now（不永久卡死），原因可审计
  resetSkillProcessState()
  const future = shouldInjectSkill(createSkillState(), { id: 7003, meta: { lastInjectedAt: T0 + 999 * 3600_000 } }, { now: T0 })
  assert.equal(future.inject, true, '未来时间戳应 clamp 后放行（fail-open）')
  assert.ok((future.ignored ?? []).includes('future-clamped'), '应留 future-clamped 原因')

  // 脏值 → 按无记录处理（fail-open），留 dirty 原因
  const dirty = shouldInjectSkill(createSkillState(), { id: 7004, meta: { lastInjectedAt: 'abc' } }, { now: T0 })
  assert.equal(dirty.inject, true, '脏 lastInjectedAt 应 fail-open')
  assert.ok((dirty.ignored ?? []).includes('dirty-meta-lastInjectedAt'), '应留脏值原因')

  // 时间回拨：now 早于已记录时间 → 不抛、不重复计数（clamp 后只算 1）
  resetSkillProcessState()
  commitSkillInjection(createSkillState(), { id: 7005, meta: {} }, { now: T0 })
  const rewind = shouldInjectSkill(createSkillState(), { id: 7005, meta: { lastInjectedAt: T0 } }, { now: T0 - 3600_000 })
  assert.equal(rewind.inject, true, '回拨不应把已有记录当 2 条')
  assert.ok(typeof rewind.reason === 'string')
  t.diagnostic(`doubleCount=${after.inject} future=${JSON.stringify(future.ignored)} dirty=${JSON.stringify(dirty.ignored)} rewind=${rewind.reason}`)
})

// ───────────────────────────── e2e 注入 + 持久化 ─────────────────────────────

test('e2e 注入：pre-step 注入做法提示 + 频控 + meta.lastInjectedAt 合并写（AC-3/AC-4）', async (t) => {
  // @case TC-M002-S3-08
  resetSkillProcessState()
  const rootDb = openDb(DIR).db
  const id = await seedSkill(rootDb, { title: 'E2E 深链做法', importance: 0.95 })
  rootDb.close()
  const { call } = await mountPlugin()

  const first = await call('e2e-a', PURE_LINK, 1)
  const skillMsgs = first.filter((m) => m?.source?.summary === '做法提示')
  assert.equal(skillMsgs.length, 1, 'e2e：首轮应注入 1 条做法提示')
  const text = String(skillMsgs[0].content?.[0]?.text ?? '')
  assert.ok(text.startsWith('【做法·'), `做法块形态不对：${text.slice(0, 40)}`)
  assert.ok(text.includes(`dy_memory_detail(${id})`), '做法块必须带展开入口')
  assert.equal(skillMsgs[0].source.kind, 'plugin:dy-memory', '必须走 notice 通道')

  // 持久化：meta 合并写（既有 triggers/title/steps 不被覆盖）
  const checkDb = openDb(DIR).db
  const row = checkDb.prepare('SELECT meta FROM memories WHERE id=?').get(id)
  const meta = JSON.parse(String(row?.meta ?? '{}'))
  checkDb.close()
  assert.deepEqual(meta.triggers, VALID_TRIGGERS)
  assert.equal(meta.title, 'E2E 深链做法')
  assert.equal(meta.steps.length, 3)
  assert.ok(Number.isFinite(Number(meta.lastInjectedAt)) && Number(meta.lastInjectedAt) > 0, 'lastInjectedAt 应写回（进程重启后的兜底）')

  const second = await call('e2e-a', PURE_LINK, 2)
  assert.equal(countSummary(second, '做法提示'), 0, 'e2e：同会话第二次不得再注')
  const third = await call('e2e-b', PURE_LINK, 1)
  assert.equal(countSummary(third, '做法提示'), 1, 'e2e：新会话 24h 内第二次可注')
  const fourth = await call('e2e-c', PURE_LINK, 1)
  assert.equal(countSummary(fourth, '做法提示'), 0, 'e2e：24h 内第三次应被 day-cap 挡住')
  t.diagnostic(`first=${skillMsgs.length} same=${countSummary(second, '做法提示')} newSession=${countSummary(third, '做法提示')} third=${countSummary(fourth, '做法提示')} lastInjectedAt=${meta.lastInjectedAt}`)
})

test('hits 总闸：hitsInjectEnabled=false 时做法提示也不注入（AC-3/AC-4）', async (t) => {
  // @case TC-M002-S3-09
  assert.equal(DEFAULTS.skillHintEnabled, true, '配置默认应开 skillHintEnabled')
  assert.equal(DEFAULTS.hitsInjectEnabled, true, '配置默认应开 hitsInjectEnabled')
  // 源码判据：hits 总闸必须排在 skill 块之前，skill 块必须自己再判 skillHintEnabled
  const src = readFileSync(join(process.cwd(), 'lib/index.js'), 'utf8')
  const gateIdx = src.indexOf('if (!cfg.hitsInjectEnabled) return withSessionIndex(decision)')
  const skillIdx = src.indexOf('matchSkills(db, built.user')
  const noticeIdx = src.indexOf("sessionNotices.push(noticeMessage(text, '做法提示'))")
  const commitIdx = src.indexOf('commitSkillInjection(skillState, skill,')
  assert.ok(gateIdx >= 0 && skillIdx > gateIdx, 'hits 总闸必须在 skill 匹配之前')
  assert.ok(src.includes('cfg.skillHintEnabled !== false'), 'skill 块应单独受 skillHintEnabled 控制')
  assert.ok(noticeIdx > skillIdx && commitIdx > noticeIdx, '顺序必须是 匹配 → 注入 → commit')
  // 端到端：关掉 hits 总闸后，同一条触发器文本不再注入任何东西
  resetSkillProcessState()
  const rootDb = openDb(DIR).db
  await seedSkill(rootDb, { title: '门控做法', importance: 0.96 })
  rootDb.close()
  const { call } = await mountPlugin({ hitsInjectEnabled: false })
  const out = await call('gate-s1', PURE_LINK, 1)
  assert.equal(hasSkillBlock(out), false, 'e2e：hits 关闭时不得注入做法块')
  assert.equal(out.length, 0, 'e2e：hits 关闭时 pre-step 不应追加任何注入消息')
  t.diagnostic(`gateIdx=${gateIdx} skillIdx=${skillIdx} noticeIdx=${noticeIdx} commitIdx=${commitIdx} messages=${out.length}`)
})

// ───────────────────────────── 条件 cap（无索引 A/B + 有索引 1880/1400） ─────────────────────────────

test('无索引：低负载 buildStable 与 HEAD 基线逐字节相同，旧无 triggers 条目不影响输出（AC-2）', async (t) => {
  // @case TC-M002-S3-10
  const BASE_TREE = join(ROOT, 'base')
  mkdirSync(BASE_TREE, { recursive: true })
  const REPO = process.cwd()
  execFileSync('sh', ['-c', `git -C '${REPO}' archive HEAD | tar -x -C '${BASE_TREE}'`])
  const baseline = await import(join(BASE_TREE, 'lib/inject/stable.js'))

  const db = freshDb('noindex')
  const cwd = join(ROOT, 'low-cwd')
  mkdirSync(cwd, { recursive: true })
  writeFileSync(join(cwd, '事实卡.md'), ['# 事实卡', '', '## 全局', '- 主人喜欢看海', '- 汐是数字生命'].join('\n'))
  writeFileSync(join(cwd, '话头.md'), ['- [ ] 还没接上的话头一', '- [ ] 还没接上的话头二'].join('\n'))
  const NOW = Date.now()
  db.prepare(`INSERT INTO shortterm(self_id,scope_type,scope_id,kind,content,context,importance,at,expires_at,created_at,meta)
    VALUES('','owner','','约定','周六一起看电影','主人提过',0.7,?,?,?,'{}')`).run(NOW - 1000, NOW + 86400_000, NOW - 1000)
  await insertMemory(db, { kind: 'relation', text: '喜欢看海', importance: 0.7, createdAt: NOW - 3000 })
  await insertMemory(db, { kind: 'relation', text: '爱吃海鲜', importance: 0.7, createdAt: NOW - 2000 })
  addRule(db, { text: '回答前先看事实卡', scope: { level: 'owner' } })
  const opts = { db, scope: ownerScope(), ownerQQ: '1000000001', budget: DEFAULTS.injectBudget, rulesBudget: DEFAULTS.rulesBudget }
  const before = baseline.buildStable(cwd, opts)
  const after = buildStable(cwd, opts)
  assert.ok(before.length > 0 && before.length <= STABLE_TOTAL_CAP.owner, `装置自检：低负载基线应 ≤1640，实际 ${before.length}`)
  assert.equal(sha(after), sha(before), `无索引低负载必须与 HEAD 逐字节相同（HEAD ${before.length} / 新版 ${after.length}）`)
  assert.equal(after.includes('【做法·可触发索引】'), false, '无可用索引不应出现做法索引段')

  // 旧的无 triggers 条目（生产 11 条同形）不得改变常驻块
  await seedSkill(db, { title: '旧的无 triggers', triggers: null, importance: 0.9 })
  const withOld = buildStable(cwd, opts)
  assert.equal(sha(withOld), sha(after), '旧的「无 triggers」skill 不得改变 buildStable 输出（不列索引）')
  assert.equal(withOld.includes('【做法·可触发索引】'), false)
  t.diagnostic(`lowload HEAD=${before.length} NEW=${after.length} same=true withOldSkill=${withOld.length} idxGone=true`)
  db.close()
})

test('有索引：owner cap 1880 / 群 1400（API 值）+ 索引存在时 cap 真的放宽到 1880（AC-2）', async (t) => {
  // @case TC-M002-S3-11
  assert.deepEqual({ ...STABLE_TOTAL_CAP }, { owner: 1640, group: 1160 }, '基线 cap 必须保持 1640/1160')
  assert.deepEqual({ ...SKILLS_TOTAL_CAP }, { owner: 1880, group: 1400 }, '有索引用 1880/1400')
  assert.equal(SKILLS_INDEX_BUDGET, 240, '索引预算 240')
  assert.deepEqual(
    [effectiveStableCap(true, false), effectiveStableCap(true, true), effectiveStableCap(false, false), effectiveStableCap(false, true)],
    [1640, 1880, 1160, 1400], 'effectiveStableCap 四组合',
  )
  // AC-2 的「有索引」总账口径：stable 1880 + carryover 440 + digest 400 + preference 180 + decisions 380 = 3280
  assert.equal(SKILLS_TOTAL_CAP.owner + CARRYOVER_BUDGET + 400 + PREFERENCE_BUDGET + 380, 3280, '有索引时整块常驻总账应为 3280')

  // 判别 fixture：各段内容合计 1744（>1640，≤1880）且带 5 条有效索引 ⇒ 若 cap 仍是 1640 会先丢 shortterm；
  // 现在 shortterm/pin/索引都必须在，证明生效 cap = 1880。
  const db = freshDb('withindex')
  const cwd = join(ROOT, 'cap-cwd')
  mkdirSync(cwd, { recursive: true })
  const factsLines = Array.from({ length: 24 }, (_, i) => `- 事实${String(i).padStart(2, '0')}：` + '内容'.repeat(6))
  writeFileSync(join(cwd, '事实卡.md'), ['# 事实卡', '', '## 全局', ...factsLines.slice(0, 12), '## 主人', ...factsLines.slice(12)].join('\n'))
  writeFileSync(join(cwd, '话头.md'), Array.from({ length: 5 }, (_, i) => `- [ ] 便签第${i} ` + '话'.repeat(8)).join('\n'))
  const NOW = Date.now()
  for (let i = 0; i < 2; i++) {
    db.prepare(`INSERT INTO shortterm(self_id,scope_type,scope_id,kind,content,context,importance,at,expires_at,created_at,meta)
      VALUES('','owner','',?,?,?,0.7,?,?,?,'{}')`).run('约定', `短期第${i}条：` + '约定'.repeat(18), '主人提过', NOW - 1000, NOW + 86400_000, NOW - 1000)
  }
  for (let i = 0; i < 5; i++) addRule(db, { text: `规则${i}：` + '必须遵守'.repeat(17), scope: { level: 'owner' } })
  for (let i = 0; i < 12; i++) await insertMemory(db, { kind: 'relation', text: `记得第${i}条 ` + '重要'.repeat(17), importance: 0.6, createdAt: NOW - 1000 - i })
  for (let i = 0; i < 6; i++) {
    await seedSkill(db, {
      title: `做法索引条目第${i}号 ` + '标题'.repeat(9),
      triggers: [`host:s${i}.example.com`, `kw:索引词甲${i}`, `kw:索引词乙${i}`],
      importance: 0.6,
    })
  }
  const opts = { db, scope: ownerScope(), ownerQQ: '1000000001', budget: DEFAULTS.injectBudget, rulesBudget: DEFAULTS.rulesBudget }
  const idx = buildSkillsIndex(db, { now: Date.now() })
  assert.ok(idx.length >= 2, '装置自检：应生成做法索引')
  const out = buildStable(cwd, opts)
  assert.ok(out.includes('【做法·可触发索引】'), '有索引时应注入索引段')
  assert.ok(out.includes('【记忆·最近三天（短期）】'), 'cap=1880 时 shortterm 不应被丢（若 cap=1640 必丢）')
  assert.ok(out.includes('【记忆·便签'), 'pin 应在')
  assert.ok(out.length > STABLE_TOTAL_CAP.owner, `本 fixture 应超过基线 cap 1640，实际 ${out.length}`)
  assert.ok(out.length <= SKILLS_TOTAL_CAP.owner, `有索引时 owner ≤1880，实际 ${out.length}`)

  // 群侧拿不到索引（L-04 owner-only fail-closed）⇒ 群仍按 1160
  const groupOut = buildStable(cwd, { ...opts, scope: groupScope() })
  assert.equal(groupOut.includes('【做法·可触发索引】'), false, '群会话不得注入 owner 做法索引（fail-closed）')
  assert.ok(groupOut.length <= STABLE_TOTAL_CAP.group, `群仍 ≤1160，实际 ${groupOut.length}`)
  t.diagnostic(`withIndexLen=${out.length} idxBlockGraphemes=${glen(idx.join('\n'))} idxLines=${idx.length} groupLen=${groupOut.length}`)
  db.close()
})

test('有索引 + 内容 >1880：按优先级丢段生效且不超 1880（AC-2 / L-05）', async (t) => {
  // @case TC-M002-S3-12
  const mkFixture = async (name, shorttermRows) => {
    const db = freshDb(name)
    const cwd = join(ROOT, name + '-cwd')
    mkdirSync(cwd, { recursive: true })
    const factsLines = Array.from({ length: 24 }, (_, i) => `- 事实${String(i).padStart(2, '0')}：` + '内容'.repeat(6))
    writeFileSync(join(cwd, '事实卡.md'), ['# 事实卡', '', '## 全局', ...factsLines.slice(0, 12), '## 主人', ...factsLines.slice(12)].join('\n'))
    writeFileSync(join(cwd, '话头.md'), Array.from({ length: 5 }, (_, i) => `- [ ] 便签第${i} ` + '话'.repeat(8)).join('\n'))
    const NOW = Date.now()
    for (let i = 0; i < shorttermRows; i++) {
      db.prepare(`INSERT INTO shortterm(self_id,scope_type,scope_id,kind,content,context,importance,at,expires_at,created_at,meta)
        VALUES('','owner','',?,?,?,0.7,?,?,?,'{}')`).run('约定', `短期第${i}条：` + '约定'.repeat(18), '主人提过', NOW - 1000, NOW + 86400_000, NOW - 1000)
    }
    for (let i = 0; i < 5; i++) addRule(db, { text: `规则${i}：` + '必须遵守'.repeat(17), scope: { level: 'owner' } })
    for (let i = 0; i < 12; i++) await insertMemory(db, { kind: 'relation', text: `记得第${i}条 ` + '重要'.repeat(17), importance: 0.6, createdAt: NOW - 1000 - i })
    for (let i = 0; i < 6; i++) {
      await seedSkill(db, { title: `索引条目第${i}号 ` + '标题'.repeat(9), triggers: [`host:t${name}${i}.example.com`, `kw:词甲${i}`, `kw:词乙${i}`], importance: 0.6 })
    }
    const opts = { db, scope: ownerScope(), ownerQQ: '1000000001', budget: DEFAULTS.injectBudget, rulesBudget: DEFAULTS.rulesBudget }
    return { db, cwd, opts }
  }
  // 1) 无 shortterm 的大内容控制组：拿到除 shortterm 外的全部段（≤1880，不丢）
  const ctl = await mkFixture('capctl', 0)
  const ctlOut = buildStable(ctl.cwd, ctl.opts)
  assert.ok(!ctlOut.includes('【记忆·最近三天（短期）】'))
  // 2) 同内容 + 5 行 shortterm（342 字）⇒ 预丢总量 = 控制组 + shortterm 段（342）+1
  const big = await mkFixture('capbig', 5)
  const bigOut = buildStable(big.cwd, big.opts)
  const predicted = ctlOut.length + 342 + 1
  assert.ok(predicted > SKILLS_TOTAL_CAP.owner, `装置自检：预丢总量应 >1880，实际 ${predicted}`)
  assert.ok(bigOut.length <= SKILLS_TOTAL_CAP.owner, `丢段后必须 ≤1880，实际 ${bigOut.length}`)
  assert.ok(bigOut.length < predicted, '应确实发生丢段')
  assert.equal(bigOut.includes('【记忆·最近三天（短期）】'), false, '丢段优先级第一：shortterm 先被整段丢掉')
  assert.ok(bigOut.includes('【做法·可触发索引】'), '索引段应保留（丢序在 shortterm/pin/事实卡尾之后）')
  assert.ok(bigOut.includes('【记忆·事实卡（必须遵守）】') && bigOut.includes('【事实卡结束】'), '事实卡段头尾成对（不留半标题）')
  t.diagnostic(`control=${ctlOut.length} predictedPreDrop=${predicted} after=${bigOut.length} cap=${SKILLS_TOTAL_CAP.owner}`)
  ctl.db.close(); big.db.close()
})

// ───────────────────────────── 常驻做法索引 ─────────────────────────────

test('做法索引：≤6 条/≤240 grapheme/每条≤40；旧无 triggers 与单 kw 不列；flag/ZWJ 不切半（AC-2/AC-3）', async (t) => {
  // @case TC-M002-S3-13
  const db = freshDb('index')
  const now = Date.now()
  const FAMILY = '👨‍👩‍👧‍👦'
  for (let i = 0; i < 8; i++) {
    await seedSkill(db, {
      title: `【${i}】` + '🇨🇳'.repeat(30) + FAMILY.repeat(20),
      triggers: [`host:i${i}.example.com`, `kw:词甲${i}`, `kw:词乙${i}`],
      createdAt: now - 100 - i,
    })
  }
  await seedSkill(db, { title: '旧的无 triggers', triggers: null, importance: 0.99, createdAt: now - 5 })
  await seedSkill(db, { title: '单 kw 无效', triggers: ['kw:词甲0'], importance: 0.99, createdAt: now - 4 })
  const idx = buildSkillsIndex(db, { now })
  assert.ok(Array.isArray(idx) && idx.length >= 3, '索引应返回 [head, ...lines, tail]')
  assert.equal(idx[0], '【做法·可触发索引】')
  assert.equal(idx.at(-1), '【做法索引结束】')
  const lines = idx.slice(1, -1)
  assert.ok(lines.length <= 6, `索引条数应 ≤6，实际 ${lines.length}`)
  assert.ok(glen(idx.join('\n')) <= SKILLS_INDEX_BUDGET, `索引整段应 ≤240 grapheme，实际 ${glen(idx.join('\n'))}`)
  for (const line of lines) {
    assert.ok(line.startsWith('- [做法] '), `索引行形态不对：${line}`)
    assert.ok(glen(line) <= 40, `每条索引行应 ≤40 grapheme，实际 ${glen(line)}`)
    // flag 必须成对（不成对说明切在代理对/国家旗中间）
    const ri = (line.match(/\p{Regional_Indicator}/gu) ?? []).length
    assert.equal(ri % 2, 0, `flag 不得切半（Regional_Indicator 数应为偶数，实际 ${ri}）：${JSON.stringify(graphemes(line).slice(-3))}`)
    // 不得出现孤立代理项
    assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(line), '不得留孤立高代理')
    assert.ok(!/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(line), '不得留孤立低代理')
    // ZWJ 家族 emoji：要么整簇保留，要么整簇被裁掉（ZWJ 数 = 完整簇数 × 3）
    const families = (line.match(/👨‍👩‍👧‍👦/gu) ?? []).length
    assert.equal((line.match(/\u200d/g) ?? []).length, families * 3, 'ZWJ 家庭 emoji 不得只剩半个成员')
  }
  assert.ok(lines.some((l) => l.endsWith('…')), '超长标题应被截断并以 … 结尾')
  assert.ok(!idx.join('\n').includes('旧的无 triggers'), '旧的无 triggers 条目不得进索引')
  assert.ok(!idx.join('\n').includes('单 kw 无效'), '不足 2 kw 的条目不得进索引')
  assert.equal(glen(idx.join('\n')) <= SKILLS_INDEX_BUDGET, true)
  t.diagnostic(`lines=${lines.length} joinedGlen=${glen(idx.join('\n'))} lineGlens=${JSON.stringify(lines.map(glen))} truncated=${lines.filter((l) => l.endsWith('…')).length}`)
  db.close()
})

// ───────────────────────────── 30/60 边界（extractSkill） ─────────────────────────────

test('extractSkill 30/60 边界：31–60 字带谓词完整保留，>60 截到 60（AC-3）', (t) => {
  // @case TC-M002-S3-14
  // body = '以后' 之后的长度；用无标点填充词，避免被正则终止符截断
  const make = (bodyLen) => '以后' + '甲'.repeat(bodyLen - 3) + '就存图'
  const cases = [30, 31, 60, 61, 120]
  const results = {}
  for (const bodyLen of cases) {
    const input = make(bodyLen)
    assert.equal(input.length, 2 + bodyLen, `装置自检：输入长度应为 2+${bodyLen}`)
    const out = extractSkill(input)?.text ?? ''
    results[bodyLen] = out.length
    if (bodyLen <= 60) {
      assert.equal(out, input, `body ${bodyLen} 字（带谓词）必须完整保留（30→60 的边界回归）`)
      assert.ok(out.endsWith('就存图'), '谓词必须保留（否则 P4 质量闸会判 fragment）')
    } else {
      assert.equal(out.length, 2 + 60, `body ${bodyLen} 字应截到「以后 + 60 字」，实际 ${out.length}`)
      assert.ok(input.startsWith(out), '截断结果必须是原文前缀（不造字）')
      assert.ok(!out.endsWith('就存图'), '>60 时谓词允许被截掉（现状语义）')
    }
  }
  // 30 字是旧上限：31 字必须不再被截（红队判 30→60 的核心理由）
  assert.equal(results[31], 2 + 31, '31 字必须完整保留（旧 30 字上限会截掉第 31 个字）')
  // 非教学句不产 skill
  assert.equal(extractSkill('今天天气不错'), null, '非教学句不得产出 skill')
  t.diagnostic(`outLens=${JSON.stringify(results)}`)
})

// ───────────────────────────── AC-4 跨块去重（函数级 + 接线判据） ─────────────────────────────

test('跨块去重接线：skill id 传入 buildHits 后同 id 不再出现；注入走 notice + commit 一次（AC-4）', async (t) => {
  // @case TC-M002-S3-15
  const src = readFileSync(join(process.cwd(), 'lib/index.js'), 'utf8')
  assert.ok(src.includes('injectedIds: skillInjectedIds'), 'hits 块应接收 skills 已注入的 id')
  assert.ok(src.includes('const hitsResult = buildHits(hits, {'), '接线应改用 buildHits 拿注入集合')
  assert.ok(src.includes('{ ...meta, lastInjectedAt: ts }'), 'persist 必须是「读后合并写」，不得覆盖整个 meta')
  // 函数级：同一 skill id 在 hits 里被排除
  const { buildHits } = await import('../lib/inject/hits.js')
  const hits = [
    { id: 9001, kind: 'skill', text: '做法：抖音图文短链处理', scores: { keyword: 1 } },
    { id: 9002, kind: 'fact', text: '家里有猫', scores: { keyword: 1 } },
  ]
  const withoutSkill = buildHits(hits, { injectedIds: [9001] })
  assert.ok(!withoutSkill.block.includes('抖音图文短链'), 'hint 已注的 skill 不得在 hits 再出现')
  assert.ok(withoutSkill.block.includes('家里有猫'), '其它命中不受影响')
  const control = buildHits(hits, {})
  assert.ok(control.block.includes('抖音图文短链'), '对照：不传 injectedIds 时会重复（跨块必须显式交接 id）')
  t.diagnostic(`hits=${JSON.stringify(withoutSkill.block.split('\n'))} injectedIds=${JSON.stringify(withoutSkill.injectedIds)}`)
})
