/**
 * P1-A″（2026-11-29）：摘要里「她自己的行」改成第一人称 + 人格短标识。
 *
 * 背景：她在 home 读到 `【QQ】汐：你好呀，我是杨汐` 时，以为这是**系统替她回的**
 * （raw 证据 s-ae67bb99.md 15:23:55「the system apparently auto-replied?」）——
 * 摘要用第三人称渲染她自己说过的话，而她的人格 ID 从来没出现在她能看见的地方。
 *
 * 契约口径（本文件断言的）：
 * - `role=self` 的正文行 → `我(self:xxxxxxxx)：正文`（短标识 = selfId 的 uuid 前 8 位）
 * - owner / legacy 行**一个字都不动**（仍是 `主人：` / 老 role 名）
 * - 拿不到 selfId（空 / `self:unknown`）→ **退化回 roleDisplay，绝不丢行、不输出半句**
 * - selfId 只能由调用方从人格层传入：本文件全部用**合成 uuid**，仓库里不出现真值
 *
 * 隔离：全部临时目录；**不打开生产库**（/sdcard/DSHA/记忆/数据、/sdcard/DSHA/生活/数据）。
 */
import assert from 'node:assert'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const BASE = '/tmp/dy-dsid-' + process.pid
process.env.DY_MEMORY_DIR = BASE
rmSync(BASE, { recursive: true, force: true })
mkdirSync(BASE, { recursive: true })

const { openDb } = await import('../lib/store/db.js')
const { RawArchive } = await import('../lib/ingest/archive.js')
const { buildDigest, selfShortLabel, DIGEST_BUDGET } = await import('../lib/inject/digest.js')
// P1-C：另外三处渲染点（群段 / 共享摘要 / 自我近况）—— 见本文件 ⑧–⑬
const { buildSharedDigest, buildSelfRecap, DIGEST_SHARE_BUDGET, SELF_RECAP_BUDGET } = await import('../lib/inject/digest.js')

const HOME = '/sdcard/DSHA/生活/数据/home'
const NOW = 1795826993359 // 固定时钟：避免 12h 窗口漂移
// 合成人格标识（真实值不落仓库；短标识 = uuid 前 8 位）
const SELF_UUID = 'a1b2c3d4-0000-4000-8000-000000000000'
const SELF_ID = `self:${SELF_UUID}`
const SHORT = 'self:a1b2c3d4'

const S_SELF = '哨兵她自己-Wq8n-刚说了一句话'
const S_SELF_B = '哨兵她自己-Ee4r-第二句'
const S_OWNER = '哨兵主人-Ty6u-今天有点累'

// ── P1-C 新增夹具（群段 / 共享摘要 / 自我近况）──────────────────────────────
// 群号用**合成值**：本机 /root/.dsh/sessions 与 /sdcard/DSHA/渠道/qq-群 下都不存在
// （既有测试里的 10000000101 / 900000003 是本机真实群，不能再当"合成号"用）。
const GROUP_NO = '800000002'
const GROUP_NO_B = '800000003'
const GROUP_CWD = `/sdcard/DSHA/渠道/qq-群/${GROUP_NO}`
const GROUP_CWD_B = `/sdcard/DSHA/渠道/qq-群/${GROUP_NO_B}`
const S_GROUP_SELF = '哨兵她在群里说的-Kp3d'
const S_GROUP_OWNER = '哨兵主人在群里说的-Uv7x'
const S_GROUP_MEMBER = '哨兵群友说的-Rb5m'
const S_THOUGHT = '哨兵她的想法-Nc9t'

/** 临时库 + 造行器（raw_meta 由 RawArchive 建表，与既有测试同法） */
const mkDb = (name) => {
  const dir = `${BASE}/${name}`
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  const { db } = openDb(dir)
  new RawArchive({ db, dir: `${dir}/raw`, cwdPrefixes: [], log: { info() {}, warn() {} } })
  try { db.exec("ALTER TABLE raw_meta ADD COLUMN speaker_id TEXT DEFAULT ''") } catch {}
  try { db.exec("ALTER TABLE raw_meta ADD COLUMN person_id TEXT DEFAULT ''") } catch {}
  let seq = 0
  db.put = (cwd, role, text, at, person = '') => {
    seq += 1
    db.prepare(`INSERT INTO raw_meta(day,file,line_no,seq,role,speaker,channel,tombstone,chars,raw_text,at,extra,cwd,speaker_id,person_id)
      VALUES('2026-11-29','d/x.md',?,?,?,'','qq',0,?,?,?,'{}',?,'',?)`)
      .run(seq, seq, role, text.length, `10:00:00 [${seq}] ${role}：${text}`, at, cwd, person)
  }
  return db
}

/** 一份固定摘要夹具：她自己 2 行 + 主人 1 行（都在 home） */
const mkFixture = () => {
  const db = mkDb('main')
  db.put(HOME, 'self', S_SELF, NOW - 1000, SELF_ID)
  db.put(HOME, 'self', S_SELF_B, NOW - 2000, SELF_ID)
  db.put(HOME, 'user', S_OWNER, NOW - 3000, 'person:owner')
  return db
}

const db = mkFixture()

// ── ① 短标识纯函数：只认「self: + uuid 前 8 位」，拿不到就给空 ────────────────
assert.equal(selfShortLabel(SELF_ID), SHORT, '`self:<uuid>` → `self:` + uuid 前 8 位')
assert.equal(selfShortLabel(SELF_UUID), SHORT, '不带 self: 前缀也给同样的短标识')
assert.equal(selfShortLabel(''), '', '空 → 空（调用方退化）')
assert.equal(selfShortLabel(null), '', 'null → 空')
assert.equal(selfShortLabel(undefined), '', 'undefined → 空')
assert.equal(selfShortLabel('self:'), '', '只有前缀 → 空')
assert.equal(selfShortLabel('self:unknown'), '', 'self:unknown 视同拿不到（绝不把 unknown 当身份）')
assert.equal(selfShortLabel('   '), '', '纯空白 → 空')

// ── ② 给了 selfId：self 行第一人称 + 短标识，owner 行不动 ─────────────────────
{
  const d = buildDigest(db, { now: NOW, selfId: SELF_ID })
  assert.ok(d.includes(`我(${SHORT})：${S_SELF}`), `self 行应为「我(${SHORT})：…」，实际摘要：\n${d}`)
  assert.ok(d.includes(`我(${SHORT})：${S_SELF_B}`), '第二行 self 同样带短标识')
  assert.equal(d.split(`我(${SHORT})：`).length - 1, 2, `self 行恰好 2 行带短标识，实际：\n${d}`)
  assert.ok(!d.includes('汐：'), `改后不得再出现第三人称「汐：」，实际：\n${d}`)
  assert.ok(d.includes(`主人：${S_OWNER}`), `owner 行必须保持原样，实际：\n${d}`)
  assert.ok(!d.includes('主人(self:'), 'owner 行不得带 self 标识（标识只属于她自己）')
  // 行数没变：只换标签，不增删正文行
  assert.equal(d.split('\n').length, 2, `「表头 + 1 个房间段」两行，实际 ${d.split('\n').length} 行：\n${d}`)
  assert.equal(d.split('/').length - 1, 2, 'home 段仍是 3 条正文用「 / 」连（2 个分隔符）')
}

// ── ③ 拿不到 selfId：退化回 roleDisplay，一行都不丢 ──────────────────────────
{
  const d = buildDigest(db, { now: NOW })
  assert.ok(d.includes(`汐：${S_SELF}`), `没 selfId 时退化回「汐：…」，实际：\n${d}`)
  assert.ok(d.includes(`汐：${S_SELF_B}`), '第二行也在（不丢行）')
  assert.ok(!d.includes('我(self:'), '退化路径不得输出半句「我(self:…」')
  assert.ok(d.includes(`主人：${S_OWNER}`), 'owner 行不受影响')
}

// ── ④ self:unknown / 空串：与「拿不到」同一条退化路径 ────────────────────────
for (const bad of ['self:unknown', '', '   ']) {
  const d = buildDigest(db, { now: NOW, selfId: bad })
  assert.ok(d.includes(`汐：${S_SELF}`), `selfId=${JSON.stringify(bad)} 必须退化回「汐：」，实际：\n${d}`)
  assert.ok(!d.includes('我('), `selfId=${JSON.stringify(bad)} 不得出现「我(」半句`)
}

// ── ⑤ 反向控制：把 self 行改回 `${roleDisplay(role)}：` 时，② 必红 ───────────
//     （不在测试里改源码，只断言"旧渲染"与"新渲染"确实不同 —— 反向控制由交付里的真实 patch 演示）
{
  const withId = buildDigest(db, { now: NOW, selfId: SELF_ID })
  const without = buildDigest(db, { now: NOW })
  assert.notEqual(withId, without, '带/不带 selfId 的摘要必须不同，否则说明新渲染没生效')
  assert.ok(!withId.includes(`汐：${S_SELF}`), '反向控制前提：带 selfId 时旧标签必须消失')
}

// ── ⑥ 预算代价实测：同一份夹具，改前/改后的字数与行数 ────────────────────────
{
  const before = buildDigest(db, { now: NOW })
  const after = buildDigest(db, { now: NOW, selfId: SELF_ID })
  const linesOf = (s) => (s ? s.split('\n').length : 0)
  const perLineDelta = (after.length - before.length)
  console.log(`[dsid] 改前：${before.length} 字 / ${linesOf(before)} 行`)
  console.log(`[dsid] 改后：${after.length} 字 / ${linesOf(after)} 行`)
  console.log(`[dsid] 2 条 self 行共多 ${perLineDelta} 字 ⇒ 每行 +${perLineDelta / 2} 字符（预算 ${DIGEST_BUDGET}）`)
  assert.equal(linesOf(after), linesOf(before), '行数不变（只换标签）')
  assert.ok(after.length > before.length, '改后必须变长（多出来的就是标识）')
  // 每行代价可预测：`我(self:xxxxxxxx)` 比 `汐` 多 15 个字符（固定公式，不随数据漂）
  assert.equal(perLineDelta, 30, `2 行 self × 15 字符 = 30，实际 ${perLineDelta}`)
}

// ── ⑦ 插件路径（index.js）：selfId 从人格层现取，不需要硬编码 ────────────────
{
  const DIR2 = `${BASE}/plugin`
  process.env.DY_MEMORY_DIR = DIR2
  rmSync(DIR2, { recursive: true, force: true })
  mkdirSync(DIR2, { recursive: true })
  const { db: pdb } = openDb(DIR2)
  new RawArchive({ db: pdb, dir: join(DIR2, 'raw'), log: { info() {}, warn() {} } })
  try { pdb.exec("ALTER TABLE raw_meta ADD COLUMN speaker_id TEXT DEFAULT ''") } catch {}
  try { pdb.exec("ALTER TABLE raw_meta ADD COLUMN person_id TEXT DEFAULT ''") } catch {}
  const at = Date.now()
  let i = 0
  const ins = (role, text, person) => {
    i += 1
    pdb.prepare(`INSERT INTO raw_meta(day,file,line_no,seq,role,speaker,channel,tombstone,chars,raw_text,at,extra,cwd,speaker_id,person_id)
      VALUES('2026-11-29','d/y.md',?,?,?,'','qq',0,?,?,?,'{}',?,'',?)`)
      .run(i, i, role, text.length, `10:00:00 [${i}] ${role}：${text}`, at - i * 1000, HOME, person)
  }
  ins('self', S_SELF, `self:${SELF_UUID}`)
  ins('user', S_OWNER, 'person:owner')

  const handlers = {}
  const mountOnce = (persona) => {
    const reg = []
    const agent = {
      session: { header: { cwd: HOME, id: `sid-${Math.random()}` } },
      ctx: { systemPrompt: { context: (c) => { reg.push(c); return () => {} } } },
    }
    baseCtx.persona = persona
    handlers['agent/created']({ agent })
    return reg.find((c) => c.name === 'dy-digest')?.text() ?? ''
  }
  const baseCtx = {
    persona: undefined,
    get(name) {
      if (name === 'tools') return { register() {} }
      if (name === 'systemPrompt') return { context: () => () => {} }
      if (name === 'agents') return { list: () => [] }
      if (name === 'dyPersona') return baseCtx.persona
      return undefined
    },
    on(e, f) { handlers[e] = f },
    provide() { return () => {} },
    logger: { info() {}, warn() {}, debug() {} },
  }
  const mod = await import('../lib/index.js')
  mod.apply(baseCtx, { ownerQQ: '1000000001', trustedDirs: [HOME] })

  const withPersona = mountOnce({ selfId: () => SELF_ID, displayName: () => '汐' })
  assert.ok(withPersona.includes(`我(${SHORT})：${S_SELF}`), `插件路径应把人格层 selfId 用上，实际：\n${withPersona}`)

  const noPersona = mountOnce(undefined)
  assert.ok(noPersona.includes(`汐：${S_SELF}`), `人格层不可用时退化回「汐：」，实际：\n${noPersona}`)
  assert.ok(!noPersona.includes('我('), '人格层不可用时不得输出「我(」半句')

  // ── ⑦b 端到端（真实 `agent/created` 接线，**非 owner 群房**）──────────────────
  // 主人在陌生会话里最常看到的就是这块（`dy-digest` / order 940，走 mountShareDigest）：
  // 必须第一人称，且整块不得出现第三人称 `汐：`。这里不直调 buildSharedDigest，走真处理器。
  let gi = 0
  const insAt = (cwd, role, text, person) => {
    gi += 1
    pdb.prepare(`INSERT INTO raw_meta(day,file,line_no,seq,role,speaker,channel,tombstone,chars,raw_text,at,extra,cwd,speaker_id,person_id)
      VALUES('2026-11-29','d/g.md',?,?,?,'','qq',0,?,?,?,'{}',?,'',?)`)
      .run(gi, gi, role, text.length, `10:00:00 [${gi}] ${role}：${text}`, at - (10 + gi) * 1000, cwd, person)
  }
  insAt(GROUP_CWD, 'self', S_GROUP_SELF, '')   // 群里的她自己（生产形态：person_id 为空）
  /** 用真实 agent/created 处理器挂一次，返回 dy-digest 的文本 */
  const mountAt = (cwd, persona) => {
    const reg = []
    const agent = {
      session: { header: { cwd, id: `sid-${Math.random()}` } },
      ctx: { systemPrompt: { context: (c) => { reg.push(c); return () => {} } } },
    }
    baseCtx.persona = persona
    handlers['agent/created']({ agent })
    return reg.find((c) => c.name === 'dy-digest')?.text() ?? ''
  }
  const groupDigest = mountAt(GROUP_CWD, { selfId: () => SELF_ID, displayName: () => '汐' })
  console.log(`[dsid] 非 owner 群会话实际注入的 dy-digest：\n${groupDigest}`)
  assert.ok(groupDigest.includes('我('), `非 owner 群会话的 dy-digest 必须含「我(」，实际：\n${groupDigest}`)
  assert.ok(groupDigest.includes(`我(${SHORT})：${S_GROUP_SELF}`), `群里她自己的行要带短标识，实际：\n${groupDigest}`)
  assert.ok(!groupDigest.includes('汐：'), `非 owner 群会话不得出现「汐：」，实际：\n${groupDigest}`)
  // 人格层不可用（退化）：仍是第三人称，且绝不出现半句「我(」
  const groupDigestNoPersona = mountAt(GROUP_CWD, undefined)
  assert.ok(groupDigestNoPersona.includes(`汐：${S_GROUP_SELF}`), `人格层不可用时要退化回「汐：…」，实际：\n${groupDigestNoPersona}`)
  assert.ok(!groupDigestNoPersona.includes('我('), `人格层不可用时不得出现「我(」半句，实际：\n${groupDigestNoPersona}`)
}

// ── ⑧ 群段（`buildDigest` 的【群】块）：self 行第一人称；owner / 群友一个字不动 ──────
{
  const db = mkDb('group')
  db.put(GROUP_CWD, 'self', S_GROUP_SELF, NOW - 1000, '')                         // 群里她自己（person_id 空＝生产形态）
  db.put(GROUP_CWD, 'user', S_GROUP_OWNER, NOW - 2000, 'person:owner')             // 同群的主人
  db.put(GROUP_CWD_B, 'user', S_GROUP_MEMBER, NOW - 3000, `person:contact:qq:group:${GROUP_NO_B}`) // 群友
  const d = buildDigest(db, { now: NOW, selfId: SELF_ID })
  assert.ok(d.includes(`我(${SHORT})：${S_GROUP_SELF}`), `群段 self 行应为「我(${SHORT})：…」，实际：\n${d}`)
  assert.equal(d.split(`我(${SHORT})：`).length - 1, 1, `群段只有 1 行 self 带标识，实际：\n${d}`)
  assert.ok(d.includes(`主人：${S_GROUP_OWNER}`), `同群 owner 行必须保持「主人：」，实际：\n${d}`)
  assert.ok(d.includes(`群友：${S_GROUP_MEMBER}`), `群友行必须保持「群友」，实际：\n${d}`)
  assert.ok(!d.includes('汐：'), `群段不得再出现第三人称「汐：」，实际：\n${d}`)
  // 退化：不传 selfId → 群段 self 行回到 `汐：`，行数不变、不出现半句「我(」
  const d0 = buildDigest(db, { now: NOW })
  assert.ok(d0.includes(`汐：${S_GROUP_SELF}`), `没 selfId 时群段退化回「汐：」，实际：\n${d0}`)
  assert.ok(!d0.includes('我('), `退化路径不得出现「我(」，实际：\n${d0}`)
  assert.ok(d0.includes(`主人：${S_GROUP_OWNER}`) && d0.includes(`群友：${S_GROUP_MEMBER}`), `退化不影响 owner / 群友，实际：\n${d0}`)
  assert.equal(d0.split('\n').length, d.split('\n').length, '群段退化前后行数不变（只换标签）')
  console.log(`[dsid] 群段：改前 ${d0.length} 字 / 改后 ${d.length} 字（delta ${d.length - d0.length}，${d.split('\n').length} 行）`)
}

// ── ⑨ 共享摘要（`buildSharedDigest`，非 owner 会话的 `dy-digest` 正文）────────────
{
  const db = mkDb('shared')
  db.put(HOME, 'self', S_SELF, NOW - 1000, '')
  db.put(HOME, 'self-thought', S_THOUGHT, NOW - 2000, '')
  db.put(HOME, 'user', S_OWNER, NOW - 3000, 'person:owner')

  const full = buildSharedDigest(db, { now: NOW, selfId: SELF_ID, maxChars: DIGEST_SHARE_BUDGET })
  assert.ok(full.text.includes(`我(${SHORT})：${S_SELF}`), `mode=full：self 行应为「我(${SHORT})：…」，实际：\n${full.text}`)
  assert.ok(full.text.includes(`我·想(${SHORT})：${S_THOUGHT}`), `mode=full：想法行保留「想」的语义，实际：\n${full.text}`)
  assert.ok(full.text.includes(`主人：${S_OWNER}`), `mode=full：owner 行仍是「主人：」，实际：\n${full.text}`)
  assert.ok(!full.text.includes('汐：') && !full.text.includes('汐·想：'), `mode=full：不得出现第三人称「汐：/汐·想：」，实际：\n${full.text}`)
  assert.equal(full.selfLines, 2, `selfLines 应为 2，实际 ${full.selfLines}：\n${full.text}`)
  assert.equal(full.ownerLines, 1, `ownerLines 应为 1，实际 ${full.ownerLines}：\n${full.text}`)
  assert.equal(full.chars, full.text.length, 'chars 与 text 长度一致（预算按最终字符串算）')

  const selfOnly = buildSharedDigest(db, { now: NOW, selfId: SELF_ID, mode: 'self' })
  assert.ok(selfOnly.text.includes(`我(${SHORT})：${S_SELF}`), `mode=self：self 行同样第一人称，实际：\n${selfOnly.text}`)
  assert.ok(selfOnly.text.includes(`我·想(${SHORT})：${S_THOUGHT}`), `mode=self：想法行同样「我·想(...)」，实际：\n${selfOnly.text}`)
  assert.equal(selfOnly.ownerLines, 0, `mode=self 不得含主人行，实际：\n${selfOnly.text}`)
  assert.ok(!selfOnly.text.includes('主人：'), `mode=self 不得出现「主人：」正文行，实际：\n${selfOnly.text}`)

  // 退化：不传 selfId → `汐：` / `汐·想：`，绝不出现半句「我(」
  const deg = buildSharedDigest(db, { now: NOW, maxChars: DIGEST_SHARE_BUDGET })
  assert.ok(deg.text.includes(`汐：${S_SELF}`), `没 selfId 时 self 行退化回「汐：」，实际：\n${deg.text}`)
  assert.ok(deg.text.includes(`汐·想：${S_THOUGHT}`), `没 selfId 时想法行退化回「汐·想：」，实际：\n${deg.text}`)
  assert.ok(!deg.text.includes('我('), `退化路径不得出现「我(」，实际：\n${deg.text}`)
  assert.equal(deg.selfLines, full.selfLines, '退化不丢行（selfLines 不变）')
  console.log(`[dsid] 共享摘要（≤${DIGEST_SHARE_BUDGET}）：改前 ${deg.chars} 字 / ${deg.selfLines + deg.ownerLines} 行，改后 ${full.chars} 字 / ${full.selfLines + full.ownerLines} 行`)
}

// ── ⑩ 自我近况（`buildSelfRecap`，order 941 兜底块）────────────────────────────
{
  const db = mkDb('recap')
  db.put(HOME, 'self', S_SELF, NOW - 1000, '')
  db.put(HOME, 'self-thought', S_THOUGHT, NOW - 2000, '')
  const r = buildSelfRecap(db, { now: NOW, selfId: SELF_ID, maxChars: SELF_RECAP_BUDGET })
  assert.ok(r.text.includes(`我(${SHORT})：${S_SELF}`), `自我近况 self 行应为「我(${SHORT})：…」，实际：\n${r.text}`)
  assert.ok(r.text.includes(`我·想(${SHORT})：${S_THOUGHT}`), `自我近况想法行应为「我·想(${SHORT})：…」，实际：\n${r.text}`)
  assert.ok(!r.text.includes('汐：') && !r.text.includes('汐·想：'), `自我近况不得出现第三人称「汐：/汐·想：」，实际：\n${r.text}`)
  assert.equal(r.lines, 2, `自我近况应含 2 行，实际 ${r.lines}：\n${r.text}`)
  const r0 = buildSelfRecap(db, { now: NOW, maxChars: SELF_RECAP_BUDGET })
  assert.ok(r0.text.includes(`汐：${S_SELF}`), `没 selfId 时退化回「汐：」，实际：\n${r0.text}`)
  assert.ok(r0.text.includes(`汐·想：${S_THOUGHT}`), `没 selfId 时想法行退化回「汐·想：」，实际：\n${r0.text}`)
  assert.ok(!r0.text.includes('我('), `退化路径不得出现「我(」，实际：\n${r0.text}`)
  assert.equal(r0.lines, r.lines, '退化不丢行')
  console.log(`[dsid] 自我近况（≤${SELF_RECAP_BUDGET}）：改前 ${r0.chars} 字 / ${r0.lines} 行，改后 ${r.chars} 字 / ${r.lines} 行`)
}

// ── ⑪ 三处退化同一条路径：`self:unknown` / 空串 / 纯空白 三处都退化，都不出「我(」────
{
  const db = mkDb('degrade3')
  db.put(HOME, 'self', S_SELF, NOW - 1000, '')
  db.put(HOME, 'self-thought', S_THOUGHT, NOW - 2000, '')
  db.put(GROUP_CWD, 'self', S_GROUP_SELF, NOW - 3000, '')
  for (const bad of ['self:unknown', '', '   ']) {
    const g = buildDigest(db, { now: NOW, selfId: bad })
    const s = buildSharedDigest(db, { now: NOW, selfId: bad })
    const c = buildSelfRecap(db, { now: NOW, selfId: bad })
    const label = JSON.stringify(bad)
    assert.ok(g.includes(`汐：${S_GROUP_SELF}`), `群段 selfId=${label} 必须退化回「汐：」，实际：\n${g}`)
    assert.ok(s.text.includes(`汐：${S_SELF}`) && s.text.includes(`汐·想：${S_THOUGHT}`), `共享摘要 selfId=${label} 必须退化，实际：\n${s.text}`)
    assert.ok(c.text.includes(`汐：${S_SELF}`) && c.text.includes(`汐·想：${S_THOUGHT}`), `自我近况 selfId=${label} 必须退化，实际：\n${c.text}`)
    for (const [name, t] of [['群段', g], ['共享摘要', s.text], ['自我近况', c.text]]) {
      assert.ok(!t.includes('我('), `${name} selfId=${label} 不得出现「我(」半句，实际：\n${t}`)
    }
  }
}

// ── ⑫ 反向控制前提：三处「带 selfId」与「不带」必须真的不同（旧标签消失）───────────
//     （真实红灯由交付里的临时反向 patch 演示：把任一处改回 roleDisplay → 对应断言必红）
{
  const db = mkDb('revctl')
  db.put(HOME, 'self', S_SELF, NOW - 1000, '')
  db.put(GROUP_CWD, 'self', S_GROUP_SELF, NOW - 2000, '')
  const pairs = [
    ['群段', buildDigest(db, { now: NOW }), buildDigest(db, { now: NOW, selfId: SELF_ID }), `汐：${S_GROUP_SELF}`],
    ['共享摘要', buildSharedDigest(db, { now: NOW }).text, buildSharedDigest(db, { now: NOW, selfId: SELF_ID }).text, `汐：${S_SELF}`],
    ['自我近况', buildSelfRecap(db, { now: NOW }).text, buildSelfRecap(db, { now: NOW, selfId: SELF_ID }).text, `汐：${S_SELF}`],
  ]
  for (const [name, before, after, oldLabel] of pairs) {
    assert.ok(before.includes(oldLabel), `反向控制前提（${name}）：退化文本里必须有旧标签「${oldLabel}」`)
    assert.notEqual(before, after, `反向控制前提（${name}）：带/不带 selfId 必须不同，否则新渲染没生效`)
    assert.ok(!after.includes(oldLabel), `反向控制前提（${name}）：带 selfId 时旧标签必须消失`)
    assert.ok(after.includes('我('), `反向控制前提（${name}）：带 selfId 时必须有「我(」`)
  }
}

console.log(JSON.stringify({ ok: true, test: 'digest-self-id' }))
