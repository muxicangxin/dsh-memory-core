/**
 * 测试隔离闸门（**已知事故形状的回归闸门** —— 写法级，**不是**「测试不可能写生产库」的保证）。
 *
 * 来历：2026-11-28（v2.37，12 行）与 2026-11-29 11:47（14 行，id
 * 65,199,322,408,455,1,50,154,457,4,7,8,12,18）两次事故，都是「某个测试把 `DATA_DIR` 当成本地目录」：
 * `lib/config.js:5` 的 `DATA_DIR = process.env.DY_MEMORY_DIR || '<生产数据目录>'`，
 * 于是裸跑 `node --test tests/*.test.mjs`（不带 `DY_MEMORY_DIR`）时，测试直接对**生产库**跑 recall，
 * 把命中行的 `access_count` / `last_access_epoch` 改写。
 *
 * ⚠ **能力边界（红队 RT-61 已用探针证伪过一次，别再把它当保证）**：本文件只挡「两类已发生的写法」——
 *   ① `import { DATA_DIR } from '../lib/config.js'` 直连；② `openDb(DATA_DIR)` 直写；
 *   以及 `openDb('<生产路径字面量>')`。用变量 / 数组 `join` 拼路径、动态 `import` 取 `DATA_DIR`，
 *   **都能绕过本文件**。真正的兜底是 `lib/store/db.js` 的**运行时腰带**（`openDb()` 入口按 realpath
 *   比生产目录 + `NODE_TEST_CONTEXT` 双条件抛错）—— 那条比的是解析后的绝对路径，怎么拼都绕不过。
 *   本文件的定位是「早发现、给人看得懂的红」，不是保证。
 *
 * 四条规则：
 *   A `package.json` 的 `scripts.test` 必须自带 `DY_MEMORY_DIR`（`npm test` 永远隔离）；
 *   B 任何测试文件只要从 `lib/config.js` 取 `DATA_DIR`，就必须带「没有 `DY_MEMORY_DIR` 就 skip」的守卫
 *     （fail-closed：不带 env 宁可不跑，也不许静默写生产）；
 *   C 测试里 `openDb(...)` / `new DatabaseSync(...)` 的**实参**不许是生产路径
 *     （`DATA_DIR` 之外的写死路径也不行）；生产路径只允许出现在注释、断言字符串与日志里；
 *   D **运行时腰带自检**：① 确认 `NODE_TEST_CONTEXT` 在当前 runner 下**非空**（Node 若改内部约定，
 *     这里先红，而不是腰带静默失效）；② `openDb(<拼出来的生产目录>)`、`openDb(<生产目录>/memory.db)`、
 *     `openDb(<…>/memory.db-wal)` 都必须 throw；③ 别名路径（`/storage/emulated/0` 这类 bind mount）
 *     按**存储身份 dev:ino** 也要 throw；④ 临时目录不受影响。
 * 另加 装置自检：A/B/C 的正负样本必须如预期（防闸门自己失效）。
 *
 * @contract 交接资料/验收口径与基线.md §3.1 隔离纪律（2026-11-29）
 */
import test from 'node:test'
import assert from 'node:assert'
import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const TESTS = join(ROOT, 'tests')
const PROD_DIR = ['', 'sdcard', 'DSHA', '记忆', '数据'].join('/')   // 拼出来，避免本文件自己被扫中

const stripComment = (line) => {
  const s = String(line)
  if (/^\s*(\/\/|\*|\/\*)/.test(s)) return ''
  return s.replace(/\/\/.*$/, '')
}

/** 规则 B：从 config.js 取 DATA_DIR 的文件，必须有 fail-closed 守卫 */
function offendersDataDirImport(files) {
  const out = []
  for (const [rel, text] of files) {
    const takesDataDir = text.split('\n').some((l) => {
      const code = stripComment(l)
      return /from\s+'\.\.\/lib\/config\.js'/.test(code) && /\bDATA_DIR\b/.test(code)
    })
    if (!takesDataDir) continue
    const guarded = /process\.env\.DY_MEMORY_DIR/.test(text)
      && /(skip:\s*SKIP|skip:\s*true|test\.skip\(|process\.exit\(0\))/.test(text)
    if (!guarded) out.push(rel)
  }
  return out
}

/** 规则 C：openDb/DatabaseSync 的实参不许是生产路径或裸 DATA_DIR */
function offendersProdArg(files) {
  const out = []
  for (const [rel, text] of files) {
    text.split('\n').forEach((line, i) => {
      const code = stripComment(line)
      if (!code) return
      if (!/openDb\(|new DatabaseSync\(/.test(code)) return
      if (code.includes(PROD_DIR)) { out.push(`${rel}:${i + 1} 生产路径字面量`); return }
      // 裸 DATA_DIR（从 config 取到的那个）直接当目录用 = 生产兜底；本地变量如 `const DATA_DIR = '/tmp/...'` 不算
      if (/openDb\(\s*DATA_DIR\b/.test(code) && !/const\s+DATA_DIR\s*=\s*'\/tmp/.test(text)) {
        out.push(`${rel}:${i + 1} openDb(DATA_DIR)`)
      }
    })
  }
  return out
}

/** 读取全部测试文件（不含本闸门自己：本文件只写常量与注释，不碰库） */
const loadTests = () => readdirSync(TESTS)
  .filter((f) => f.endsWith('.test.mjs') && f !== 'test-isolation-gate.test.mjs')
  .sort()
  .map((f) => [`tests/${f}`, readFileSync(join(TESTS, f), 'utf8')])

const FILES = loadTests()

test('A `npm test` 必须自带 DY_MEMORY_DIR（D-A 不可回退）', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  const script = String(pkg?.scripts?.test ?? '')
  assert.ok(script.includes('DY_MEMORY_DIR'), `scripts.test 必须显式带 DY_MEMORY_DIR，实际：${script}`)
  assert.ok(script.includes('node --test'), 'scripts.test 仍应是 node --test', script)
  console.log(JSON.stringify({ test: 'test-isolation-gate', rule: 'A', script }))
})

test('B 从 config.js 取 DATA_DIR 的测试必须 fail-closed（无 env ⇒ skip，不许跑）', () => {
  const bad = offendersDataDirImport(FILES)
  assert.deepEqual(bad, [], `这些测试拿了 DATA_DIR 却没有「无 DY_MEMORY_DIR 就 skip」的守卫：${bad.join(', ')}`)
  // 取证：当前是谁、守卫在哪
  const users = FILES.filter(([, text]) => text.split('\n').some((l) => {
    const code = stripComment(l)
    return /from\s+'\.\.\/lib\/config\.js'/.test(code) && /\bDATA_DIR\b/.test(code)
  })).map(([rel]) => rel)
  console.log(JSON.stringify({ test: 'test-isolation-gate', rule: 'B', filesScanned: FILES.length, dataDirUsers: users }))
  assert.ok(FILES.length >= 100, `应扫到全部测试文件（当前 ${FILES.length}），否则规则失效`)
  // 现状：没有任何测试再直接取 DATA_DIR（scale 已改成从 env 取）；规则留给未来新增者
})

test('C openDb / DatabaseSync 的实参不许是生产路径（含裸 DATA_DIR）', () => {
  const bad = offendersProdArg(FILES)
  assert.deepEqual(bad, [], `这些位置把库开在生产路径上：${bad.join(' | ')}`)
  console.log(JSON.stringify({ test: 'test-isolation-gate', rule: 'C', filesScanned: FILES.length }))
})

test('装置自检：三条规则的正/负样本都按预期判定', () => {
  // 规则 B
  const badB = [['tests/x.test.mjs', "import { DATA_DIR } from '../lib/config.js'\nconst { db } = openDb(DATA_DIR)"]]
  const goodB = [['tests/y.test.mjs', "import { DATA_DIR } from '../lib/config.js'\nconst SKIP = !process.env.DY_MEMORY_DIR && '需要 DY_MEMORY_DIR'\ntest('t', { skip: SKIP }, () => {})"]]
  assert.deepEqual(offendersDataDirImport(badB), ['tests/x.test.mjs'], '规则 B 必须抓到「取 DATA_DIR 却无守卫」')
  assert.deepEqual(offendersDataDirImport(goodB), [], '规则 B 不许误伤带 skip 守卫的文件')
  // 规则 C：生产路径字面量 / 裸 DATA_DIR / 正常 /tmp
  const badC = [
    ['tests/a.test.mjs', `const { db } = openDb('${PROD_DIR}')`],
    ['tests/b.test.mjs', 'const { db } = openDb(DATA_DIR)'],
  ]
  const goodC = [
    ['tests/c.test.mjs', "const DATA_DIR = '/tmp/dy-x-' + process.pid\nconst { db } = openDb(DATA_DIR)"],
    ['tests/d.test.mjs', 'const { db } = openDb(join(DIR, \'iso\'))'],
    ['tests/e.test.mjs', `// 生产库 ${PROD_DIR} 不打开`],
  ]
  assert.equal(offendersProdArg(badC).length, 2, '规则 C 必须抓到生产路径字面量与裸 DATA_DIR')
  assert.deepEqual(offendersProdArg(goodC), [], '规则 C 不许误伤 /tmp 常量、join(DIR) 与注释')
  console.log(JSON.stringify({ test: 'test-isolation-gate', rule: 'selfcheck', ok: true }))
})

test('D 运行时腰带（纯谓词，绝不打开任何库）：目录 / 文件 / -wal / 别名 命中，临时目录不命中', async () => {
  // ① Node 内部约定还在吗？—— 这里红＝Node 改了 `NODE_TEST_CONTEXT` 的机制，腰带会静默失效。
  assert.ok(String(process.env.NODE_TEST_CONTEXT ?? '').length > 0,
    'NODE_TEST_CONTEXT 必须非空（node --test 子进程约定）；为空＝Node 改了约定，腰带已静默失效，先修腰带再谈绿')

  // ⚠ 本测试**只用纯谓词**，绝不 `openDb(生产路径)`：腰带一旦失效，`openDb` 会先 mkdir → 开库 → PRAGMA WAL →
  //   DDL/ALTER → 写 meta，然后 assert 才变红 —— 保护生产库的测试自己成了污染源（红队 RT-61 指出，2026-11-29）。
  const { prodHit, assertNotProdUnderTest } = await import('../lib/store/db.js')
  const segs = ['', 'sdcard', 'DSHA', '记忆', '数据']
  const prodDir = segs.join('/')                      // 刻意的「拼」形状：规则 C 抓不到

  // ② 目录级
  assert.equal(prodHit(prodDir), true, '目录级必须命中')
  // ③ 文件级（memory.db / -wal）—— 文件不会「等于」目录，靠 `目录/` 前缀与父目录 inode 命中
  assert.equal(prodHit(prodDir + '/memory.db'), true, 'memory.db 必须命中')
  assert.equal(prodHit(prodDir + '/memory.db-wal'), true, '-wal 必须命中')
  // ④ 别名路径（bind mount：realpath 不归一，靠 dev:ino）—— 别的机器没这个挂载就跳过
  const alias = ['', 'storage', 'emulated', '0', 'DSHA', '记忆', '数据'].join('/')
  if (existsSync(alias)) assert.equal(prodHit(alias), true, `别名路径（bind mount）必须命中：${alias}`)
  // ⑤ 对照：临时目录不许命中（腰带不误伤）
  assert.equal(prodHit(join('/tmp', 'dy-belt-gate-' + process.pid)), false, '临时目录不许命中')
  // ⑥ 抛出入口：`assertNotProdUnderTest` 只做判断 + throw，不创建任何文件
  assert.throws(() => assertNotProdUnderTest(prodDir), /测试试图打开生产库，已拦截/, 'assertNotProdUnderTest 必须抛')

  console.log(JSON.stringify({ test: 'test-isolation-gate', rule: 'D', predicateOnly: true, aliasChecked: existsSync(alias) }))
})

test('E 腰带不漂移：db.js 只引用 NODE_TEST_CONTEXT 一个 env，且两个谓词仍 export', () => {
  // 为什么要有：`env -u NODE_TEST_CONTEXT node --test` 仍会全绿（node --test 自己在子进程里设该变量），
  // 所以规则 D 只能抓「Node 改约定」，抓不到「腰带自己改读别的变量名」。这条读源码断言变量名不漂。
  const src = readFileSync(join(ROOT, 'lib/store/db.js'), 'utf8')
  const names = [...new Set([...src.matchAll(/process\.env\.([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]))].sort()
  assert.deepEqual(names, ['NODE_TEST_CONTEXT'],
    `腰带读的环境变量名必须恰好是 NODE_TEST_CONTEXT（改名＝腰带静默失效，规则 D 也测不到）：${JSON.stringify(names)}`)
  assert.ok(/export\s+function\s+prodHit\s*\(/.test(src), 'db.js 必须 export prodHit（规则 D 靠纯谓词断言）')
  assert.ok(/export\s+function\s+assertNotProdUnderTest\s*\(/.test(src), 'db.js 必须 export assertNotProdUnderTest')
  console.log(JSON.stringify({ test: 'test-isolation-gate', rule: 'E', envNames: names }))
})
