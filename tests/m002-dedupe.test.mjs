/**
 * M-002 AC-4：不污染 —— 跨通道按 id 去重（同一条记忆在一轮注入里只出现一次）、
 * 「记得的事」不再常驻 skill、旧调用签名兼容、注入消息不被归档回写。
 *
 * 判据来源：docs/process/input/M-002-需求核对件.md AC-4 / §4（hits.js / remembered.js / notice.js）。
 * 边界：AC-4 的 hint 通道属 S3（未实现）⇒ 三通道只覆盖 hits + remembered 两路，hint 记为未覆盖。
 * 隔离：库建在 /tmp 进程私有目录，不打开生产库。
 *
 * @prd M-002
 * @prdVersion 2026-11-25
 */
import { test } from 'node:test'
import assert from 'node:assert'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const DIR = join('/tmp', 'm002-dedupe-' + process.pid)
process.env.DY_MEMORY_DIR = DIR
rmSync(DIR, { recursive: true, force: true })
mkdirSync(DIR, { recursive: true })

const { openDb } = await import('../lib/store/db.js')
const { insertMemory } = await import('../lib/store/memories.js')
const { pickRemembered } = await import('../lib/inject/remembered.js')
const { buildHits, buildHitsBlock } = await import('../lib/inject/hits.js')
const { noticeMessage, NOTICE_SOURCE_KIND } = await import('../lib/inject/notice.js')
const { RawArchive } = await import('../lib/ingest/archive.js')

const NOW = Date.now()
let dbSeq = 0
const freshDb = () => openDb(join(DIR, 'db-' + (++dbSeq))).db

/** 建一个三类记忆都有的小库；返回 id 便于按 id（不是按文本）断言。 */
const seed = async (db) => {
  const relation = await insertMemory(db, { kind: 'relation', text: '喜欢看海', importance: 0.8, createdAt: NOW - 3000 })
  const fact = await insertMemory(db, { kind: 'fact', text: '家里有只猫叫团子', importance: 0.8, createdAt: NOW - 2000 })
  const skill = await insertMemory(db, { kind: 'skill', text: '做法：装插件先查插件市场', importance: 0.8, createdAt: NOW - 1000 })
  return { relation, fact, skill }
}
const countOf = (haystack, needle) => String(haystack).split(needle).length - 1

test('跨通道按 id 去重：remembered 已注的 id 不再从 hits 重复注入，同一条只出现一次（AC-4）', async (t) => {
  // @case TC-M002-18
  const db = freshDb()
  const ids = await seed(db)
  const hits = [
    { id: ids.relation, kind: 'relation', text: '喜欢看海', scores: { keyword: 1 } },
    { id: ids.fact, kind: 'fact', text: '家里有只猫叫团子', scores: { keyword: 1 } },
    { id: ids.skill, kind: 'skill', text: '做法：装插件先查插件市场', scores: { keyword: 1 } },
  ]
  const rem = pickRemembered(db)
  assert.ok(rem.block.includes('喜欢看海'), '装置自检：remembered 应先注入这条 relation')
  assert.ok(rem.injectedIds.length > 0, '装置自检：remembered 必须回传 injectedIds（跨通道去重的前置）')

  const h = buildHits(hits, { injectedIds: rem.injectedIds })
  assert.ok(!h.block.includes('喜欢看海'), 'remembered 已注入的 id 不能在 hits 再出现')
  assert.ok(h.block.includes('家里有只猫叫团子'), '未注入过的 fact 照常进 hits')
  assert.ok(h.block.includes('做法：装插件先查插件市场'), '未注入过的 skill 照常进 hits')

  // 合并两通道：同一文本（同一条记忆）只出现一次
  const merged = [rem.block, h.block].filter(Boolean).join('\n')
  assert.equal(countOf(merged, '喜欢看海'), 1, `合并后「喜欢看海」应只出现一次，实际 ${countOf(merged, '喜欢看海')} 次`)
  assert.equal(countOf(merged, '做法：装插件先查插件市场'), 1, 'skill 也应只出现一次')

  // 返回集合 = 入参 ∪ 本块实际注入的 id（供下一通道/下一轮继续去重）
  const returned = new Set(h.injectedIds.map(String))
  for (const id of [ids.relation, ids.fact, ids.skill]) assert.ok(returned.has(String(id)), `返回集合应包含 id=${id}`)

  // 对照：不传 injectedIds 时同一 relation 会从 hits 再注一遍（说明去重靠显式 id 交接，不靠文本相似度）
  const control = buildHits(hits, {})
  assert.ok(control.block.includes('喜欢看海'), '对照：不传 injectedIds 时重复项会出现（跨通道必须显式交接 id）')
  t.diagnostic(`rem.injectedIds=${JSON.stringify(rem.injectedIds)} hits.injectedIds=${JSON.stringify(h.injectedIds)}`)
  db.close()
})

test('同一 hits 数组内重复 id（含 1 与 "1" 混用）只取一次；无 id 的项不被误删（AC-4）', async (t) => {
  // @case TC-M002-19
  const db = freshDb()
  const ids = await seed(db)
  const hits = [
    { id: ids.skill, kind: 'skill', text: '做法：装插件先查插件市场', scores: { keyword: 1 } },
    { id: String(ids.skill), kind: 'skill', text: '同一 id 的另一种文本写法', scores: { keyword: 1 } },
    { kind: 'fact', text: '没有 id 的命中甲', scores: { keyword: 1 } },
    { kind: 'fact', text: '没有 id 的命中乙', scores: { keyword: 1 } },
  ]
  const h = buildHits(hits, { maxItems: 4 })
  assert.ok(h.block.includes('做法：装插件先查插件市场'), '第一次出现的 id 应保留')
  assert.ok(!h.block.includes('同一 id 的另一种文本写法'), '同 id（字符串/数字混用）的第二条应被去重')
  assert.ok(h.block.includes('没有 id 的命中甲') && h.block.includes('没有 id 的命中乙'), '没有 id 的项不能按「同 id」误删')
  const idCount = h.injectedIds.filter((x) => String(x) === String(ids.skill)).length
  assert.equal(idCount, 1, `返回集合里同一 id 只应出现一次，实际 ${idCount}`)
  t.diagnostic(`hits=${JSON.stringify(h.block.split('\n'))}`)
  db.close()
})

test('pickRemembered 不返回 skill：block 无 skill、skipped 有原因、injectedIds 全是非 skill（AC-4）', async (t) => {
  // @case TC-M002-20
  const db = freshDb()
  const ids = await seed(db)
  await insertMemory(db, { kind: 'relation', text: '爱吃海鲜', importance: 0.7, createdAt: NOW - 4000 })
  await insertMemory(db, { kind: 'preference', text: '长期偏好A', importance: 0.9, createdAt: NOW - 500, meta: { persist: true, persistence: 'long_term' } })
  const r = pickRemembered(db)
  assert.ok(r.block.startsWith('【记得的事】'))
  assert.ok(!r.block.includes('[skill]'), '常驻「记得的事」不许出现 [skill] 行')
  assert.ok(!r.block.includes('装插件先查插件市场'), 'skill 正文不许进常驻块')
  assert.ok(r.block.includes('喜欢看海') && r.block.includes('爱吃海鲜'), 'relation 仍应常驻')
  assert.ok(r.skipped.some((s) => Number(s.id) === Number(ids.skill) && s.reason === 'skill-not-resident'), 'skill 应有「不走常驻」的跳过原因（可审计）')
  assert.ok(r.skipped.some((s) => s.reason === 'preference-managed-separately'), 'preference 仍按独立生命周期跳过')
  for (const id of r.injectedIds) {
    const row = db.prepare('SELECT kind FROM memories WHERE id=?').get(Number(id))
    assert.equal(row?.kind, 'relation', `injectedIds 只应包含实际注入的 relation，id=${id} kind=${row?.kind}`)
  }
  assert.ok(r.block.length <= 400, `常驻块应 ≤400，实际 ${r.block.length}`)
  t.diagnostic(`remembered len=${r.block.length} injectedIds=${JSON.stringify(r.injectedIds)} skipped=${JSON.stringify(r.skipped)}`)
  db.close()
})

test('buildHitsBlock 旧签名兼容：只传 hits 返回字符串，opts 透传（AC-4）', async () => {
  // @case TC-M002-21
  const hits = [
    { id: 1, kind: 'fact', text: '主人喜欢看海', scores: { keyword: 1 } },
    { id: 2, kind: 'fact', text: '家里有只猫', scores: { keyword: 0.9 } },
    { id: 3, kind: 'fact', text: '讨厌下雨', scores: { keyword: 0.1 } },
  ]
  const legacy = buildHitsBlock(hits)
  assert.equal(typeof legacy, 'string', '旧签名必须返回字符串（老调用方 destructure 前不改）')
  assert.equal(legacy, buildHits(hits).block, '旧签名结果应等于新 API 的 .block')
  assert.ok(legacy.startsWith('【记忆·本轮相关】') && legacy.endsWith('【本轮相关结束】'))
  assert.ok(!legacy.includes('讨厌下雨'), '低于 MIN_SCORE 的命中不进块（默认阈值未放宽）')
  assert.equal(buildHitsBlock([], {}), '', '空命中返回空串')
  // opts 透传：maxItems / stableText / minScore / maxChars
  assert.equal(countOf(buildHitsBlock(hits, { maxItems: 1 }), '- ['), 1, 'maxItems 应透传')
  assert.ok(!buildHitsBlock(hits, { stableText: '- 主人喜欢看海' }).includes('主人喜欢看海'), 'stableText 去重应透传')
  assert.ok(!buildHitsBlock(hits, { minScore: 0.95 }).includes('家里有只猫'), 'minScore 应透传')
  assert.ok(buildHitsBlock(hits, { maxChars: 40 }).length <= 40, 'maxChars 应透传')
})

test('注入通道不污染：noticeMessage 的 source.kind 让 linesFor() 返回 []（AC-4）', async (t) => {
  // @case TC-M002-22
  const db = freshDb()
  const archive = new RawArchive({ db, dir: join(DIR, 'raw'), cwdPrefixes: ['/sdcard/DSHA/渠道/qq'], log: { info() {}, warn() {} } })
  const notice = noticeMessage('【跨会话经历】\n- 10-01 测试注入\n【跨会话经历结束】', '测试')
  assert.equal(notice.role, 'user', 'noticeMessage 走 user 侧注入')
  assert.equal(notice.source?.kind, NOTICE_SOURCE_KIND, 'source.kind 必须是 plugin:dy-memory')
  assert.equal(NOTICE_SOURCE_KIND, 'plugin:dy-memory')

  const injected = archive.linesFor('user/message', { data: { message: notice } })
  assert.deepEqual(injected, [], '注入消息不得被归档（否则会自我强化污染）')

  // 装置自检：同一 linesFor 对真实用户消息必须返回内容，否则上面的 [] 是恒绿
  const real = archive.linesFor('user/message', {
    data: { message: { role: 'user', content: [{ type: 'text', text: '真实用户说：今天去看海' }] } },
  })
  assert.ok(real.length > 0, '装置自检：真实用户消息应被归档成行')
  assert.ok(String(real[0].text ?? '').includes('今天去看海'))
  t.diagnostic(`notice.source=${JSON.stringify(notice.source)} injectedLines=${injected.length} realLines=${real.length}`)
  db.close()
})
