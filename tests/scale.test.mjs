/**
 * 规模/分数区间（真实语料）：`recall` 的 RRF 量级要贴**生产语料的真实分布** —— 所以这条测试
 * 天生就得跑真实库。问题在它以前是 `openDb(DATA_DIR)`，而 `DATA_DIR`（`lib/config.js:5`）在没设
 * `DY_MEMORY_DIR` 时回落到生产 `/sdcard/DSHA/记忆/数据`：
 *
 *   ⇒ 任何人裸跑 `node --test tests/*.test.mjs`，这条测试就会对**生产库**跑 recall，
 *     把命中行的 `access_count +1`、`last_access_epoch` 改写。实测两次事故：
 *     2026-11-28 v2.37（12 行）、2026-11-29 11:47（14 行，id 65,199,322,408,455,1,50,154,457,4,7,8,12,18）。
 *
 * 现在的口径（fail-closed，见 `交接资料/验收口径与基线.md` §隔离纪律，2026-11-29）：
 *   **没有 `DY_MEMORY_DIR` 就直接 skip**，绝不静默打开生产库；要跑请显式指向库副本：
 *     `DY_MEMORY_DIR=/tmp/prod-copy node --test tests/scale.test.mjs`
 */
import test from 'node:test'
import assert from 'node:assert'

const ENV_DIR = String(process.env.DY_MEMORY_DIR ?? '').trim()
const SKIP = !ENV_DIR && '需要 DY_MEMORY_DIR（指向库副本）；不带就跳过，避免打生产库'

test('scale：生产语料规模下 recall 的分数区间', { skip: SKIP }, async () => {
  const { openDb } = await import('../lib/store/db.js')
  const { recall } = await import('../lib/recall/recall.js')
  const { loadVectors } = await import('../lib/store/memories.js')
  const { loadEmbed } = await import('../lib/embed/onnx.mjs')

  const { db } = openDb(ENV_DIR)
  await loadEmbed('/opt/qqai/models/bge-small-zh')
  const vectors = loadVectors(db)
  let checked = 0
  for (const q of ['抖音', '五分钟', '主人']) {
    const rows = await recall(db, q, { vectors, limit: 5 })
    if (!rows.length) continue
    for (const r of rows) {
      assert.ok(r.scores.rrf > 0, 'rrf 应大于 0')
      assert.ok(r.scores.keyword >= 0 && r.scores.keyword <= 1, 'keyword ∈0–1')
      assert.ok(r.scores.semantic >= -1 && r.scores.semantic <= 1, 'semantic ∈-1–1')
    }
    assert.ok(rows[0].scores.rrf <= 0.05, 'RRF top 应在 0.01–0.05 量级: ' + rows[0].scores.rrf)
    checked += 1
  }
  db.close()
  console.log(JSON.stringify({ ok: true, test: 'scale', queries: checked, dir: ENV_DIR }))
})
