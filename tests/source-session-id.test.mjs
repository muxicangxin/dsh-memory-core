/**
 * D2=C：memories.source_session_id（2026-11-28，migration v5）
 *
 * 口径（主人已裁定 D2=C，见 docs/process/contracts/events.md §10.3）：
 *   - 只加可空列 `source_session_id TEXT`，**不回填**：历史行为 NULL；
 *   - 新写入能拿到会话 id 就落值，拿不到写 NULL（不用 cwd 冒充）；
 *   - 迁移是加法 + 幂等：旧库原地升级，跑多次不报错、不动历史行、不改正文。
 *
 * 隔离：全部用 /tmp 下的临时库，**绝不打开生产库**（/sdcard/DSHA/记忆/数据/memory.db）。
 */
import assert from 'node:assert'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'

const DIR = '/tmp/dy-source-session-' + process.pid
rmSync(DIR, { recursive: true, force: true })
mkdirSync(DIR, { recursive: true })
const dbPath = join(DIR, 'memory.db')
const PROD_DB = '/sdcard/DSHA/记忆/数据/memory.db'
console.log(`[d2c] 测试库 = ${dbPath}（生产库 ${PROD_DB} 不打开；本测试不含任何生产路径读写）`)
assert.ok(!dbPath.startsWith('/sdcard/'), '测试库必须在 /tmp 下')

const { DDL, SCHEMA_VERSION } = await import('../lib/store/schema.js')
const { openDb } = await import('../lib/store/db.js')
const { insertMemory } = await import('../lib/store/memories.js')
const { ingestExplicit } = await import('../lib/ingest/explicit.js')
const { ingestClassified } = await import('../lib/ingest/p4.js')
const { ingestWithLlmFallback } = await import('../lib/extract/pipeline.js')

// ── 1. 造「migration v5 之前」的旧库：memories 不含新列 + 两条历史行 ─────────
const legacyDdl = (() => {
  const sql = DDL.find((s) => String(s).startsWith('CREATE TABLE IF NOT EXISTS memories'))
  assert.ok(sql, 'schema.js 里应能找到 memories 建表语句')
  return String(sql)
    .split('\n')
    .filter((line) => !/source_session_id|person_id|2026-11-28 D2=C|新写入由调用方传 sourceSessionId|身份轴 person_id/.test(line))
    .join('\n')
    .replace(/superseded_by INTEGER DEFAULT 0,/, 'superseded_by INTEGER DEFAULT 0')
})()
assert.ok(!/source_session_id/.test(legacyDdl), '旧库建表语句必须不含 source_session_id')

{
  const legacy = new DatabaseSync(dbPath)
  legacy.exec(legacyDdl)
  legacy.exec("INSERT INTO memories(kind,text,created_at_epoch,status,revision,updated_at) VALUES('episode','历史一',1,'active',1,1)")
  legacy.exec("INSERT INTO memories(kind,text,created_at_epoch,status,revision,updated_at) VALUES('fact','历史二',2,'active',1,1)")
  const cols = legacy.prepare('PRAGMA table_info(memories)').all().map((c) => String(c.name))
  console.log(`[d2c] 迁移前 PRAGMA table_info(memories)：${cols.length} 列，含 source_session_id = ${cols.includes('source_session_id')}`)
  assert.equal(cols.includes('source_session_id'), false, '旧库不应有 source_session_id')
  legacy.close()
}

// ── 2. openDb → 加法迁移；列存在且历史行全 NULL ───────────────────────────
const opened = openDb(DIR)
assert.equal(opened.file, dbPath)
const colsAfter = opened.db.prepare('PRAGMA table_info(memories)').all()
const col = colsAfter.find((c) => String(c.name) === 'source_session_id')
console.log(`[d2c] 迁移后 PRAGMA table_info(memories) 命中列 = ${JSON.stringify(col)}`)
assert.ok(col, '迁移后列必须存在')
assert.equal(String(col.type), 'TEXT')
assert.equal(Number(col.notnull), 0, '列必须可空（历史行才能是 NULL）')
assert.equal(col.dflt_value, null, '列不能有 DEFAULT（否则历史行会被自动填值）')

const hist = opened.db.prepare('SELECT id,text,source_session_id FROM memories ORDER BY id').all()
assert.equal(hist.length, 2, '历史行数不变')
assert.deepEqual(hist.map((r) => r.source_session_id), [null, null], '历史行必须全 NULL（D2=C 不回填）')
console.log(`[d2c] 历史行 = ${JSON.stringify(hist.map((r) => ({ id: Number(r.id), s: r.source_session_id })))}`)
assert.equal(String(opened.db.prepare("SELECT v FROM meta WHERE k='schema_version'").get()?.v), String(SCHEMA_VERSION), 'schema_version 应写为当前版本')
console.log(`[d2c] meta.schema_version = ${SCHEMA_VERSION}`)
opened.db.close()

// ── 3. 幂等：再开两次 + 直接重放 ALTER，都不报错、都不改历史行 ─────────────
for (let i = 0; i < 2; i++) {
  const again = openDb(DIR)
  const dup = again.db.prepare('PRAGMA table_info(memories)').all().filter((c) => String(c.name) === 'source_session_id')
  assert.equal(dup.length, 1, `第 ${i + 2} 次 openDb 后列仍只有一列`)
  assert.equal(Number(again.db.prepare('SELECT count(*) c FROM memories').get().c), 2, '重复迁移不得增删行')
  assert.deepEqual(
    again.db.prepare('SELECT source_session_id s FROM memories ORDER BY id').all().map((r) => r.s),
    [null, null],
    '重复迁移不得回填历史行',
  )
  again.db.close()
}
{
  const third = openDb(DIR)
  for (let i = 0; i < 2; i++) {
    let threw = ''
    try { third.db.exec('ALTER TABLE memories ADD COLUMN source_session_id TEXT') } catch (e) { threw = String(e?.message ?? e) }
    assert.match(threw, /duplicate column name/i, '列已存在时裸 ALTER 报 duplicate column（openDb 里被 try/catch 吞掉）')
  }
  assert.equal(third.db.prepare('PRAGMA table_info(memories)').all().filter((c) => String(c.name) === 'source_session_id').length, 1)
  console.log('[d2c] 幂等：openDb ×4 + 裸 ALTER ×2 后列仍唯一、历史行仍全 NULL')
  third.db.close()
}

// ── 4. 后续断言共用一个新库（同一个 /tmp 目录） ───────────────────────────
const { db } = openDb(DIR)

// 4.1 带会话 id 写入 → 落值
const idWith = await insertMemory(db, { kind: 'fact', text: '主人喜欢看海', extractorVersion: 'test', sourceSessionId: 's-insert-1' })
const rowWith = db.prepare('SELECT source_session_id FROM memories WHERE id=?').get(idWith)
assert.equal(rowWith.source_session_id, 's-insert-1', '带 sourceSessionId 的新行必须落值')
console.log(`[d2c] insertMemory(带 sessionId) id=${idWith} source_session_id=${rowWith.source_session_id}`)

// 4.2 不给 / 空串 → NULL（不用 cwd、不用 '' 冒充）
const idNull = await insertMemory(db, { kind: 'fact', text: '没有会话来源的一条', extractorVersion: 'test' })
const idEmpty = await insertMemory(db, { kind: 'fact', text: '空串来源的一条', extractorVersion: 'test', sourceSessionId: '' })
assert.equal(db.prepare('SELECT source_session_id s FROM memories WHERE id=?').get(idNull).s, null, '未传 → NULL')
assert.equal(db.prepare('SELECT source_session_id s FROM memories WHERE id=?').get(idEmpty).s, null, '空串归一成 NULL')
console.log('[d2c] insertMemory(不传/空串) → NULL ✔')

// 4.3 显式陈述路径（index.js 的 explicit 事件 → ingestExplicit）
const idExplicit = await ingestExplicit(db, { sessionId: 's-explicit-9', seq: 1, text: '记住：明天要带伞', speaker: 'owner' })
assert.ok(idExplicit, '显式路径应写入')
assert.equal(db.prepare('SELECT source_session_id s FROM memories WHERE id=?').get(idExplicit).s, 's-explicit-9', '显式路径必须落会话 id')
console.log(`[d2c] ingestExplicit id=${idExplicit} source_session_id=s-explicit-9`)

// 4.4 P4 规则抽取路径（实时会话主路径）
const r = await ingestClassified(db, {
  text: '主人喜欢吃海鲜大餐', sourceKey: 'p4:test:1', speaker: '1000000001', sourceSessionId: 's-p4-1',
})
assert.equal(r.action, 'insert')
assert.equal(db.prepare('SELECT source_session_id s FROM memories WHERE id=?').get(r.id).s, 's-p4-1', 'P4 路径必须落会话 id')
console.log(`[d2c] ingestClassified id=${r.id} source_session_id=s-p4-1`)

// 4.5 pipeline（规则 + 模型兜底共用入口）也要透传
const p = await ingestWithLlmFallback(db, {
  ctx: null,
  text: '主人喜欢吃海鲜大餐',
  sourceKey: 'pipe:test:1',
  sessionId: 's-pipe-1',
  speaker: '1000000001',
  vectors: new Map(),
  autoExtract: { enabled: true, minChars: 8, requireSubject: true, maxPerTurn: 1 },
  writeScope: { scopeType: 'owner', scopeId: '' },
})
assert.equal(p.action, 'insert')
assert.equal(db.prepare('SELECT source_session_id s FROM memories WHERE id=?').get(p.id).s, 's-pipe-1', 'pipeline 必须把 sessionId 透传到落库')
console.log(`[d2c] ingestWithLlmFallback id=${p.id} source_session_id=s-pipe-1`)
db.close()

// ── 5. 端到端：真实工具入口 dy_memory_add（index.js）带 header 写入 ────────
// 子进程隔离（DY_MEMORY_DIR 在 import 前生效），避免两个 DatabaseSync 句柄同进程抢锁。
{
  const toolDir = join(DIR, 'tool')
  mkdirSync(toolDir, { recursive: true })
  const childPath = join(DIR, 'tool-child.mjs')
  const indexPath = new URL('../lib/index.js', import.meta.url).href
  writeFileSync(childPath, `
const registered = {}
const ctx = {
  get(n) {
    if (n === 'tools') return { register: (d) => { registered[d.name] = d } }
    if (n === 'systemPrompt') return { context: () => () => {} }
    if (n === 'agents') return {}
    return undefined
  },
  on() {},
  logger: { info() {}, warn() {} },
}
const mod = await import(${JSON.stringify(indexPath)})
mod.apply(ctx, { ownerQQ: '1000000001' })
const ownerDir = '/root/qq-agent/QQ会话/私聊_1000000001'
const exec = { agent: { session: { header: { cwd: ownerDir, id: 's-tool-777' } } } }
const res = await registered.dy_memory_add.execute({ text: '主人喜欢看海' }, exec)
await new Promise((r) => setTimeout(r, 300))
const { DatabaseSync } = await import('node:sqlite')
const db = new DatabaseSync(process.env.DY_MEMORY_DIR + '/memory.db', { readOnly: true })
const row = db.prepare("SELECT source_session_id FROM memories WHERE extractor_version='manual' ORDER BY id DESC LIMIT 1").get()
console.log('CHILD ' + JSON.stringify({ ok: res?.ok, id: res?.id, source_session_id: row?.source_session_id ?? null, db: process.env.DY_MEMORY_DIR }))
`, 'utf8')
  const out = spawnSync(process.execPath, [childPath], {
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, DY_MEMORY_DIR: toolDir },
  })
  const line = String(out.stdout ?? '').split('\n').find((l) => l.startsWith('CHILD '))
  assert.ok(line, `子进程应输出 CHILD 行；stdout=${String(out.stdout).slice(-400)} stderr=${String(out.stderr).slice(-400)}`)
  const got = JSON.parse(line.slice(6))
  console.log(`[d2c] dy_memory_add 子进程 = ${JSON.stringify(got)}`)
  assert.equal(got.ok, true, 'dy_memory_add 应成功')
  assert.equal(got.source_session_id, 's-tool-777', '工具写入必须落 header.id 作为会话 id')
}

console.log(JSON.stringify({ ok: true, test: 'source-session-id', dbPath, prodDbTouched: false }))
