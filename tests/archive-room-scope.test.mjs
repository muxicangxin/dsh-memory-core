/**
 * D19=C（契约 §12.1 / §12.2-3 / §12.3 / §12.4-1，2026-11-28 RT-07 返工）：
 * 检索层**跨房共享 + 每条结果带来源前缀**；注入层才按人过滤。
 *
 * 本测试钉六件事（全部走**工具层**，不只测函数）：
 *   ① 群房会话 → 能跨房检索（本群 + 别的群 + qq 根房 + 他人私聊都在，**home 不在**：频道边界），
 *      且每行都带来源前缀 `[群·…]` / `[qq根房]` / `[私聊·…]`；
 *   ② 群友**绝不标「主人」**（RT-07 P0-2）：群行渲染成 `[群友…]`，`[主人]` 不得出现在群房结果里；
 *   ③ qq 根房会话 → 普通房间（external）不再被拦，按共享档位读到内容；
 *   ④ owner 会话 → 与改前逐字节一致（room='' / channel='' 的全量语义）；
 *   ⑤ 未知 / 工具会话（无房间 cwd，或 cwd 不在任何房间）→ 仍整条拦，读不到任何原话；
 *   ⑥ 三个检索工具口径一致（`dy_archive_read` / `dy_memory_quote_search` / `dy_archive_research`），
 *      且 allow 审计只在 `count>0` 时写、`decision` 键在 `result` 之后。
 */
import assert from 'node:assert'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const DIR = '/tmp/dy-room-scope-' + process.pid
process.env.DY_MEMORY_DIR = DIR
rmSync(DIR, { recursive: true, force: true })

const { openDb } = await import('../lib/store/db.js')
const { RawArchive } = await import('../lib/ingest/archive.js')
const { readArchive } = await import('../lib/archive/tools.js')
const { dayOf } = await import('../lib/adapter/timefmt.js')

const { db } = openDb(DIR)
new RawArchive({
  db,
  dir: join(DIR, 'raw'),
  cwdPrefixes: ['/sdcard/DSHA/渠道', '/root/qq-agent/QQ会话', '/sdcard/DSHA/生活/数据/home'],
  log: { info() {}, warn() {} },
})

const OWNER_QQ = '1000000001'
const ownerDir = `/root/qq-agent/QQ会话/私聊_${OWNER_QQ}`
const GROUP_A = '/sdcard/DSHA/渠道/qq-群/10000000101'
const GROUP_B = '/sdcard/DSHA/渠道/qq-群/900000003'
const QQ_ROOT = '/sdcard/DSHA/渠道/qq'
const HOME = '/sdcard/DSHA/生活/数据/home'
const PRIVATE = '/sdcard/DSHA/渠道/qq-私聊/9100000001'
const day = dayOf(Date.now())

// 列可能随迁移增减：按实际存在的列插
const COLS = new Set(db.prepare('PRAGMA table_info(raw_meta)').all().map((c) => String(c.name)))
let line = 0
const put = (cwd, text, { person = '', channel = 'qq', thread = '' } = {}) => {
  line += 1
  const rec = { day, file: 'd/room.md', line_no: line, seq: line, role: 'user', speaker: 'user', channel, tombstone: 0, chars: text.length, raw_text: text, at: Date.now(), extra: '{}', cwd }
  if (COLS.has('person_id')) rec.person_id = person
  if (COLS.has('thread_id')) rec.thread_id = thread
  if (COLS.has('speaker_id')) rec.speaker_id = ''
  const names = Object.keys(rec)
  const id = Number(db.prepare(`INSERT INTO raw_meta(${names.join(',')}) VALUES(${names.map(() => '?').join(',')})`).run(...names.map((n) => rec[n])).lastInsertRowid)
  db.prepare('INSERT INTO raw_fts(rowid,text) VALUES(?,?)').run(id, text)
  return id
}

// 生产真实形态：群行 cwd 有时是群根（不带群号），群号只在 person_id / thread_id 里
put(QQ_ROOT + '/qq-群', '群A独有第1句 看海', { person: 'person:contact:qq:group:10000000101', thread: 'group:10000000101' })
put(QQ_ROOT + '/qq-群', '群A独有第2句 看海', { person: 'person:contact:qq:group:10000000101', thread: 'group:10000000101' })
put(GROUP_B, '群B独有第1句 看海', { person: 'person:contact:qq:group:900000003', thread: 'group:900000003' })
put(GROUP_B, '群B独有第2句 看海', { person: 'person:contact:qq:group:900000003', thread: 'group:900000003' })
put(QQ_ROOT, '根房独有第1句 看海', { person: '' })
put(QQ_ROOT, '根房独有第2句 看海', { person: '' })
put(PRIVATE, '私聊独有第1句 看海', { person: 'person:contact:qq:9100000001' })
put(PRIVATE, '私聊独有第2句 看海', { person: 'person:contact:qq:9100000001' })
put(HOME, '家里独有第1句 看海', { person: 'person:owner', channel: 'qq' })
put(HOME, '家里独有第2句 看海', { person: 'person:owner', channel: 'qq' })

// ── 工具层驱动（与 tests/scope-raw.test.mjs 同一套 ctx 形状） ──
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
// 本文件钉的是「频道内共享」档（回退档）；严格全局档的断言在 tests/share-global.test.mjs。
mod.apply(ctx, { ownerQQ: OWNER_QQ, share: { mode: 'channel' } })
const call = (name, args, { cwd, id }) => registered[name]
  .execute(args, { agent: { session: { header: { cwd, id } } } })
  .then((r) => JSON.parse(r.detail))

const out = {}

// ① 群房：跨房（本群 + 别的群 + qq 根房 + 他人私聊），且每条带来源前缀；home 不出现（频道边界）
{
  const r = await call('dy_archive_read', { limit: 60 }, { cwd: GROUP_A, id: 'sess-group-a' })
  out.groupA = { count: r.count, scopeBlocked: r.scopeBlocked ?? null }
  assert.equal(r.scopeBlocked, undefined, '群房有房间 cwd 时不应整条拦（§12.3）')
  assert.ok(r.text.includes('群A独有'), '本群原话必须读到')
  assert.ok(r.text.includes('群B独有'), '跨房检索：别的群也要读到（§12.1 全局共享）')
  assert.ok(r.text.includes('根房独有'), '跨房检索：qq 根房也要读到')
  assert.ok(r.text.includes('私聊独有'), '跨房检索：他人私聊房也要读到')
  assert.ok(!r.text.includes('家里独有'), 'home 行不进 qq 频道检索（频道边界）')
  const lines = r.text.split('\n').filter(Boolean)
  assert.ok(lines.length >= 8, `应读到 8 条跨房原话，实际 ${lines.length}`)
  for (const l of lines) {
    assert.match(l, /^\d{2}:\d{2}:\d{2} \[(群·\d+|qq根房|私聊·\d+|家)\] \[[^\]]+\] /, `每条都要带来源前缀：${l}`)
  }
  assert.ok(r.text.includes('[群·10000000101]'), '群号来自 person_id（cwd 是群根时不丢群号）')
  assert.ok(r.text.includes('[群·900000003]'))
  assert.ok(r.text.includes('[私聊·9100000001]'))
}

// ② 群友不许标「主人」（RT-07 P0-2）
{
  const r = await call('dy_archive_read', { limit: 60 }, { cwd: GROUP_A, id: 'sess-group-a' })
  // 只看**群行**（q q 根房 / 主人私聊房的行本来就该标主人，不能拿来当反例）
  const groupLines = r.text.split('\n').filter((l) => /\[(群·\d+)\]/.test(l))
  assert.ok(groupLines.length >= 4, `群行应至少 4 条，实际 ${groupLines.length}`)
  assert.ok(groupLines.every((l) => !l.includes('[主人]')), '群行里不许出现 [主人]（RT-07 P0-2）')
  assert.ok(groupLines.every((l) => /\[群友[^\]]*\]/.test(l)), '群行应渲染成群友')
  out.groupSpeakerLabels = [...new Set(groupLines.flatMap((l) => l.match(/\[群友[^\]]*\]/g) ?? []))]
}

// ③ qq 根房：**普通 qq 房**（external / `contactId='qq:root'`），不是 owner、也不是 unknown。
//    D21 之前它在本配置（trustedDirs 为空）里会掉到 unknown（整条拦 + 写入降级 public）；现在由
//    `lib/scope.js:QQ_ROOT_ROOM` 给出明确身份，所以这里断「不拦、且能按共享档位读到内容」。
//    等级/写入/遮盖/闸门的细项见 `tests/scope-qq-root-room.test.mjs` 与 `tests/outbound-qq-root-level.test.mjs`。
{
  const r = await call('dy_archive_read', { limit: 60 }, { cwd: QQ_ROOT, id: 'sess-qq-root' })
  out.qqRoot = { count: r.count, scopeBlocked: r.scopeBlocked ?? null, level: 'external（qq:root）' }
  assert.equal(r.scopeBlocked, undefined, 'qq 根房是普通房间，不许整条拦（§12.3「未知会话」不适用）')
  assert.ok(r.count > 0, 'qq 根房会话必须读得到内容（严格全局档下读全库）')
  assert.ok(r.text.includes('根房独有'), '应读到根房自己的原话')
}

// ④ owner：行为不变（改前 owner 传 room='' / channel=''，即全局读）
{
  const r = await call('dy_archive_read', { limit: 60 }, { cwd: ownerDir, id: 'sess-owner' })
  const expect = readArchive(db, { kind: 'dialog', days: 1, limit: 60, cwd: '', channel: '' })
  out.owner = { count: r.count, expectCount: expect.count, byteIdentical: r.text === expect.text }
  assert.equal(r.scopeBlocked, undefined, 'owner 不应被拦')
  assert.equal(r.text, expect.text, "owner 返回必须与 room='' / channel='' 全量逐字节一致")
  assert.ok(r.text.includes('家里独有') && r.text.includes('群A独有'), 'owner 全量')
}

// ⑤ 没有房间 cwd 的会话 / 不在任何房间的路径 → 仍整条拦
{
  const empty = await call('dy_archive_read', { limit: 40 }, { cwd: '', id: 'sess-nowhere' })
  out.emptyCwd = { count: empty.count, scopeBlocked: empty.scopeBlocked }
  assert.equal(empty.count, 0, '空 cwd 会话不许读到任何行')
  assert.equal(empty.scopeBlocked, true, '空 cwd 会话必须整条拦')

  const toolSess = await call('dy_archive_read', { limit: 40 }, { cwd: '/tmp/some-tool-session', id: 'sess-tool' })
  out.toolSess = { count: toolSess.count, scopeBlocked: toolSess.scopeBlocked }
  assert.equal(toolSess.count, 0, '未知/工具会话不读原话（§12.3）')
  assert.equal(toolSess.scopeBlocked, true)

  // 模型塞 scope 参数想自己指定范围 → E_SCOPE
  const hijack = await call('dy_archive_read', { limit: 40, scope: 'owner' }, { cwd: GROUP_A, id: 'sess-group-a' })
  assert.equal(hijack.count, 0); assert.equal(hijack.scopeBlocked, true); assert.equal(hijack.error, 'E_SCOPE')
}

// ⑥ 三个检索工具口径一致 + 每条带来源前缀
{
  const q = await call('dy_memory_quote_search', { query: '看海', limit: 5 }, { cwd: GROUP_A, id: 'sess-group-a' })
  out.quote = { count: q.count, blocked: q.scopeBlocked ?? null, sources: [...new Set((q.items ?? []).map((i) => i.source))] }
  assert.equal(q.scopeBlocked, undefined, 'quote_search 与 archive_read 同口径（RT-07 P1-3）')
  assert.ok(q.count > 0, '群房应能用 quote_search 搜到原话')
  assert.ok((q.items ?? []).every((i) => String(i.source ?? '').startsWith('[')), '每条原句都要带来源前缀')
  const groupItems = (q.items ?? []).filter((i) => /\[群·\d+\]/.test(String(i.source ?? '')))
  assert.ok(groupItems.length > 0, '群房原句里应有群来源的命中')
  assert.ok(groupItems.every((i) => !String(i.snippet ?? '').includes('[主人]')), '群来源原句不许标主人')

  const res = await call('dy_archive_research', { question: '看海' }, { cwd: GROUP_A, id: 'sess-group-a' })
  out.research = { count: res.count, blocked: res.scopeBlocked ?? null }
  assert.equal(res.scopeBlocked, undefined, 'archive_research 与 archive_read 同口径')
  assert.ok(res.count > 0, '群房应能用 archive_research 查到旧事')
  assert.ok(/\[(群·\d+|qq根房|私聊·\d+|家)\]/.test(res.text), '研究结果也要带来源前缀')
}

// allow 审计：只在 count>0 时写；键序与 deny 对齐（result 在 decision 之前）
{
  const f = join(DIR, 'logs', 'scope-audit.log')
  assert.equal(existsSync(f), true, '审计文件应存在')
  const lines = readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const allowed = lines.filter((l) => l.decision === 'allow')
  out.audit = { allow: allowed.length, tools: [...new Set(allowed.map((l) => l.tool))] }
  assert.ok(allowed.length > 0, '有内容放行就该留痕')
  assert.ok(allowed.every((l) => Number(l.count) > 0), 'allow 只在 count>0 时写（RT-07 P1-5）')
  assert.ok(allowed.every((l) => l.result === 'E_SCOPE_RAW_ALLOWED_ROOM'))
  assert.ok(!allowed.some((l) => !l.cwd || l.cwd === '/tmp/some-tool-session'), '被拦的会话不许留 allow')
  const deny = lines.find((l) => l.decision !== 'allow')
  const allowKeys = Object.keys(allowed[0])
  assert.ok(allowKeys.indexOf('result') < allowKeys.indexOf('decision'), 'decision 应排在 result 之后')
  assert.deepEqual(allowKeys.slice(0, 7), Object.keys(deny).slice(0, 7), 'allow 前 7 个键要与 deny 完全同序')
}

console.log(JSON.stringify({ ok: true, test: 'archive-room-scope', day, ...out }))
process.exit(0)
