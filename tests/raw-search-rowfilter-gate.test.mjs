/**
 * 闸门 A（RT-65 C2 + RT-68 P2-1）：**`raw.search(` 的 `rowFilter` 必须绑定到 `retrievalGate` 的产物**。
 *
 * 为什么要有这一条：
 * - `share.mode='public'` 之后，非 owner 的可见范围是**行级白名单**（她自己的话 / 群聊 / 本房间），
 *   它必须随每次查询一起下沉到 SQL。E3 把四个落点全接上了，但 `dy_memory_recall` 的原句召回
 *   （`raw.search`）**漏传**了 —— 当时不可利用（group 档 `raw=none` 跳过、external 档 `cwd=own`
 *   收窄），可它是「同一类漏法的第 N 个落点」，只要有人把 `raw=none` 改掉就会真漏。
 * - **只有「词在不在」不算数**（RT-68 实测：`rowFilter: null` 能空转通过旧闸门 8/8）。
 *   所以这里的判据是**绑定**：
 *     ① 每个 `…search(` 调用点必须出现 `rowFilter:`；
 *     ② `rowFilter:` 的取值必须形如 `<ident>.rowFilter` / `<ident>.rowFilterM`（**不许字面量**：
 *        `null` / `undefined` / `''` / `'1=1'` / `0` 一律红）；
 *     ③ 那个 `<ident>` 必须在本文件里由 `const <ident> = retrievalGate(` 产出（**不许自拼/别名**）。
 *
 * 红线：**白名单必须为空**。要新增调用点，就在调用点把 `retrievalGate(...).rowFilterM` 传进去，
 * 不要来这里加豁免；真需要豁免 = 需要改契约，先报人。
 *
 * 装置自检（②）：同一套 `scanSource()` 吃**违规片段**必须判红、吃合法片段必须判绿 ——
 * 证明匹配器不是「永远通过」。
 */
import { test } from 'node:test'
import assert from 'node:assert'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

/** 白名单（`相对路径:行号`）：**必须 0 条**，理由见文件头 */
const ALLOWLIST = []

/** 哪些接收者的 `.search(` 算「原句检索」：`raw` / `rawArchive` / `archive` …（按名字收，认不错） */
const CALL_RE = /\b(\w*(?:raw|Raw|archive|Archive)\w*)\.search\s*\(/g
/** gate 变量的唯一合法来源：`const X = retrievalGate(…)` */
const GATE_DEF_RE = /const\s+([A-Za-z_$][\w$]*)\s*=\s*retrievalGate\s*\(/g
/** `rowFilter:` 的合法取值形状：**必须**是 `ident.rowFilter` / `ident.rowFilterM` */
const BOUND_SHAPE_RE = /^([A-Za-z_$][\w$]*)\.rowFilterM?$/

const walkLib = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((x) => {
  const p = join(dir, x.name)
  if (x.isDirectory()) return x.name === 'node_modules' ? [] : walkLib(p)
  return x.isFile() && x.name.endsWith('.js') ? [p] : []
})

const stripComment = (line) => {
  const s = String(line)
  if (/^\s*(\/\/|\*|\/\*)/.test(s)) return ''
  return s.replace(/\/\/.*$/, '')
}

/** 从 `(` 起配平括号，取出整个实参串（跨行调用也能拿全） */
function callArgs(src, openParenIdx) {
  let depth = 0
  let quote = ''
  for (let i = openParenIdx; i < src.length; i += 1) {
    const ch = src[i]
    if (quote) {
      if (ch === '\\') { i += 1; continue }
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue }
    if (ch === '(') depth += 1
    else if (ch === ')') {
      depth -= 1
      if (depth === 0) return src.slice(openParenIdx + 1, i)
    }
  }
  return src.slice(openParenIdx + 1)
}

/** 从一个表达式的起点读到顶层分隔符（`,` / `}` / `)`）为止 */
export function readValue(src, start) {
  let depth = 0
  let quote = ''
  for (let i = start; i < src.length; i += 1) {
    const ch = src[i]
    if (quote) {
      if (ch === '\\') { i += 1; continue }
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue }
    if (ch === '(' || ch === '[' || ch === '{') { depth += 1; continue }
    if (ch === ')' || ch === ']' || ch === '}') {
      if (depth === 0) return src.slice(start, i).trim()
      depth -= 1
      continue
    }
    if (ch === ',' && depth === 0) return src.slice(start, i).trim()
  }
  return src.slice(start).trim()
}

/** 本文件里所有 `const X = retrievalGate(` 的变量名 */
export function gateVarsOf(src) {
  return new Set([...String(src).matchAll(GATE_DEF_RE)].map((m) => m[1]))
}

/**
 * 判一个调用点的实参串：`rowFilter` 是否**绑定**到 gate 产物。
 * @returns {{ok:boolean, reason:string, expr?:string}}
 */
export function checkRowFilterBinding(args, gateVars) {
  const text = String(args)
  const hits = [...text.matchAll(/(?:^|[\s,{])rowFilter\s*:\s*/g)]
  if (!hits.length) return { ok: false, reason: '未传 rowFilter（public 档的行级白名单没进 SQL）' }
  for (const m of hits) {
    const expr = readValue(text, m.index + m[0].length)
    if (!expr) return { ok: false, reason: 'rowFilter: 后面没有值', expr }
    const shape = expr.match(BOUND_SHAPE_RE)
    if (!shape) return { ok: false, reason: `rowFilter 的取值不是 gate 产物（字面量/表达式一律不行）：${expr}`, expr }
    if (!gateVars.has(shape[1])) {
      return { ok: false, reason: `rowFilter 的来源变量 \`${shape[1]}\` 不是本文件 retrievalGate 的产物（未绑定 gate）：${expr}`, expr }
    }
  }
  return { ok: true, reason: '', expr: readValue(text, hits[0].index + hits[0][0].length) }
}

/**
 * 盲区 1（RT-68 第二轮）：**对 gate 产物做赋值/改写**。
 * `rawGate.rowFilterM = null` 这种写法里 `rowFilter: rawGate.rowFilterM` 看起来完全合法，
 * 但值在传之前就被就地改成 null 了 —— 静态「绑定形状」判据看不见这一刀。
 */
const GATE_PROP_WRITE_RE = /\b([A-Za-z_$][\w$]*)\.(rowFilterM?)\s*(?:=(?![=>])|\+=|-=|\*=|\/=|%=|\|\|=|&&=|\?\?=)/g

/** 找出所有「对 gate 产物属性赋值/改写」的位置（ident 必须是 gate 产物才算红） */
export function findGatePropWrites(src, gateVars) {
  const clean = String(src).split('\n').map((l) => stripComment(l)).join('\n')
  const out = []
  for (const m of clean.matchAll(GATE_PROP_WRITE_RE)) {
    if (!gateVars.has(m[1])) continue
    const lineNo = clean.slice(0, m.index).split('\n').length
    const line = clean.split('\n')[lineNo - 1].trim()
    out.push({ lineNo, ident: m[1], prop: m[2], line })
  }
  return out
}

/**
 * 盲区 2（RT-68 第二轮）：**取值变量在赋值之后被重新置空/改写**。
 * `let sid = getSelfId(); sid = ''` ⇒ 传进去的是空串，等于 P1-C 的伪修法，而「非空表达式」判据看不出来。
 *
 * 判据：**语句级赋值**（行首 / `;` / `{` 之后紧跟 `IDENT =`，含 `+=` 这类复合赋值）。
 * 这样能避开两类合法写法：`const|let|var X = …` 的声明、以及**解构/形参默认值** `{ selfId = '' }`。
 * 已知盲区：调用实参里的立即赋值（`f(sid = '')`）、`Object.assign(gate, {…})`、`Reflect.set` 不覆盖（见报告 §8）。
 */
export function findRebinds(src, ident) {
  const clean = String(src).split('\n').map((l) => stripComment(l)).join('\n')
  const esc = String(ident).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`(?:^|[;{])\\s*${esc}\\s*(?:[+\\-*/|&?]{0,2})=(?![=>])`, 'gm')
  const out = []
  for (const m of clean.matchAll(re)) {
    const idx = m.index + m[0].length - m[0].trimStart().length
    const lineNo = clean.slice(0, idx).split('\n').length
    out.push({ lineNo, line: clean.split('\n')[lineNo - 1].trim() })
  }
  return out
}

/** 扫一段源码：返回调用点 + 违规（违规 = 没传 / 传了字面量 / 传了未绑定变量） */
export function scanSource(src, { rel = 'synthetic.js' } = {}) {
  const clean = String(src).split('\n').map((l) => stripComment(l)).join('\n')
  const gateVars = gateVarsOf(clean)
  const calls = []
  for (const m of clean.matchAll(CALL_RE)) {
    const openIdx = m.index + m[0].length - 1
    const args = callArgs(clean, openIdx)
    const lineNo = clean.slice(0, m.index).split('\n').length
    const verdict = checkRowFilterBinding(args, gateVars)
    calls.push({ rel, lineNo, receiver: m[1], args, verdict })
  }
  return { calls, gateVars }
}

test('闸门 A：每个 `raw.search(` 的 rowFilter 都必须绑定到 retrievalGate 产物（白名单 0 条）', (t) => {
  const all = []
  for (const file of walkLib(join(ROOT, 'lib')).sort()) {
    const rel = relative(ROOT, file).split('\\').join('/')
    all.push(...scanSource(readFileSync(file, 'utf8'), { rel }).calls)
  }
  assert.ok(all.length >= 2, `原句检索调用点应至少 2 个（quote_search + recall），实际 ${all.length} —— 扫描器可能失效了`)
  // 盲区 1/2：gate 产物被就地改写、或取值变量被重新置空 —— 形状判据看不见，必须单独扫
  const rewrites = []
  for (const file of walkLib(join(ROOT, 'lib')).sort()) {
    const rel = relative(ROOT, file).split('\\').join('/')
    const src = readFileSync(file, 'utf8')
    const gv = gateVarsOf(src)
    for (const hit of findGatePropWrites(src, gv)) rewrites.push(`${rel}:${hit.lineNo}  ${hit.ident}.${hit.prop} 被改写 —— ${hit.line}`)
    for (const ident of gv) {
      for (const hit of findRebinds(src, ident)) rewrites.push(`${rel}:${hit.lineNo}  gate 变量 \`${ident}\` 被重新赋值 —— ${hit.line}`)
    }
  }
  const allowed = new Set(ALLOWLIST)
  const violations = all
    .filter((c) => !c.verdict.ok)
    .filter((c) => !allowed.has(`${c.rel}:${c.lineNo}`))
    .map((c) => `${c.rel}:${c.lineNo}  ${c.receiver}.search(…) —— ${c.verdict.reason}`)
  assert.deepEqual(violations, [], `每个原句检索调用点都必须把 gate 产物传下去，违规 ${violations.length} 处；白名单必须为 0 条`)
  assert.deepEqual(rewrites, [], `gate 产物不许就地改写成空值、gate 变量不许二次赋值：\n${rewrites.join('\n')}`)
  t.diagnostic(`原句检索调用点 = ${all.length}；rowFilter 全部绑定 gate 产物 ${all.map((c) => c.verdict.expr).join(' | ')}；改写/重绑 ${rewrites.length}；白名单 ${ALLOWLIST.length} 条`)
  console.log(`[p1d-gateA] raw.search 调用点 ${all.length} 个，rowFilter 绑定 ${all.map((c) => c.verdict.expr).join(' / ')}（白名单 ${ALLOWLIST.length}）✔`)
})

// ── ② 装置自检：违规片段必须判红、合法片段必须判绿（证明匹配器不是永远通过）────────
const WITH_GATE = "const gate = retrievalGate(scope, { ownerDirs: ownerOnlyDirs(), mode: SHARE.mode })\n"

test('装置自检①：字面量 rowFilter 一律判红（null / undefined / \'\' / 1=1 / 未绑定变量 / 漏传）', () => {
  const red = [
    `${WITH_GATE}const rows = raw.search(q, { limit: 3, channel: 'qq', rowFilter: null })`,
    `${WITH_GATE}const rows = raw.search(q, { limit: 3, rowFilter: undefined })`,
    `${WITH_GATE}const rows = raw.search(q, { limit: 3, rowFilter: '' })`,
    `${WITH_GATE}const rows = raw.search(q, { limit: 3, rowFilter: '1=1' })`,
    // 「看起来像绑定」但变量不是 retrievalGate 的产物 ⇒ 仍然红
    `${WITH_GATE}const rows = raw.search(q, { limit: 3, rowFilter: gateX.rowFilterM })`,
    // E3 之前的老写法：压根没传
    "const rows = raw.search(q, { limit: 3, channel: 'qq', cwd: '' })",
  ]
  for (const src of red) {
    const { calls } = scanSource(src)
    assert.equal(calls.length, 1, `红样例必须被识别为一个调用点：${JSON.stringify(src)}`)
    assert.equal(calls[0].verdict.ok, false, `红样例必须判红：${JSON.stringify(src)}（verdict=${JSON.stringify(calls[0].verdict)}）`)
  }
  console.log(`[p1d-gateA] 装置自检①：${red.length} 个红样例全部判红 ✔`)
})

test('装置自检②：合法绑定不误伤（gate.rowFilter / gate.rowFilterM）', () => {
  const green = [
    `${WITH_GATE}const rows = raw.search(q, { limit: 3, rowFilter: gate.rowFilterM })`,
    `${WITH_GATE}quotes = raw.search(q, {\n  limit: cfg.rawTopN ?? 3,\n  cwd: '',\n  rowFilter: gate.rowFilter,\n})`,
    "const rawGate = retrievalGate(scope, { ownerDirs: ownerOnlyDirs(), mode: SHARE.mode })\n" +
      "quotes = raw.search(q, { limit: 3, rowFilter: rawGate.rowFilterM })",
    // 注释里的老例子 / String#search 不算调用点
    "// 旧写法：raw.search(q, { limit: 3 }) 未传 rowFilter（注释里的例子不算调用）",
    "const start = s.search(/【(私聊|群聊)】/)",
  ]
  for (const src of green) {
    const { calls } = scanSource(src)
    if (calls.length === 0) continue
    assert.ok(calls.every((c) => c.verdict.ok), `合法写法被误伤：${JSON.stringify(src)}（verdict=${JSON.stringify(calls.map((c) => c.verdict))}）`)
  }
  console.log(`[p1d-gateA] 装置自检②：${green.length} 个合法写法零误伤 ✔`)
})

test('装置自检③（盲区 1）：把 gate 产物就地改写成 null / 空串 / undefined 一律判红；正常读取不误伤', () => {
  const base = `${WITH_GATE}const rows = raw.search(q, { limit: 3, rowFilter: gate.rowFilterM })\n`
  const red = [
    `${base}gate.rowFilterM = null\n`,
    `${base}gate.rowFilterM = ''\n`,
    `${base}gate.rowFilter = undefined\n`,
    `${base}gate.rowFilterM ??= null\n`,
    `${base}gate.rowFilterM ||= ''\n`,
  ]
  for (const src of red) {
    const gv = gateVarsOf(src)
    const hits = findGatePropWrites(src, gv)
    assert.ok(hits.length >= 1, `改写样例必须判红：${JSON.stringify(src)}`)
  }
  const green = [
    `${base}`,
    `${base}const x = gate.rowFilterM\n`,             // 读出来赋给别的变量：合法
    `${base}if (gate.rowFilterM === null) {}\n`,       // 比较：合法（=== 不是赋值）
    `${base}const y = gate.rowFilterM !== null\n`,
    `${base}other.rowFilterM = null\n`,                // 不是 gate 产物：不管
  ]
  for (const src of green) {
    const gv = gateVarsOf(src)
    assert.deepEqual(findGatePropWrites(src, gv), [], `合法写法被误伤：${JSON.stringify(src)}`)
  }
  console.log(`[p1d-gateA] 装置自检③：${red.length} 个改写红样例全判红、${green.length} 个合法写法零误伤 ✔`)
})

test('装置自检④（盲区 2）：gate 变量二次赋值（= null / = \'\' / = undefined）判红；声明与读取不误伤', () => {
  const red = [
    `${WITH_GATE}gate = null\nconst rows = raw.search(q, { rowFilter: gate.rowFilterM })\n`,
    `${WITH_GATE}gate = ''\nconst rows = raw.search(q, { rowFilter: gate.rowFilterM })\n`,
    `${WITH_GATE}gate = undefined\nconst rows = raw.search(q, { rowFilter: gate.rowFilterM })\n`,
  ]
  for (const src of red) {
    assert.ok(findRebinds(src, 'gate').length >= 1, `重绑样例必须判红：${JSON.stringify(src)}`)
  }
  const green = [
    `${WITH_GATE}const rows = raw.search(q, { rowFilter: gate.rowFilterM })\n`,
    `${WITH_GATE}if (gate === null) {}\n`,
    `${WITH_GATE}const g2 = gate\n`,
  ]
  for (const src of green) {
    assert.deepEqual(findRebinds(src, 'gate'), [], `合法写法被误伤：${JSON.stringify(src)}`)
  }
  console.log(`[p1d-gateA] 装置自检④：${red.length} 个重绑红样例全判红、${green.length} 个合法写法零误伤 ✔`)
})
