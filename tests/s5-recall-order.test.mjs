/**
 * S5-0a 召回排序修复回归测试（2026-11-26）
 *
 * 背景：冻结评测 12 条查询 R@5 0.455 →（只加 bm25 排序）0.545 →（再加实体停用词）0.818。
 * 本文件锁两件事：
 *   A. `lib/recall/recall.js` 的 4 条 FTS SQL（bigram/trigram × 过滤/不过滤）在 `LIMIT ?` 之前
 *      按 `bm25()` 排序：命中 >50 时返回**最相关**的 50 条，而不是 rowid 最早的 50 条。
 *   B. `lib/store/graph.js` 的 `graphCandidates` 对查询实体做停用（`主人`/`汐`）：
 *      查询里带高频实体不再白送 direct=1.0；抽取/连线侧（`linkMemory`）保持原样。
 *
 * 全程隔离目录 /tmp/dy-s5-recall-order-<pid>，不碰生产库。
 */
import assert from 'node:assert'
import { rmSync } from 'node:fs'
import { openDb } from '../lib/store/db.js'
import { insertMemory } from '../lib/store/memories.js'
import { linkMemory, graphCandidates, extractEntities } from '../lib/store/graph.js'
import { recall } from '../lib/recall/recall.js'

const DIR = '/tmp/dy-s5-recall-order-' + process.pid
rmSync(DIR, { recursive: true, force: true })
const { db } = openDb(DIR)
const out = { ok: true, test: 's5-recall-order' }

const FILLER = '这是用来把文档长度撑开的普通记忆内容，和查询词没有关系。'
const NO_GATE = { keyword: 0, semantic: 0 }

/** 造 n 条「只含一次词」的长文档 + 最后一条（rowid 最大）词密度最高的短文档 */
async function seedDense(n, term, extra = {}) {
  const fillerIds = []
  for (let i = 0; i < n; i++) {
    fillerIds.push(await insertMemory(db, {
      kind: 'episode',
      text: `第${i + 1}条 ${term} ${FILLER}${FILLER}`,
      ...extra,
    }))
  }
  const denseText = Array.from({ length: 8 }, () => term).join(' ')
  const denseId = await insertMemory(db, { kind: 'episode', text: denseText, ...extra })
  assert.equal(denseId, fillerIds[fillerIds.length - 1] + 1, 'dense 行应是最大 rowid')
  return { fillerIds, denseId, denseText }
}

const rawIds = (sql, ...params) => db.prepare(sql).all(...params).map((r) => Number(r.id ?? r.rowid))

// ── A1. 不过滤分支：60 条都命中「海风」（2 字 → 只走 bigram 臂）───────────────
{
  const { fillerIds, denseId } = await seedDense(59, '海风')
  assert.equal(fillerIds.length, 59)
  assert.equal(denseId, 60, '第 60 条（rowid 最大）应被最先写入的 LIMIT 50 丢掉')

  const expr = '"海风"'
  // 反证：修复前的 SQL（无 ORDER BY）只拿 rowid 最早的 50 条 —— dense 根本进不来
  const legacy = rawIds('SELECT rowid AS id FROM fts_bigram WHERE fts_bigram MATCH ? LIMIT ?', expr, 50)
  assert.equal(legacy.length, 50)
  assert.equal(legacy.includes(denseId), false, '无 ORDER BY 的 LIMIT 50 不含第 60 条（这就是修复前的 bug）')
  // 修复后的 SQL：bm25 最优排在第一位
  const ranked = rawIds('SELECT rowid AS id FROM fts_bigram WHERE fts_bigram MATCH ? ORDER BY bm25(fts_bigram) LIMIT ?', expr, 50)
  assert.equal(ranked[0], denseId, 'bm25 排序应把高密度短文档排第一')

  // 走真实召回：第一必须是 bm25 最优，而不是最早写入的那批
  const hits = await recall(db, '海风', { limit: 5, gate: NO_GATE })
  assert.equal(hits.length, 5)
  assert.equal(Number(hits[0].id), denseId, '召回 top1 应是 bm25 最优行（而不是 rowid 最早的 50 条里的某条）')
  assert.equal(hits[0].scores.keyword, 1, 'top1 的关键词分应为 1（排序第一位）')
  out.bigram_unfiltered = { legacyWindowHasDense: false, rankedTop1: ranked[0], recallTop1: Number(hits[0].id) }
}

// ── A2. 不过滤分支：60 条都命中「潮汐表」（3 字 → bigram + trigram 两臂）──────
{
  const { denseId } = await seedDense(59, '潮汐表')
  const bg = rawIds('SELECT rowid AS id FROM fts_bigram WHERE fts_bigram MATCH ? ORDER BY bm25(fts_bigram) LIMIT ?', '"潮汐" OR "汐表"', 50)
  const tg = rawIds('SELECT rowid AS id FROM fts_trigram WHERE fts_trigram MATCH ? ORDER BY bm25(fts_trigram) LIMIT ?', '"潮汐表"', 50)
  assert.equal(bg[0], denseId, 'bigram 臂 bm25 top1 应是 dense 行')
  assert.equal(tg[0], denseId, 'trigram 臂 bm25 top1 应是 dense 行')
  const hits = await recall(db, '潮汐表', { limit: 5, gate: NO_GATE })
  assert.equal(Number(hits[0].id), denseId, '两臂合并后 top1 仍应是 dense 行')
  out.trigram_unfiltered = { bigramTop1: bg[0], trigramTop1: tg[0], recallTop1: Number(hits[0].id) }
}

// ── A3. 过滤分支：60 条 group scope 记忆，recall 带 scope（走 rowid IN (subquery)）──
{
  const scope = { level: 'group', scopeTypes: ['group'], groupId: 'qq:999' }
  const { denseId } = await seedDense(59, '潮汐表', { scopeType: 'group', scopeId: 'qq:999' })
  const filterSql = "scope_type='group' AND scope_id=?"
  const bg = rawIds(`SELECT rowid AS id FROM fts_bigram WHERE fts_bigram MATCH ? AND rowid IN (SELECT id FROM memories WHERE status='active' AND ${filterSql}) ORDER BY bm25(fts_bigram) LIMIT ?`, '"潮汐" OR "汐表"', 'qq:999', 50)
  const tg = rawIds(`SELECT rowid AS id FROM fts_trigram WHERE fts_trigram MATCH ? AND rowid IN (SELECT id FROM memories WHERE status='active' AND ${filterSql}) ORDER BY bm25(fts_trigram) LIMIT ?`, '"潮汐表"', 'qq:999', 50)
  assert.equal(bg[0], denseId, '过滤分支 bigram bm25 top1 应是 dense 行')
  assert.equal(tg[0], denseId, '过滤分支 trigram bm25 top1 应是 dense 行')
  const hits = await recall(db, '潮汐表', { limit: 5, gate: NO_GATE, scope })
  assert.equal(Number(hits[0].id), denseId, '带 scope 的召回 top1 应是 dense 行')
  out.bigram_trigram_filtered = { bigramTop1: bg[0], trigramTop1: tg[0], recallTop1: Number(hits[0].id) }
}

// ── B. 图臂实体停用词 ───────────────────────────────────────────────────────
{
  const idMaster = await insertMemory(db, { text: '主人今天说有点累', kind: 'episode' })
  const idSelf = await insertMemory(db, { text: '汐喜欢下午的阳光', kind: 'episode' })
  const idDouyin = await insertMemory(db, { text: '抖音主页改版了', kind: 'fact' })
  const idKai = await insertMemory(db, { text: '主人喜欢看海，也爱吃海鲜', kind: 'preference' })
  const idHai = await insertMemory(db, { text: '主人今天去了海边', kind: 'episode' })
  for (const [id, t] of [
    [idMaster, '主人今天说有点累'],
    [idSelf, '汐喜欢下午的阳光'],
    [idDouyin, '抖音主页改版了'],
    [idKai, '主人喜欢看海，也爱吃海鲜'],
    [idHai, '主人今天去了海边'],
  ]) linkMemory(db, id, t)

  // 抽取/连线侧不动：历史实体照样在 entities 表里（本任务不清理）
  assert.ok(extractEntities('主人今天说有点累').some((e) => e.name === '主人'), '抽取侧仍识别「主人」')
  assert.ok(db.prepare('SELECT count(*) c FROM entities WHERE name=?').get('主人').c > 0, '「主人」实体仍保留在库里')

  // 查询侧停用：主人 / 汐 / 组合 都不再直接命中
  for (const q of ['主人', '汐', '主人 汐']) {
    const g = graphCandidates(db, q)
    assert.equal(g.direct.length, 0, `查询「${q}」不应因停用实体直接命中`)
    assert.equal(g.hop.size, 0, `查询「${q}」不应因停用实体产生 1 跳候选`)
  }
  // 非停用实体（平台）仍然命中；混合查询只保留非停用部分
  const gDouyin = graphCandidates(db, '抖音')
  assert.ok(gDouyin.direct.includes(idDouyin), '平台实体「抖音」仍应直接命中')
  const gMix = graphCandidates(db, '主人 抖音')
  assert.deepEqual(gMix.direct, [idDouyin], '混合查询只保留「抖音」命中的记忆')
  assert.equal(gMix.direct.includes(idMaster) || gMix.direct.includes(idKai), false)
  // 1 跳链路本身没被停用词改动：看海 → direct 命中，海边那条通过共享实体带到
  const gKai = graphCandidates(db, '看海')
  assert.ok(gKai.direct.includes(idKai))
  assert.ok(gKai.hop.has(idHai) || gKai.direct.includes(idHai), '看海→海边 的 1 跳仍应生效')
  out.graph_stop = {
    masterDirect: graphCandidates(db, '主人').direct.length,
    selfDirect: graphCandidates(db, '汐').direct.length,
    douyinDirect: gDouyin.direct.length,
    mixedDirect: gMix.direct.length,
  }
}

// ── A4. 排序必须发生在「当前有效」过滤之后（否则旧版本挤掉有效行）──────────
{
  const oldId = await insertMemory(db, {
    kind: 'preference', text: '主人喜欢吃辣', importance: 0.6,
    validFrom: Date.UTC(2026, 0, 1), validTo: Date.UTC(2026, 5, 1), temporalKind: 'historical',
  })
  const newId = await insertMemory(db, {
    kind: 'preference', text: '主人不喜欢吃辣了', importance: 0.6,
    validFrom: Date.UTC(2026, 5, 1), temporalKind: 'current',
  })
  // 第三条（判不了有效性的老行）把候选数撑到 3：这是 asof 用例里 gate=0.35 咬人的实际形状
  const unknownId = await insertMemory(db, { kind: 'preference', text: '主人吃辣会胃疼' })
  // 反证：旧版本正文更短（bm25 更靠前）——若先排序、只在 JS 侧过滤，有效行会被门槛吃掉
  const rankedRaw = rawIds('SELECT rowid AS id FROM fts_bigram WHERE fts_bigram MATCH ? ORDER BY bm25(fts_bigram) LIMIT ?', '"吃辣"', 50)
  assert.equal(rankedRaw[0], oldId, '旧版本更短，bm25 会排在有效版本前面（“先排序后过滤”的坑）')
  assert.equal(rankedRaw[rankedRaw.length - 1], newId, '有效版本正文最长，bm25 排在最后 → 排序位被过期行挤占')
  const hits = await recall(db, '吃辣', { limit: 5 })
  assert.ok(hits.some((h) => Number(h.id) === newId), '当前有效版本必须仍能召回')
  assert.equal(hits.some((h) => Number(h.id) === oldId), false, '已过期版本不进当前视图')
  assert.ok(hits.some((h) => Number(h.id) === unknownId), '判不了有效性的老行仍在（gate 0.35 以上）')
  out.current_valid_prefilter = { bm25Top1: rankedRaw[0], expiredId: oldId, currentId: newId, currentRecalled: true }
}

// ── A5-current-valid-denominator（RT-21 P2-1）────────────────────────────────
// currentValidFilter 先把过期行排掉 ⇒ keywordScoresViaSearch 的归一化分母 n 变成「过滤后 bag」。
// 本组只锁行为口径（不改代码语义）：
//   A5a 12 有效 + 12 过期（rowid 交错、bm25 上有效行全在前）：分母=12，第 8 条有效行 kw=0.417 仍返回，
//       第 9 条 kw=0.333 被 gate 0.35 挡掉 —— 正是 RT-21 的反例形状（BASE 分母=24 时第 9 条 kw=0.667 会返回）；
//       候选本身没丢：gate=0 时 12 条有效行全在，过期行一条不进。
//   A5b 60 有效 + 60 过期且过期行 bm25 全在前：LIMIT 50 必须由有效行填满（过期行不占名额）。
{
  // ---- A5a：候选少 + 过期行排在有效行之后 → 分母收缩、gate 等效阈值上移 ----
  const validRowIds = []
  const expiredRowIds = []
  for (let i = 0; i < 12; i++) {
    validRowIds.push(await insertMemory(db, { kind: 'episode', text: '分母' + '无关'.repeat(i) }))
    expiredRowIds.push(await insertMemory(db, {
      kind: 'episode', text: '分母' + '无关'.repeat(30),
      validFrom: Date.UTC(2026, 0, 1), validTo: Date.UTC(2026, 5, 1), temporalKind: 'historical',
    }))
  }
  const allRaw = rawIds('SELECT rowid AS id FROM fts_bigram WHERE fts_bigram MATCH ? ORDER BY bm25(fts_bigram) LIMIT ?', '"分母"', 50)
  assert.equal(allRaw.length, 24, 'A5a 共 24 条命中（12 有效 + 12 过期）')
  assert.deepEqual(allRaw.slice(0, 12), validRowIds, 'A5a 前 12 名是有效行（正文更短，bm25 更靠前）')
  assert.deepEqual(new Set(allRaw.slice(12)), new Set(expiredRowIds), 'A5a 过期行全部排在有效行之后')
  assert.equal(allRaw.indexOf(validRowIds[8]), 8, '第 9 条有效行在未过滤 list 里 i=8（BASE 分母 24 ⇒ kw=0.667）')
  const baseScore9 = 1 - 8 / Math.max(allRaw.length, 2)
  assert.ok(baseScore9 > 0.35, `BASE 口径下第 9 条有效行 kw=${baseScore9.toFixed(3)} > gate 0.35（旧版会返回）`)

  const hitsDefault = await recall(db, '分母', { limit: 12 })
  assert.equal(hitsDefault.length, 8, '分母=过滤后 12：只有前 8 条有效行 ≥ gate 0.35')
  assert.equal(hitsDefault.some((h) => Number(h.id) === validRowIds[7]), true, '第 8 条有效行（kw=0.417）仍返回')
  assert.equal(hitsDefault.some((h) => Number(h.id) === validRowIds[8]), false, '第 9 条有效行（kw=0.333）被 gate 0.35 挡掉（P2-1 口径）')
  assert.equal(hitsDefault.some((h) => expiredRowIds.includes(Number(h.id))), false, '过期行不进当前视图')
  const hitsAll = await recall(db, '分母', { limit: 12, gate: NO_GATE })
  assert.equal(hitsAll.length, 12, 'gate=0 时 12 条有效行全在（候选没丢，只是 gate 的等效阈值变了）')
  assert.equal(hitsAll.some((h) => expiredRowIds.includes(Number(h.id))), false, '过期行一条也不进')

  // ---- A5b：过期行不占 LIMIT 50 名额 ----
  const seatValidIds = []
  const seatExpiredIds = []
  for (let i = 0; i < 60; i++) seatValidIds.push(await insertMemory(db, { kind: 'episode', text: '名额' + '无关'.repeat(40) }))
  for (let i = 0; i < 60; i++) {
    seatExpiredIds.push(await insertMemory(db, {
      kind: 'episode', text: '名额 名额 名额 名额',
      validFrom: Date.UTC(2026, 0, 1), validTo: Date.UTC(2026, 5, 1), temporalKind: 'historical',
    }))
  }
  const seatRaw = rawIds('SELECT rowid AS id FROM fts_bigram WHERE fts_bigram MATCH ? ORDER BY bm25(fts_bigram) LIMIT ?', '"名额"', 50)
  assert.equal(seatRaw.every((id) => seatExpiredIds.includes(id)), true, '不过滤时 LIMIT 50 名额全被过期行占掉（旧坑）')
  const seatHits = await recall(db, '名额', { limit: 50, gate: NO_GATE })
  assert.equal(seatHits.length, 50, '过滤后 LIMIT 50 由有效行填满')
  assert.equal(seatHits.every((h) => seatValidIds.includes(Number(h.id))), true, '过期行不占 LIMIT 名额：50 条全是有效行')

  out['A5-current-valid-denominator'] = {
    a5a: {
      valid: validRowIds.length,
      expired: expiredRowIds.length,
      baseScore9: Number(baseScore9.toFixed(3)),
      defaultGateReturned: hitsDefault.length,
      target8thReturned: true,
      target9thReturned: false,
      gateZeroReturned: hitsAll.length,
    },
    a5b: { valid: seatValidIds.length, expired: seatExpiredIds.length, legacyWindowAllExpired: true, filteredReturned: seatHits.length },
  }
}

console.log(JSON.stringify(out))
