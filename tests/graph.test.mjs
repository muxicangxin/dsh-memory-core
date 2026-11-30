import { openDb } from '../lib/store/db.js'
import { insertMemory } from '../lib/store/memories.js'
import { linkMemory, graphCandidates, extractEntities } from '../lib/store/graph.js'
import assert from 'node:assert'
import { rmSync } from 'node:fs'

const dir = '/tmp/dy-graph-' + process.pid
rmSync(dir, { recursive: true, force: true })
const { db } = openDb(dir)
const a = await insertMemory(db, { text: '主人喜欢看海，也爱吃海鲜', kind: 'preference' })
const b = await insertMemory(db, { text: '主人今天去了海边', kind: 'episode' })
const c = await insertMemory(db, { text: '抖音改资料要走 App', kind: 'fact' })
for (const [id, t] of [[a, '主人喜欢看海，也爱吃海鲜'], [b, '主人今天去了海边'], [c, '抖音改资料要走 App']]) linkMemory(db, id, t)

assert.ok(extractEntities('主人喜欢看海').some((e) => e.name === '主人'))
// S5-0a：`主人`/`汐` 是停用实体，查询侧不再直接命中图臂（抽取/连线侧不变）
const g1 = graphCandidates(db, '主人')
assert.equal(g1.direct.length, 0, '停用实体「主人」不应直接命中任何记忆')
assert.equal(g1.hop.size, 0, '停用实体不应产生 1 跳候选')
const g2 = graphCandidates(db, '看海')
assert.ok(g2.direct.includes(a))
assert.ok(g2.hop.has(b) || g2.direct.includes(b), '看海应能带到海边那条')
// 非停用实体（平台）仍直接命中；混在停用实体里的查询只保留非停用那部分
const g3 = graphCandidates(db, '抖音')
assert.ok(g3.direct.includes(c), '平台实体「抖音」仍应直接命中')
const g4 = graphCandidates(db, '主人 抖音')
assert.deepEqual(g4.direct, [c], '混合查询应只保留「抖音」命中的记忆')
console.log(JSON.stringify({ ok: true, test: 'graph', entities: db.prepare('SELECT count(*) c FROM entities').get().c, links: db.prepare('SELECT count(*) c FROM memory_entities').get().c }))
