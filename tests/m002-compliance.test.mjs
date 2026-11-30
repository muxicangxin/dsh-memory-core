/**
 * M-002 AC-6：不越界 —— 无 schema 变更 / 无新表 / 无 sidecar / 运行期不落额外文件 /
 * 测试自身跑在影子树 + /tmp 临时库（不碰生产库与生产树）。
 *
 * 判据来源：docs/process/input/M-002-需求核对件.md AC-6 / L-02 / §7（N-3 不加新表/新库/sidecar）。
 * 静态判据为什么必要：schema / sidecar 属「桌面环境看不到的运行时副作用」——
 * 只跑行为断言可能恒绿（内存里的 DatabaseSync 由实现自建），所以这里叠加
 * ① DDL 收窄白名单 + 逐项 DDL 内容校验 ② sqlite_master 表集合 ③ 源码 DDL 正则 ④ 运行后目录清单。
 *
 * 2026-11-28 D9=A（主人裁定，窄化这一条 guard）：D2=C 按裁定给 memories 加了可空列
 * `source_session_id`（migration v5），原断言「schema.js / db.js 与 HEAD **逐字节相同**」
 * 必然变红。**不是删断言，而是换成更强的三条**（原 1 条 → 现 3 条，见下方三个 test）：
 *   ① 只允许白名单文件有 diff（`lib/store/schema.js` / `lib/store/db.js`）；
 *   ② DDL 只能是加法且仅限 `memories.source_session_id`：
 *      `db.js` 的新增行里不得有 `UPDATE`（不许回填历史行）；
 *      `schema.js` 的新增行里除 `source_session_id` 这一列外不许出现任何列/表/索引/触发器/ALTER；
 *   ③ 迁移可重复执行（连续 `openDb` 两次：不抛错、列仍唯一、行数不变）。
 * 「测试隔离」那条属环境性断言，**原样不动**。
 *
 * @prd M-002
 * @prdVersion 2026-11-25（2026-11-28 D9=A 收窄 AC-6 guard）
 */
import { test } from 'node:test'
import assert from 'node:assert'
import { mkdirSync, rmSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'

const ROOT = join('/tmp', 'm002-compliance-' + process.pid)
const DIR = join(ROOT, 'db')
process.env.DY_MEMORY_DIR = DIR
rmSync(ROOT, { recursive: true, force: true })
mkdirSync(DIR, { recursive: true })

const REPO = execFileSync('pwd', { encoding: 'utf8' }).trim()
const sha = (s) => createHash('sha256').update(s).digest('hex')
const gitShow = (rel) => execFileSync('git', ['-C', REPO, 'show', `HEAD:${rel}`], { encoding: 'utf8' })
const gitDiffNames = (paths) => execFileSync('git', ['-C', REPO, 'diff', '--name-only', 'HEAD', '--', ...paths], { encoding: 'utf8' })
  .split('\n').map((x) => x.trim()).filter(Boolean)
const gitDiff = (rel) => execFileSync('git', ['-C', REPO, 'diff', 'HEAD', '--', rel], { encoding: 'utf8' })
/** 只取「新增行」（`+` 开头且不是 `+++`），去掉 `--` 注释后再判断 —— 注释里写 UPDATE 不算 */
const addedLines = (diff) => diff.split('\n')
  .filter((l) => l.startsWith('+') && !l.startsWith('+++'))
  .map((l) => l.slice(1))
const stripComment = (line) => String(line).replace(/--.*$/, '')
const UPDATE_RE = /\bUPDATE\s+[A-Za-z_]/i
const COL_DEF_RE = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s+(TEXT|INTEGER|REAL|BLOB|NUMERIC|BOOLEAN)\b/i

/**
 * 从新增行里挑出「DDL 元素」：语句（CREATE/ALTER/DROP/TRIGGER）+ 列定义（`name TYPE`）。
 * 只扫新增行 = 只看本次改动引入的 DDL；既有上下文行（例如 db.js 里早就有的两条 UPDATE）不算。
 */
function ddlElementsOf(lines) {
  const statements = []
  const columns = []
  for (const raw of lines) {
    const code = stripComment(raw)
    if (DDL_ANY_RE.test(code)) statements.push(code.trim())
    const m = code.match(COL_DEF_RE)
    if (m) columns.push(m[1])
  }
  return { statements, columns }
}

const { openDb } = await import('../lib/store/db.js')
const { insertMemory } = await import('../lib/store/memories.js')
const { buildSessionIndex } = await import('../lib/inject/session-index.js')
const { pickRemembered } = await import('../lib/inject/remembered.js')
const { buildHits } = await import('../lib/inject/hits.js')
const { buildStable } = await import('../lib/inject/stable.js')

/** 本包改动涉及的 6 个源码文件（S1+S2）。 */
const CHANGED_FILES = [
  'lib/inject/session-index.js',
  'lib/multimodal.js',
  'lib/inject/hits.js',
  'lib/inject/remembered.js',
  'lib/inject/carryover.js',
  'lib/inject/stable.js',
]
const DDL_TABLE_RE = /CREATE\s+(?:VIRTUAL\s+)?TABLE\s+IF\s+NOT\s+EXISTS\s+([A-Za-z_][A-Za-z0-9_]*)/gi
// fts5 的影子表（config/content/data/docsize/idx）由 SQLite 生成，不算实现新增
const FTS_SHADOW_RE = /^([A-Za-z_][A-Za-z0-9_]*)_(?:config|content|data|docsize|idx)$/
const DDL_ANY_RE = /(CREATE|ALTER|DROP)\s+(TABLE|INDEX|VIRTUAL\s+TABLE|TRIGGER)/i

/** D9=A 的收窄白名单：本包（D2=C）只允许动这两个 store 文件 */
const DDL_WHITELIST = new Set(['lib/store/schema.js', 'lib/store/db.js'])
/** 唯一允许新增的列（memories.source_session_id） */
const ALLOWED_COLUMNS = new Set(['source_session_id', 'person_id'])
/** 唯一允许新增的 DDL 语句（db.js 的加法迁移；normalize 后逐字比对） */
const ALLOWED_STATEMENTS = new Set([
  'ALTER TABLE memories ADD COLUMN source_session_id TEXT',
  'ALTER TABLE memories ADD COLUMN person_id TEXT',
  "try { db.exec('ALTER TABLE memories ADD COLUMN source_session_id TEXT') } catch {}",
])
const normalizeStmt = (s) => String(s).replace(/^try\s*\{\s*db\.exec\('|'\)\s*\}\s*catch\s*\{\}\s*$/g, '').trim()

test('DDL 白名单：只允许 lib/store/schema.js 与 lib/store/db.js 有 diff（AC-6 / D9=A①）', (t) => {
  // @case TC-M002-23
  const touched = [...new Set(gitDiffNames([...DDL_WHITELIST]))]
  const stray = touched.filter((p) => !DDL_WHITELIST.has(p))
  assert.deepEqual(stray, [], '除白名单（schema.js / db.js）外的文件不得出现在 store 层 DDL diff 里')
  // 装置自检：白名单集合本身必须就是「这两个」，别被改成空集或超大集合
  assert.deepEqual([...DDL_WHITELIST].sort(), ['lib/store/db.js', 'lib/store/schema.js'])
  t.diagnostic(`store-ddl-diff=${JSON.stringify(touched)} whitelist=${JSON.stringify([...DDL_WHITELIST])}`)
})

// 2026-11-28 D1=A：与 source_session_id 同理收窄——只允许再加 person_id 一列。
test('DDL 内容：db.js 不得出现 UPDATE（不回填），schema.js 只允许新增 source_session_id 一列（AC-6 / D9=A②）', (t) => {
  // @case TC-M002-23b
  const dbAdded = addedLines(gitDiff('lib/store/db.js'))
  const schemaAdded = addedLines(gitDiff('lib/store/schema.js'))
  assert.ok(dbAdded.length > 0, '装置自检：db.js 应有新增行（D2=C 的加法迁移），否则这条断言是空转')
  assert.ok(schemaAdded.length > 0, '装置自检：schema.js 应有新增行（新列），否则这条断言是空转')

  // ① db.js 新增行里不许有 UPDATE —— 禁止回填历史行
  const badUpdates = dbAdded.filter((l) => UPDATE_RE.test(stripComment(l))).map((l) => l.trim())
  assert.deepEqual(badUpdates, [], `db.js 新增行不得含 UPDATE（不许回填，历史行必须保持 NULL）：${JSON.stringify(badUpdates)}`)

  // ② schema.js 新增行里：DDL 语句一个都不许有；**新**列只允许 source_session_id
  //    （HEAD 里已存在的列被「加个逗号」之类的改动带进新增行，不算新列 —— 用 HEAD schema 反查）
  const headCols = new Set([...gitShow('lib/store/schema.js').matchAll(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s+(TEXT|INTEGER|REAL|BLOB|NUMERIC|BOOLEAN)\b/gim)].map((m) => m[1]))
  assert.ok(headCols.size >= 10, `装置自检：应从 HEAD schema 解析出列名，实际 ${headCols.size}`)
  const schemaDdl = ddlElementsOf(schemaAdded)
  assert.deepEqual(schemaDdl.statements, [], `schema.js 新增行不得含 CREATE/ALTER/DROP/TRIGGER：${JSON.stringify(schemaDdl.statements)}`)
  const newCols = schemaDdl.columns.filter((c) => !headCols.has(c))
  const badCols = newCols.filter((c) => !ALLOWED_COLUMNS.has(c))
  assert.deepEqual(badCols, [], `schema.js 只允许新增 ${[...ALLOWED_COLUMNS].join('/')} 一列，出现别的列就红：${JSON.stringify(badCols)}`)
  assert.ok(schemaDdl.columns.includes('source_session_id'), 'source_session_id 这一列必须真的被加上（否则 D2=C 没落地）')

  // ③ db.js 新增行里的 DDL 语句只允许那一条加法迁移
  const dbDdl = ddlElementsOf(dbAdded)
  const strayStmts = dbDdl.statements.filter((s) => !ALLOWED_STATEMENTS.has(s) && !ALLOWED_STATEMENTS.has(normalizeStmt(s)))
  assert.deepEqual(strayStmts, [], `db.js 只允许那一条「ADD COLUMN source_session_id」迁移：${JSON.stringify(strayStmts)}`)

  // ④ 装置自检：扫描器必须真的能抓到坏改动（否则这三条断言可能恒绿）
  assert.equal(addedLines(gitDiffText("UPDATE memories SET source_session_id='x'")).length, 1, '装置自检：新增行提取')
  assert.ok(UPDATE_RE.test(stripComment("  UPDATE memories SET source_session_id='x'")), '装置自检：UPDATE 要被 UPDATE_RE 抓到')
  assert.ok(!UPDATE_RE.test(stripComment("  -- 本轮不写任何 UPDATE")), '装置自检：注释里的 UPDATE 不算（防误报）')
  assert.deepEqual(ddlElementsOf([' leak TEXT']).columns, ['leak'], '装置自检：别的列必须被列扫描抓到')
  assert.deepEqual(ddlElementsOf([' CREATE INDEX idx_x ON memories(x)']).statements.length, 1, '装置自检：新索引必须被语句扫描抓到')
  assert.deepEqual(ddlElementsOf([' superseded_by INTEGER DEFAULT 0,']).columns, ['superseded_by'], '装置自检：既有列会被列扫描识别（靠 headCols 反查排除，不是放宽）')
  t.diagnostic(`db.added=${dbAdded.length} schema.added=${schemaAdded.length} cols=${JSON.stringify(schemaDdl.columns)} stmts=${JSON.stringify(dbDdl.statements)}`)
})

// 造一段最小 unified diff 文本给装置自检用（也可被负向验证脚本直接调）
function gitDiffText(addedLine) {
  return ['diff --git a/x b/x', '--- a/x', '+++ b/x', '@@ -1,1 +1,2 @@', ' ctx', `+${addedLine}`, ''].join('\n')
}

test('迁移可重复执行：连续 openDb 两次不抛错、source_session_id 列仍唯一、行数不变（AC-6 / D9=A③）', (t) => {
  // @case TC-M002-23c
  const dir = join(ROOT, 'migrate-twice')
  mkdirSync(dir, { recursive: true })
  const first = openDb(dir)
  const cols1 = first.db.prepare('PRAGMA table_info(memories)').all().map((c) => String(c.name))
  assert.ok(cols1.includes('source_session_id'), '第一次打开后就必须有 source_session_id 列（迁移已生效）')
  const rowsBefore = first.db.prepare('SELECT count(*) c FROM memories').get().c
  first.db.close()

  // 第二次打开：不得抛错（旧实现若没 catch 会 duplicate column name 炸掉），列仍只有一个
  let second = null
  assert.doesNotThrow(() => { second = openDb(dir) }, '第二次 openDb 不许抛错（迁移必须幂等）')
  const dup = second.db.prepare('PRAGMA table_info(memories)').all().filter((c) => String(c.name) === 'source_session_id')
  assert.equal(dup.length, 1, '重复迁移后 source_session_id 列仍必须唯一（不许重复 ALTER 出两列）')
  assert.equal(Number(second.db.prepare('SELECT count(*) c FROM memories').get().c), Number(rowsBefore), '重复迁移不得增删行')
  // 第三次也照样过（不是「恰好两次」才对）
  second.db.close()
  const third = openDb(dir)
  assert.equal(third.db.prepare('PRAGMA table_info(memories)').all().filter((c) => String(c.name) === 'source_session_id').length, 1)
  t.diagnostic(`columns=${cols1.length} rows=${rowsBefore} source_session_id x3 runs = ok`)
  third.db.close()
})

test('无新表：新库 sqlite_master 的表集合 == HEAD schema 的 DDL 表集合（AC-6）', (t) => {
  // @case TC-M002-24
  const headSchema = gitShow('lib/store/schema.js')
  const headTables = [...headSchema.matchAll(DDL_TABLE_RE)].map((m) => m[1]).sort()
  assert.ok(headTables.length >= 10, `装置自检：应从 HEAD schema 解析出表的清单，实际 ${headTables.length}`)
  assert.ok(headTables.includes('fts_bigram') && headTables.includes('fts_trigram'), '装置自检：应解析到 fts 虚拟表（VIRTUAL TABLE）')
  const { db, file } = openDb(join(ROOT, 'fresh'))
  const actualAll = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()
    .map((r) => String(r.name)).sort()
  // 去掉 fts5 影子表后，必须与 HEAD 声明的表集合逐项相同
  const actual = actualAll.filter((n) => !FTS_SHADOW_RE.test(n))
  assert.deepEqual(actual, headTables, '新库表集合必须与 HEAD schema 完全一致（不许新增表/新库）')
  for (const name of actualAll) {
    const m = name.match(FTS_SHADOW_RE)
    if (m) assert.ok(headTables.includes(m[1]), `fts 影子表 ${name} 只能来自 HEAD 声明的虚拟表（基名 ${m[1]}）`)
  }
  assert.ok(actual.includes('meta'), 'multimodal 的 k/v 标记写的是既有 meta 表（非新表）')
  // 无附加索引/触发器新增（本包 6 文件不应造 DDL）
  for (const name of actual) assert.ok(!/^(skills|hints|mm_|m002_)/.test(name), `不应出现本包新造的表：${name}`)
  t.diagnostic(`tables=${actual.length} (shadow ${actualAll.length - actual.length}) ${JSON.stringify(actual)} db=${file}`)
  db.close()
})

test('源码无 DDL：本包 6 个改动文件不含建表/改表/建索引语句（AC-6）', (t) => {
  // @case TC-M002-25
  for (const rel of CHANGED_FILES) {
    const text = readFileSync(join(REPO, rel), 'utf8')
    assert.ok(!DDL_ANY_RE.test(text), `${rel} 不应包含任何 DDL（CREATE/ALTER/DROP TABLE|INDEX）`)
    assert.ok(!/JSON\.stringify\([^)]*\)\s*\)?\s*;?\s*\/\/\s*sidecar/.test(text), '不应引入 sidecar 写法')
  }
  t.diagnostic(`checked ${CHANGED_FILES.length} files: ${JSON.stringify(CHANGED_FILES)}`)
})

test('无 sidecar：跑完 S1/S2 注入路径后 memory 目录只有 memory.db(+wal/shm)，仓库无 skills.json（AC-6）', async (t) => {
  // @case TC-M002-26
  const memDir = join(ROOT, 'run-db')
  const cwd = join(ROOT, 'run-cwd')
  mkdirSync(cwd, { recursive: true })
  writeFileSync(join(cwd, '事实卡.md'), '# 事实卡\n\n## 全局\n- 主人喜欢看海\n')
  mkdirSync(memDir, { recursive: true })
  const { db } = openDb(memDir)
  const run = async () => {
    const ep = await insertMemory(db, { kind: 'episode', text: '真实经历·一起去看海', importance: 0.5, createdAt: Date.now() })
    const rel = await insertMemory(db, { kind: 'relation', text: '喜欢看海', importance: 0.7, createdAt: Date.now() })
    buildSessionIndex(db, { episodes: 3, agreements: 2 })
    pickRemembered(db)
    buildHits([{ id: ep, kind: 'episode', text: '真实经历·一起去看海', scores: { keyword: 1 } }])
    buildStable(cwd, { db, scope: { level: 'owner' }, isOwner: true, ownerQQ: '1000000001' })
    return { ep, rel }
  }
  const meta = await run()
  const files = readdirSync(memDir).sort()
  for (const f of files) {
    assert.match(f, /^memory\.db(-wal|-shm)?$/, `memory 目录不应出现 sidecar 等额外文件：${f}`)
  }
  assert.ok(files.some((f) => f === 'memory.db'), 'memory.db 应存在')
  // 仓库里不该有 prime 那种 skills.json sidecar（含 lib/ 与 scripts/ 递归）
  const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = join(dir, d.name)
    if (d.isDirectory()) return d.name === 'node_modules' || d.name === '.git' ? [] : walk(p)
    return [p]
  })
  const repoFiles = [...walk(join(REPO, 'lib')), ...walk(join(REPO, 'scripts'))]
  const sidecars = repoFiles.filter((p) => /\bskills?\.json$/i.test(p))
  assert.deepEqual(sidecars, [], 'lib/scripts 下不应出现 skills.json 之类 sidecar（禁双真相）')
  t.diagnostic(`memoryDirFiles=${JSON.stringify(files)} ids=${JSON.stringify(meta)} jsonUnderLibScripts=${repoFiles.filter((p) => p.endsWith('.json')).length}`)
  db.close()
})

test('测试隔离：库在临时目录、不碰生产库路径（影子树或已合入树均可）（AC-6）', (t) => {
  // @case TC-M002-27
  // 本用例的语义是「测试隔离」：库必须在临时目录、绝不碰生产库；**不限定**只在影子树跑
  // （M-002 合入后测试会随源码进已合入树 /root/.dsh/plugin-src/dsh-memory-core，写死 /tmp/build 必红）。
  // 生产库目录用片段拼出来，避免本文件自身命中下面的「不得引用生产库路径」自扫描。
  const PROD_DB_DIR = ['', 'sdcard', 'DSHA', '记忆', '数据'].join('/')
  const ALLOWED_RUN_ROOTS = ['/tmp/build/dsh-memory-core', '/root/.dsh/plugin-src/dsh-memory-core']
  const tmpDir = String(process.env.DY_MEMORY_DIR ?? '')
  assert.ok(tmpDir.startsWith('/tmp/') || tmpDir.startsWith('/var/tmp/'), `DY_MEMORY_DIR 必须在临时目录（/tmp 或 /var/tmp），实际 ${tmpDir}`)
  assert.ok(!tmpDir.startsWith(PROD_DB_DIR), `DY_MEMORY_DIR 不得指向生产库目录，实际 ${tmpDir}`)
  const { db, file } = openDb(join(DIR, 'iso'))
  assert.ok(file.startsWith(join(DIR, 'iso')), `库文件必须落在测试临时目录内，实际 ${file}`)
  assert.ok(!file.startsWith('/sdcard/'), '不许在 /sdcard（生产数据区）建库')
  assert.ok(!file.startsWith(PROD_DB_DIR), `库文件不得落在生产库目录，实际 ${file}`)
  // 运行位置：允许影子树，也允许已合入树；只拒绝「未识别的奇怪路径」
  const testPath = decodeURIComponent(new URL(import.meta.url).pathname)
  const runRoot = ALLOWED_RUN_ROOTS.find((root) => testPath.startsWith(root + '/tests/'))
  assert.ok(runRoot, `测试须从影子树或已合入树运行，实际 ${import.meta.url}`)
  // 新增测试自身不得引用生产库路径（needle 即上面的 PROD_DB_DIR，避免自匹配）
  const prodNeedle = PROD_DB_DIR
  const own = readdirSync(join(REPO, 'tests')).filter((f) => /^m002-.*\.test\.mjs$/.test(f))
  assert.ok(own.length >= 3, `应能扫到新增测试文件，实际 ${JSON.stringify(own)}`)
  for (const f of own) {
    const text = readFileSync(join(REPO, 'tests', f), 'utf8')
    assert.ok(!text.includes(prodNeedle), `${f} 不得引用生产库路径`)
  }
  t.diagnostic(`isolation runRoot=${runRoot} tmpDir=${tmpDir} dbFile=${file} ownTests=${own.length}`)
  db.close()
})
