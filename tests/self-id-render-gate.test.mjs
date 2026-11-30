/**
 * 闸门 B（P1-C 教训的静态化）：**她自己的渲染函数，签名里必须有 `selfId`，且每个调用点都必须传**。
 *
 * 为什么要有这一条（pitfalls §0.7）：
 * - P1-A″ 第一轮「只补调用点传参、函数签名里没有 selfId」⇒ 传进去被静默丢弃、输出逐字节不变（伪修法）；
 * - P1-C 反过来「只改签名、调用点没改」⇒ 四处只改一处。两种都靠人眼看不出来，只能静态钉。
 * 所以本闸门钉三件事，缺一条就红：
 *   ① **签名**：下面 FUNCS 里每个函数（含模块内的 `formatRow` / `hitWindow`）形参表里必须有 `selfId`；
 *   ② **接线**：`lib/**` 里这些函数的**每个**调用点都必须出现 `selfId`（白名单 0 条）；
 *   ③ **落点**：她自己的标签只能经 `selfFirstPersonLabel()`（唯一真源 `lib/roles.js`）产出 ——
 *      6 个渲染落点里现在共 5 次调用，少一次就说明有人改回 `roleDisplay()` 直出。
 *
 * 白名单**必须 0 条**：要豁免 = 改口径，先报人。
 */
import { test } from 'node:test'
import assert from 'node:assert'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

/** 白名单：**必须 0 条**（`相对路径:函数名`） */
const SIGNATURE_ALLOWLIST = []
const CALLSITE_ALLOWLIST = []

/**
 * 必须 selfId-aware 的函数：`文件` → `函数名`。
 * `buildThoughtsBlock` 现在 `lib/` 里没有调用点（导出给外部/测试用），所以它的 ②「接线」是空集，
 * 但 ①「签名」照样要查 —— 将来谁接它就必须传（届时 ② 自动生效）。
 */
const FUNCS = {
  'lib/inject/quotes.js': ['buildQuotesBlock'],
  'lib/inject/context-blocks.js': ['buildThoughtsBlock', 'buildProvenanceBlock'],
  'lib/archive/tools.js': ['speakerLabel', 'readArchive', 'searchArchive', 'formatRow', 'hitWindow'],
  'lib/consolidate/daily.js': ['buildDigestText', 'dailyConsolidate'],
}

/** 她自己的标签的唯一出处；`lib/**` 里这些落点必须调它（次数少了 = 有人改回 roleDisplay 直出） */
const LABEL_FN = 'selfFirstPersonLabel'
/** 期望调用次数（quotes 1 + context-blocks 3（想 1 + 出路上下文 2）+ tools 1）= 5 */
const EXPECTED_LABEL_CALLS = 5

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

/** 从 `(` 起配平，取整段实参（支持解构/跨行） */
function parenBody(src, openIdx) {
  let depth = 0
  for (let i = openIdx; i < src.length; i += 1) {
    const ch = src[i]
    if (ch === '(') depth += 1
    else if (ch === ')') {
      depth -= 1
      if (depth === 0) return { body: src.slice(openIdx + 1, i), end: i }
    }
  }
  return { body: src.slice(openIdx + 1), end: src.length }
}

/** 取某个函数定义的形参串（`function name(` 之后的括号内容） */
export function signatureOf(src, name) {
  const re = new RegExp(`\\bfunction\\s+${name}\\s*\\(`)
  const m = src.match(re)
  if (!m) return null
  const openIdx = m.index + m[0].length - 1
  return parenBody(src, openIdx).body
}

/** 收集 `name(` 的**调用点**（排除定义处 `function name(`），返回实参串数组 */
export function callSitesOf(src, name) {
  const clean = src.split('\n').map((l) => stripComment(l)).join('\n')
  const out = []
  const re = new RegExp(`(^|[^\\w.$])${name}\\s*\\(`, 'g')
  for (const m of clean.matchAll(re)) {
    // 定义处不许算调用点：`function name(` / `export function name(` / `async function name(`
    const before = clean.slice(Math.max(0, m.index - 24), m.index)
    if (/\bfunction\s*$/.test(before)) continue
    const openIdx = m.index + m[0].length - 1
    out.push({
      args: parenBody(clean, openIdx).body,
      lineNo: clean.slice(0, m.index).split('\n').length,
    })
  }
  return out
}

const libFiles = () => walkLib(join(ROOT, 'lib')).sort().map((file) => ({
  rel: relative(ROOT, file).split('\\').join('/'),
  src: readFileSync(file, 'utf8'),
}))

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

/** 空字面量：等于「没传」（RT-68 P2-2：`selfId: ''` 曾空转通过旧闸门） */
const EMPTY_LITERAL_RE = /^(?:''|""|``|````|undefined|null|void\s+0|0)$/

/**
 * 判一个调用点的实参串是否传了**非空**的 selfId：
 * - `selfId` 必须出现（简写 `{ selfId }`、位置参数 `f(r, t, selfId)`、`selfId: <表达式>` 都算）；
 * - `selfId: <值>` 的 `<值>` **不许是空字面量**（`''` / `""` / `undefined` / `null` / `void 0`）；
 * - 额外返回取值用到的**裸标识符**（给下面「不许二次置空」那条用）。
 * @returns {{ok:boolean, problems:string[], vars:string[]}}
 */
export function checkSelfIdArg(args) {
  const text = String(args)
  const problems = []
  const keyed = [...text.matchAll(/(?:^|[\s,{(])selfId\s*:\s*/g)]
  for (const m of keyed) {
    const expr = readValue(text, m.index + m[0].length)
    if (!expr) problems.push('selfId: 后面没有值')
    else if (EMPTY_LITERAL_RE.test(expr)) problems.push(`selfId: ${expr} —— 空字面量，等于没传`)
  }
  const bare = /(?:^|[^\w$.])selfId\b(?!\s*:)/.test(text)
  if (!keyed.length && !bare) problems.push('实参里根本没有 selfId')
  const vars = new Set()
  for (const m of keyed) {
    const expr = readValue(text, m.index + m[0].length)
    if (/^[A-Za-z_$][\w$]*$/.test(expr)) vars.add(expr)
  }
  if (!keyed.length && bare) vars.add('selfId')
  return { ok: problems.length === 0, problems, vars: [...vars] }
}

/**
 * 盲区 2（RT-68 第二轮）：**取值变量在赋值之后被重新置空/改写**。
 * `let sid = getSelfId(); sid = ''` ⇒ 传进去的是空串，等于 P1-C 的伪修法，而「非空表达式」判据看不出来。
 *
 * 判据：**语句级赋值**（行首 / `;` / `{` 之后紧跟 `IDENT =`，含复合赋值），且**不在函数形参表内**
 * —— 后者是为了避开合法的解构默认值 `{ selfId = '' }`（它长得就像赋值）。
 * 已知盲区（报告 §8 明写）：调用实参里的立即赋值 `f(sid = '')`、`Object.assign(x, {…})`、`Reflect.set`、
 * 箭头函数的解构参数（本项目 0 处）。
 */
export function findRebinds(src, ident) {
  const clean = String(src).split('\n').map((l) => stripComment(l)).join('\n')
  const esc = String(ident).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const spans = []
  for (const m of clean.matchAll(/\bfunction\s*[\w$]*\s*\(/g)) {
    const open = m.index + m[0].length - 1
    spans.push([m.index, parenBody(clean, open).end])
  }
  const inSpan = (i) => spans.some(([a, b]) => i >= a && i <= b)
  const re = new RegExp(`(?:^|[;{])\\s*${esc}\\s*(?:[+\\-*/|&?]{0,2})=(?![=>])`, 'gm')
  const out = []
  for (const m of clean.matchAll(re)) {
    if (inSpan(m.index)) continue
    const idx = m.index + (m[0].length - m[0].trimStart().length)
    const lineNo = clean.slice(0, idx).split('\n').length
    out.push({ lineNo, line: clean.split('\n')[lineNo - 1].trim() })
  }
  return out
}

test('闸门 B①：8 个渲染/日结函数的签名里必须有 selfId', (t) => {
  const missing = []
  let checked = 0
  for (const [rel, names] of Object.entries(FUNCS)) {
    const src = readFileSync(join(ROOT, rel), 'utf8')
    for (const name of names) {
      if (SIGNATURE_ALLOWLIST.includes(`${rel}:${name}`)) continue
      checked += 1
      const sig = signatureOf(src, name)
      if (sig === null) { missing.push(`${rel}:${name} —— 函数定义都没找到（改名/删了？闸门要跟着改）`); continue }
      if (!/\bselfId\b/.test(sig)) missing.push(`${rel}:${name}(${sig.replace(/\s+/g, ' ').slice(0, 90)}) —— 形参里没有 selfId`)
    }
  }
  assert.deepEqual(missing, [], `这些函数必须接收 selfId（否则传进去会被静默丢弃）：\n${missing.join('\n')}`)
  t.diagnostic(`签名检查 ${checked} 个函数，全部带 selfId；白名单 ${SIGNATURE_ALLOWLIST.length} 条`)
  console.log(`[p1d-gateB] 签名：${checked} 个函数全部带 selfId，白名单 ${SIGNATURE_ALLOWLIST.length} ✔`)
})

test('闸门 B②：每个调用点必须传**非空**的 selfId（只改签名 / 传空字面量 ⇒ 红）', (t) => {
  const files = libFiles()
  const bad = []
  let calls = 0
  for (const [rel, names] of Object.entries(FUNCS)) {
    for (const name of names) {
      for (const { rel: where, src } of files) {
        for (const site of callSitesOf(src, name)) {
          // 定义处不算调用点：`function name(` 会被上面前缀排除，这里再兜一层
          if (new RegExp(`function\\s+${name}\\s*$`).test(src.slice(0, src.indexOf('(')))) continue
          calls += 1
          const verdict = checkSelfIdArg(site.args)
          // 取值变量二次置空（`let sid = …; sid = ''`）也算没传 —— 非空判据看不见这一刀
          for (const v of verdict.vars) {
            for (const hit of findRebinds(src, v)) {
              verdict.ok = false
              verdict.problems.push(`取值变量 ${v} 在 :${hit.lineNo} 被重新赋值 —— ${hit.line}`)
            }
          }
          if (verdict.ok) continue
          if (CALLSITE_ALLOWLIST.includes(`${where}:${name}`)) continue
          bad.push(`${where}:${site.lineNo}  ${name}(…${site.args.replace(/\s+/g, ' ').slice(0, 70)}…) —— ${verdict.problems.join('；')}`)
        }
      }
    }
  }
  assert.ok(calls >= 8, `调用点总数应 ≥8（现 ${calls}）—— 扫描器可能失效了，别让闸门空转`)
  assert.deepEqual(bad, [], `这些调用点没把**非空**的 selfId 传下去：\n${bad.join('\n')}`)
  t.diagnostic(`调用点检查 ${calls} 处，全部传了非空 selfId；白名单 ${CALLSITE_ALLOWLIST.length} 条`)
  console.log(`[p1d-gateB] 接线：${calls} 个调用点全部传非空 selfId，白名单 ${CALLSITE_ALLOWLIST.length} ✔`)
})

test('装置自检：`selfId: \'\'` / `undefined` / `null` / 漏传 全判红；简写与函数调用不误伤', () => {
  const red = [
    'buildProvenanceBlock(db, { cwd, hits, selfId: \'\' })',
    'buildProvenanceBlock(db, { cwd, hits, selfId: undefined })',
    'buildProvenanceBlock(db, { cwd, hits, selfId: null })',
    'buildProvenanceBlock(db, { cwd, hits })',
  ]
  for (const src of red) {
    const site = callSitesOf(src, 'buildProvenanceBlock')[0]
    assert.ok(site, `红样例必须被识别为调用点：${src}`)
    assert.equal(checkSelfIdArg(site.args).ok, false, `红样例必须判红：${src}（verdict=${JSON.stringify(checkSelfIdArg(site.args))}）`)
  }
  const green = [
    'buildProvenanceBlock(db, { cwd, hits, selfId })',
    'buildProvenanceBlock(db, { cwd, hits, selfId: getSelfId() })',
    'formatRow(r, cleanOut(r.role, r.raw_text), selfId)',
    'dailyConsolidate({ db, ctx, cfg, now, selfId: sid })',
  ]
  for (const src of green) {
    const name = src.match(/^(\w+)\(/)[1]
    const site = callSitesOf(src, name)[0]
    assert.ok(site, `绿样例必须被识别为调用点：${src}`)
    assert.equal(checkSelfIdArg(site.args).ok, true, `绿样例被误伤：${src}（verdict=${JSON.stringify(checkSelfIdArg(site.args))}）`)
  }
  console.log(`[p1d-gateB] 装置自检：${red.length} 个红样例全判红、${green.length} 个绿样例零误伤 ✔`)
})

test('闸门 B③：她自己的标签只能经 selfFirstPersonLabel 产出（改回 roleDisplay 直出 ⇒ 红）', (t) => {
  let total = 0
  const perFile = {}
  for (const { rel, src } of libFiles()) {
    const clean = src.split('\n').map((l) => stripComment(l)).join('\n')
    // 定义处（`function selfFirstPersonLabel(` / `export function selfFirstPersonLabel(`）不算落点
    const n = [...clean.matchAll(new RegExp(`\\b${LABEL_FN}\\s*\\(`, 'g'))]
      .filter((m) => !/function\s+$/.test(clean.slice(Math.max(0, m.index - 12), m.index))).length
    if (n) perFile[rel] = n
    total += n
  }
  assert.ok(total > 0, `${LABEL_FN} 一次都没被调用 —— 说明落点全被改回 roleDisplay 直出了`)
  assert.equal(total, EXPECTED_LABEL_CALLS, `落点数必须是 ${EXPECTED_LABEL_CALLS} 个，实际 ${total}（分布 ${JSON.stringify(perFile)}）`)
  t.diagnostic(`${LABEL_FN} 调用 = ${total}（${JSON.stringify(perFile)}）`)
  console.log(`[p1d-gateB] 落点：${LABEL_FN} 共 ${total} 处 ${JSON.stringify(perFile)} ✔`)
})

test('装置自检：签名缺 selfId / 调用点漏传 都能被抓到，且不误伤', () => {
  const sigBad = 'function buildQuotesBlock(db, { cwd, hits = [] } = {}) {'
  const sigGood = "function buildQuotesBlock(db, { cwd, hits = [], selfId = '' } = {}) {"
  assert.equal(/\bselfId\b/.test(signatureOf(sigBad, 'buildQuotesBlock')), false, '缺 selfId 的签名必须判红')
  assert.equal(/\bselfId\b/.test(signatureOf(sigGood, 'buildQuotesBlock')), true, '带 selfId 的签名不许误伤')

  const callBad = 'const q = buildQuotesBlock(db, { cwd, hits })\n'
  const callGood = 'const q = buildQuotesBlock(db, { cwd, hits, selfId: getSelfId() })\n'
  const siteBad = callSitesOf(callBad, 'buildQuotesBlock')
  const siteGood = callSitesOf(callGood, 'buildQuotesBlock')
  assert.equal(siteBad.length, 1, '漏传样例必须被识别成 1 个调用点')
  assert.equal(/\bselfId\b/.test(siteBad[0].args), false, '漏传 selfId 的调用点必须判红')
  assert.equal(/\bselfId\b/.test(siteGood[0].args), true, '传了 selfId 的调用点不许误伤')
  console.log('[p1d-gateB] 装置自检：签名 × 调用点 2×2 全对 ✔')
})

test('装置自检⑤（盲区 2）：`let sid = getSelfId(); sid = ""` / `sid = null` / `sid = undefined` 判红；声明与参数不误伤', () => {
  const mk = (body) => `/* eslint-disable */\n${body}\nbuildQuotesBlock(db, { cwd, hits, selfId: sid })\n`
  const red = [
    mk("let sid = getSelfId()\nsid = ''"),
    mk('let sid = getSelfId()\nsid = null'),
    mk('let sid = getSelfId()\nsid = undefined'),
  ]
  for (const src of red) {
    const site = callSitesOf(src, 'buildQuotesBlock')[0]
    const verdict = checkSelfIdArg(site.args)
    assert.deepEqual(verdict.vars, ['sid'], '取值变量必须被识别出来：' + JSON.stringify(src))
    assert.ok(findRebinds(src, 'sid').length >= 1, '重绑样例必须判红：' + JSON.stringify(src))
  }
  const green = [
    mk('const sid = getSelfId()'),
    mk('let sid = getSelfId()\nif (sid === null) {}'),          // 比较不是赋值
    mk('const sid = getSelfId()\nconst sid2 = sid'),
  ]
  for (const src of green) {
    assert.deepEqual(findRebinds(src, 'sid'), [], '合法写法被误伤：' + JSON.stringify(src))
  }
  console.log(`[p1d-gateB] 装置自检⑤：${red.length} 个重绑红样例全判红、${green.length} 个合法写法零误伤 ✔`)
})
