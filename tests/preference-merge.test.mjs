import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { openDb } from '../lib/store/db.js'
import { insertMemory, getMemory } from '../lib/store/memories.js'
import { mergePersistentPreference } from '../lib/pref/merge.js'

const dir = '/tmp/dy-pref-merge-' + process.pid
rmSync(dir, { recursive: true, force: true })
const { db } = openDb(dir)
// F1（S5c-v3，L-45）：参与「新旧比较」的两条必须给**显式递增 createdAt**——
// merge.js 用严格小于比较 created_at_epoch，连续 add() 落同一毫秒时 olderEvidence=false ⇒ 返回 unchanged，
// 这也是本文件曾经 flaky 的根因（RT-35 实测 15/40 红）。
const add = (text, createdAt) => insertMemory(db, {
  kind: 'preference', text, clarity: 'clear', importance: 0.6, confidence: 0.7,
  ...(createdAt === undefined ? {} : { createdAt }),
  meta: { persist: true, persistence: 'long_term', category: 'user_preference', evidenceCount: 1 },
})
const base = Date.now() - 60_000
const oldId = await add('喜欢茶', base)
const sameId = await add('喜欢茶', base + 1)
const same = await mergePersistentPreference(db, { id: sameId, text: '喜欢茶', now: 1000 })
assert.equal(same.action, 'merged')
assert.equal(getMemory(db, oldId).revision, 2)
assert.equal(getMemory(db, sameId).status, 'merged')
assert.equal(JSON.parse(getMemory(db, oldId).meta).evidenceCount, 2)

const priorId = await add('不喜欢咖啡', base + 2)
const nextId = await add('喜欢咖啡', base + 3)
const changed = await mergePersistentPreference(db, { id: nextId, text: '喜欢咖啡', now: 2000 })
assert.equal(changed.action, 'superseded')
assert.equal(getMemory(db, priorId).valid_to, 2000)
assert.equal(getMemory(db, priorId).superseded_by, nextId)
assert.equal(getMemory(db, priorId).revision, 2)
assert.equal(getMemory(db, nextId).status, 'active')

// F1（S5c-v3）：把「同一毫秒」的语义固定下来——两条相反偏好 created_at_epoch 完全相同 ⇒
// olderEvidence=false ⇒ 不 supersede（返回 unchanged）。这是**安全失败**（不清楚谁更新就不动），
// 不是 bug；改 merge.js 的 `<` 语义需要另议（L-45）。
const sameMsBase = base + 10
const sameMsPriorId = await add('不喜欢苹果', sameMsBase)
const sameMsNextId = await add('喜欢苹果', sameMsBase)
const sameMs = await mergePersistentPreference(db, { id: sameMsNextId, text: '喜欢苹果', now: 3000 })
assert.equal(sameMs.action, 'unchanged', '同毫秒不得 supersede：' + JSON.stringify(sameMs))
assert.equal(getMemory(db, sameMsPriorId).status, 'active')
assert.equal(getMemory(db, sameMsPriorId).valid_to, null, 'valid_to 不许被写')
assert.equal(getMemory(db, sameMsNextId).status, 'active')
// 不许误伤前面那条相反偏好：「不喜欢咖啡」的失效时间与指向必须保持原样
//（注意：本模块 supersede 只写 valid_to/superseded_by/revision，**不改 status** —— 召回层按 valid_to 过滤）
assert.equal(getMemory(db, priorId).valid_to, 2000)
assert.equal(getMemory(db, priorId).superseded_by, nextId)

console.log(JSON.stringify({ ok: true, test: 'preference-merge', sameMs: sameMs.action }))
