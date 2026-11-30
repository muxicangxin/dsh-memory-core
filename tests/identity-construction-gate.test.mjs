/**
 * 身份构造闸门（静态）：`lib/**` 里**不许再自拼** `person:contact:*`。
 *
 * 为什么要有这一条：身份的拼法/白名单/归一只有一份真源（`lib/store/person-id.js`）。
 * D15/D16 已经把 `archive.js` 的三处、`owner-person.js` 的邮箱身份都收敛过去了；但只要有人
 * 再写一句 `` `person:contact:qq:${id}` ``，就会**悄悄**造出第二种拼法（D15 之前正是这么漂的：
 * `lib/person/id.js` 产 `contact:mail:`、白名单认 `contact:email:`，读侧得写翻译）。
 * 所以把它钉成静态闸门：**多一处即红并打印 `文件:行号 原文`**。
 *
 * 什么算「自拼」（只认这三种，避免误伤文档/正则）：
 *   ① 模板插值：`person:contact:` 后面同一行出现 `${`
 *   ② 右拼：一个含 `person:contact:` 的字面量后面紧跟 `+`
 *   ③ 左拼：`+` 后面紧跟一个含 `person:contact:` 的字面量
 * 注释（整行 `//` `*` `/*`）与行尾注释先剥掉再判 —— 注释里写例子不算构造。
 *
 * 唯一豁免：`lib/store/person-id.js`（**它就是**唯一真源，构造器本身必须写这个字面量）。
 *
 * 怎么更新白名单（必须人来做，不许自动放行）：
 *   1) 先判断新命中是不是「真的在构造身份」：是 ⇒ 改成调 `buildContactPersonId()`，不要加白名单；
 *      只有极特殊（例如新增第二种合法拼法，需要改契约）才允许进白名单。
 *   2) 确认后跑 `D16_IDENTITY_GATE_PRINT=1 node --test tests/identity-construction-gate.test.mjs`
 *      它只**打印**新的 SNAPSHOT 数组、不做断言；把打印结果整段粘回本文件 `SNAPSHOT`。
 *   3) 粘完不带环境变量再跑一次，必须全绿；提交时把「为什么多这一条」写进 commit message。
 *
 * @contract plugins/memory §14.9.1（所有身份构造只走构造器）
 */
import { test } from 'node:test'
import assert from 'node:assert'
import { readdirSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
/** 唯一真源：构造器本身必须写这个字面量 */
const ALLOW_FILE = 'lib/store/person-id.js'

/** 「自拼」的三种形状（严格到不会误伤文档字符串 / 正则 / 变量名） */
const BUILD_PATTERNS = [
  /\bperson:contact:[^`\n]*\$\{/,                    // ① 模板插值：`person:contact:qq:${id}`
  /[`'"][^`'"\n]*person:contact:[^`'"\n]*[`'"]\s*\+/, // ② 右拼：'person:contact:xx' + k
  /\+\s*[`'"][^`'"\n]*person:contact:/,              // ③ 左拼：k + 'person:contact:xx'
]

/** 剥掉注释：整行注释直接空；行尾 `//` 也剥掉（字符串里的 `//` 极少且不影响本规则） */
const stripComment = (line) => {
  const s = String(line)
  if (/^\s*(\/\/|\*|\/\*)/.test(s)) return ''
  return s.replace(/\/\/.*$/, '')
}

const walkLib = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((x) => {
  const p = join(dir, x.name)
  if (x.isDirectory()) return x.name === 'node_modules' ? [] : walkLib(p)
  return x.isFile() && x.name.endsWith('.js') ? [p] : []
})

const key = (rel, text) => `${rel}:${createHash('sha256').update(text).digest('hex').slice(0, 16)}`

function collect() {
  const hits = []
  for (const file of walkLib(join(ROOT, 'lib')).sort()) {
    const rel = relative(ROOT, file).split('\\').join('/')
    if (rel === ALLOW_FILE) continue                    // 唯一真源豁免
    readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
      const code = stripComment(line)
      if (!code) return
      if (!code.includes('person:contact:')) return
      if (!BUILD_PATTERNS.some((re) => re.test(code))) return
      hits.push({ rel, lineNo: i + 1, text: line.trim(), key: key(rel, line.trim()) })
    })
  }
  return hits
}

/**
 * 白名单（键 = `相对路径:行内容 sha256 前 16 位`，不含行号）。
 * 当前 **0 条**：D16 之后 `lib/` 里除了唯一真源，没有任何地方自拼 `person:contact:`。
 * 加条目之前请先读文件头「怎么更新白名单」——默认答案是「改成调构造器」，不是加白名单。
 */
const SNAPSHOT = []

test('闸门：`lib/**` 除唯一真源外不许自拼 person:contact:*（多一处即红）', (t) => {
  const hits = collect()
  if (process.env.D16_IDENTITY_GATE_PRINT === '1') {
    console.log('\n=== 新的 SNAPSHOT（整段粘回本文件，逐条审查后提交）===')
    console.log(JSON.stringify(hits.map((x) => x.key).sort(), null, 2))
    console.log('=== 共 ' + hits.length + ' 处 ===')
    return
  }
  const actual = hits.map((x) => x.key).sort()
  const expected = [...SNAPSHOT].sort()
  const countOf = (arr) => arr.reduce((m, k) => m.set(k, (m.get(k) ?? 0) + 1), new Map())
  const a = countOf(actual)
  const e = countOf(expected)
  const describe = (k) => {
    const row = hits.find((x) => x.key === k)
    return row ? `${row.rel}:${row.lineNo}  ${row.text}` : k
  }
  const added = []
  const removed = []
  for (const [k, n] of a) { const d = n - (e.get(k) ?? 0); for (let i = 0; i < d; i++) added.push(k) }
  for (const [k, n] of e) { const d = n - (a.get(k) ?? 0); for (let i = 0; i < d; i++) removed.push(k) }
  const msg = [
    added.length ? '【多出来的自拼身份（改成调 buildContactPersonId()，别加白名单）】\n' + added.map((k) => '  + ' + describe(k)).join('\n') : '',
    removed.length ? '【消失的白名单条目】\n' + removed.map((k) => '  - ' + describe(k)).join('\n') : '',
    '要更新白名单：见本文件头「怎么更新白名单」（D16_IDENTITY_GATE_PRINT=1 只打印不断言）。',
  ].filter(Boolean).join('\n')
  assert.deepEqual({ added, removed }, { added: [], removed: [] }, msg)
  t.diagnostic(`lib 下自拼 person:contact: 的位置 = ${hits.length}（白名单 ${SNAPSHOT.length}）`)
  console.log(`[d16-gate] 身份构造：唯一真源以外 0 处自拼 ✔`)
})

test('装置自检：三种「自拼」都能抓到，且不误伤文档/正则/变量名', () => {
  const red = [
    'return `person:contact:qq:${qq}`',
    "return 'person:contact:email:' + addr",
    'out.push("person:contact:qq:group:" + gid)',
  ]
  const green = [
    "description: '按身份收窄。形如 `person:owner` / `person:contact:qq:<号>` / `self:<uuid>`；'",
    'const GROUP_PERSON_RE = /^person:contact:qq:group:(\\d+)$/',
    '// 注释里写例子：`person:contact:qq:${id}` 不许再出现',
    '  const pid = buildContactPersonId({ channel: \'qq\', contactId: qq })',
  ]
  for (const s of red) assert.ok(BUILD_PATTERNS.some((re) => re.test(stripComment(s))), `红样例必须被抓到：${s}`)
  for (const s of green) assert.ok(!BUILD_PATTERNS.some((re) => re.test(stripComment(s))), `合法写法被误伤：${s}`)
  console.log(`[d16-gate] 装置自检：${red.length} 个红样例全抓到、${green.length} 个合法写法零误伤 ✔`)
})
