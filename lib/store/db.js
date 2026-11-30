import { DatabaseSync } from 'node:sqlite'
import { join, resolve, dirname } from 'node:path'
import { mkdirSync, realpathSync, statSync } from 'node:fs'
import { DDL, SCHEMA_VERSION } from './schema.js'

const BUSY = /locked|busy/i
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 生产数据目录（分片拼，别在本文件里写成一整条字面量）。 */
const PROD_DATA_DIR = ['', 'sdcard', 'DSHA', '记忆', '数据'].join('/')

/** realpath 归一；路径还不存在就退回原值。 */
const safeReal = (p) => { try { return realpathSync(p) } catch { return p } }

/** 取「存储身份」dev:ino —— 目录取自身，文件取**父目录**（`<生产目录>/memory.db` 的父目录就是生产目录）。 */
const statId = (p) => {
  try {
    const st = statSync(p)
    const t = st.isDirectory() ? st : statSync(dirname(p))
    return `${t.dev}:${t.ino}`
  } catch { return '' }
}

/**
 * 运行时腰带（2026-11-29，E 条件 1 + 补条件「文件级也要拦」）：**测试进程不许打开生产库**。
 *
 * 为什么需要它：`tests/test-isolation-gate.test.mjs` 是**写法级**回归闸门（挡两类已发生形态），
 * 红队用「数组 join 拼路径 + 动态 import」探针证明它绕得过 —— 写法千变万化，只有
 * **解析后的绝对路径 / 存储身份**是不变量。所以把判定下沉到唯一开库入口 `openDb()`：
 *   ① `NODE_TEST_CONTEXT` 非空（＝跑在 `node --test` 的子进程里）—— 生产进程没有这个 env，
 *      首行就 return，**永远不受影响**（所以不用白名单目录表：白名单会漂、还会误伤）；
 *   ② 命中下面**任一**判据就抛：
 *      A **字符串前缀**：`realpath` 归一后 == 生产目录，或以 `生产目录 + '/'` 开头 ——
 *        目录 / `<生产目录>/memory.db` / `memory.db-wal` / `-shm` / 副本文件**都在前缀下**
 *        （文件路径不会「等于」目录，但一定以 `目录/` 开头，这一条覆盖文件级入口）；
 *      B **存储身份（dev:ino）**：挡住**别名路径**——本机 `/sdcard` 与 `/storage/emulated/0`
 *        是同一个 bind mount，`realpath` 只归一符号链接、不归一 bind mount；用 inode 判同一块存储，
 *        目录取自身 inode、文件取父目录 inode（那就是生产目录）。
 */
export function prodHit(p) {
  const real = safeReal(p)
  const prodReal = safeReal(PROD_DATA_DIR)
  const inPrefix = (x) => x === prodReal || x === PROD_DATA_DIR
    || x.startsWith(prodReal + '/') || x.startsWith(PROD_DATA_DIR + '/')
  if (inPrefix(p) || inPrefix(real)) return true
  const prodId = statId(PROD_DATA_DIR)
  return Boolean(prodId) && (statId(p) === prodId || statId(real) === prodId)
}

export function assertNotProdUnderTest(dataDir) {
  if (!process.env.NODE_TEST_CONTEXT) return
  const abs = resolve(String(dataDir ?? ''))
  if (prodHit(abs)) throw new Error(`[db] 测试试图打开生产库，已拦截（D-A / 验收口径 §3.1 隔离纪律）：${abs}`)
}

export function openDb(dataDir) {
  assertNotProdUnderTest(dataDir)
  mkdirSync(dataDir, { recursive: true })
  const file = join(dataDir, 'memory.db')
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode=WAL')
  db.exec('PRAGMA synchronous=NORMAL')
  db.exec('PRAGMA busy_timeout=5000')
  db.exec('PRAGMA foreign_keys=ON')
  for (const sql of DDL) db.exec(sql)
  // 轻量迁移：老库补列（P4-pre）
  for (const [col, def] of [['confidence', 'REAL NOT NULL DEFAULT 1.0'], ['layer', "TEXT NOT NULL DEFAULT 'manual'"], ['source_channel', "TEXT NOT NULL DEFAULT ''"], ['source_ref', "TEXT NOT NULL DEFAULT ''"], ['superseded_by', 'INTEGER DEFAULT 0']]) {
    try { db.exec(`ALTER TABLE memories ADD COLUMN ${col} ${def}`) } catch {}
  }
  // 2026-11-06 P0 scope：两列 + 索引；已有行由 DEFAULT 'owner' 回填。
  // ALTER 后再补一次 UPDATE，兼容「列已存在但值为空」的半迁移库。
  for (const [col, def] of [['scope_type', "TEXT NOT NULL DEFAULT 'owner'"], ['scope_id', "TEXT NOT NULL DEFAULT ''"]]) {
    try { db.exec(`ALTER TABLE memories ADD COLUMN ${col} ${def}`) } catch {}
  }
  try { db.exec('CREATE INDEX IF NOT EXISTS idx_mem_scope_key ON memories(scope_type, scope_id)') } catch {}
  try { db.exec("UPDATE memories SET scope_type='owner' WHERE scope_type IS NULL OR scope_type=''") } catch {}
  // 2026-11-16 P0：引文 / 修订 / 时间有效性（全部**加法**迁移：新列都带 DEFAULT，老行不受影响）
  for (const [col, def] of [
    ['quote', "TEXT NOT NULL DEFAULT ''"],
    ['revision', 'INTEGER NOT NULL DEFAULT 1'],
    ['updated_at', 'INTEGER NOT NULL DEFAULT 0'],
    ['valid_from', 'INTEGER'],
    ['valid_to', 'INTEGER'],
    ['temporal_kind', "TEXT NOT NULL DEFAULT 'unknown'"],
  ]) {
    try { db.exec(`ALTER TABLE memories ADD COLUMN ${col} ${def}`) } catch {}
  }
  try { db.exec('CREATE INDEX IF NOT EXISTS idx_mem_valid ON memories(valid_from, valid_to)') } catch {}
  // 回填：老行没有 updated_at 时用 created_at_epoch（只补 0，不覆盖已有值；可重复执行）
  try { db.exec('UPDATE memories SET updated_at=created_at_epoch WHERE updated_at IS NULL OR updated_at=0') } catch {}
  try { db.exec('UPDATE memories SET revision=1 WHERE revision IS NULL OR revision=0') } catch {}
  // 2026-11-28 D2=C：来源会话 id（migration v5）。**纯加法、可空、不回填** ——
  // 历史行由 ALTER 天然留 NULL（无 DEFAULT），本轮不写任何 UPDATE。
  // 幂等：列已存在时 SQLite 抛 duplicate column name，被 catch 吞掉；跑 N 次结果一致。
  try { db.exec('ALTER TABLE memories ADD COLUMN source_session_id TEXT') } catch {}
  // 2026-11-28：身份轴 person_id。**纯加法、可空、不回填** —— 历史行由 ALTER 天然留 NULL（无 DEFAULT）。
  try { db.exec('ALTER TABLE memories ADD COLUMN person_id TEXT') } catch {}
  db.prepare('INSERT OR REPLACE INTO meta(k,v) VALUES(?,?)').run('schema_version', String(SCHEMA_VERSION))
  return { db, file }
}

/** 写事务：BEGIN IMMEDIATE + 失败重开事务重试（覆盖 BUSY_SNAPSHOT） */
export async function writeTx(db, fn, { attempts = 3, backoff = [200, 800, 2000] } = {}) {
  let lastErr
  for (let i = 0; i < attempts; i++) {
    try {
      db.exec('BEGIN IMMEDIATE')
      const out = await fn(db)
      db.exec('COMMIT')
      return out
    } catch (e) {
      lastErr = e
      try { db.exec('ROLLBACK') } catch {}
      const msg = String(e?.message ?? e)
      if (!BUSY.test(msg) || i === attempts - 1) throw e
      await sleep(backoff[i] ?? 2000)
    }
  }
  throw lastErr
}

/** 读操作：只读、不排队、不开写事务 */
export function readAll(db, sql, params = []) {
  try { return db.prepare(sql).all(...params) } catch (e) { return [] }
}
export function readOne(db, sql, params = []) {
  try { return db.prepare(sql).get(...params) } catch { return undefined }
}
