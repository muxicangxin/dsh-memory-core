/**
 * 读取闸门（静态）：`source_session_id` 只溯源、**永不作为授权依据**。
 *
 * 为什么要有这一条：`memories.source_session_id` 的值来自会话 header.id，**可构造**（Host 无签名）。
 * 写入侧已经加了形态轻校验（`lib/store/source-session.js`），但轻校验只防手滑、**不能防伪造**；
 * 真正挡住"拿它当授权依据"的是**读取侧一条都不许读**。这条规则原本靠人工 grep 守，
 * 一忙就会破 —— 所以改成静态闸门测试：**改动必须显式、可审、留痕**。
 *
 * 两层断言：
 *   ① **快照白名单（精确到行内容 hash）**：扫 `lib/**\/*.js` 里所有提到
 *      `source_session_id` / `sourceSessionId` 的行，与钉死的快照**逐条比对**；
 *      多一行红（打印多出来的行）、少一行也红（说明有人静默删掉了写入/DDL，同样要人确认）。
 *   ② **读取判定形状黑名单**：即使某行"看起来像合法写入"，只要它落在
 *      `WHERE` / `SELECT` / `ORDER BY` 等子句里，或与权威判定符号
 *      （`scopeWhere` / `scopeAllows` / `isOwner` / `classifyOwner` / `scopeForSession` / `levelOfRow`）
 *      同行出现，一律红 —— 这类写法就是"用来源字段做判定"的入口。
 *
 * 怎么更新白名单（**必须人来做，不许自动放行**）：
 *   1) 先判断新行属于哪一类：允许的是「DDL / schema 注释 / INSERT 列名与实参 /
 *      normalizeSourceSessionId 相关写入调用 / 告警文案」；凡是**判定**（WHERE、scope、isOwner…）一律不许加。
 *   2) 允许的那一类确认无误后，跑：
 *        D13_SNAPSHOT_PRINT=1 node --test tests/source-session-read-gate.test.mjs
 *      它只**打印**新的 SNAPSHOT 数组、不做断言；把打印结果整段粘回本文件 `SNAPSHOT` 常量。
 *   3) 粘完不带环境变量再跑一次，必须全绿；提交时把"为什么多/少了这条"写进 commit message。
 *   ⚠ 不要为了变绿去改断言、不要加通配、不要用正则模糊匹配同一文件的所有行 —— 那就等于自动放行。
 *
 * @contract plugins/memory §13.4（读取侧禁止清单）— `插件优化/docs/process/contracts/events.md`
 */
import { test } from 'node:test'
import assert from 'node:assert'
import { readdirSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const COLUMN_RE = /source_session_id|sourceSessionId/
const key = (rel, text) => `${rel}:${createHash('sha256').update(text).digest('hex').slice(0, 16)}`

/**
 * 快照白名单（键 = `相对路径:行内容 sha256 前 16 位`，**不含行号** —— 行号会因上下文增删漂移，
 * 噪声大了人就容易盲目重刷，等于放弃审查；重复行按次数算，所以"同一行出现两次"也钉得住）。
 *
 * 20 条全部是写入侧/DDL/注释，2026-11-28 D13 合入后实测采集。
 */
const SNAPSHOT = [
  'lib/extract/pipeline.js:9f1f94e15676eb99',
  'lib/index.js:c6995e7b5d023408',
  'lib/index.js:d25ab624b6504b69',
  'lib/ingest/explicit.js:9f1f94e15676eb99',
  'lib/ingest/p4.js:01a7095b5e7fc134',
  'lib/ingest/p4.js:165b442403fae040',
  'lib/ingest/p4.js:165b442403fae040',
  'lib/ingest/p4.js:c15557d0eb41fd44',
  'lib/ingest/p4.js:f5a6054bfdf636a1',
  'lib/service.js:db11e08bb5b35f3d',
  'lib/store/db.js:6370fc2a6b469db5',
  'lib/store/memories.js:165b442403fae040',
  'lib/store/memories.js:1c889eb4dfa31c4a',
  'lib/store/memories.js:3aba64fab2c5d9b1',
  'lib/store/memories.js:c70f036c79883ca8',
  'lib/store/memories.js:d4cdb4c2d7dccf16',
  'lib/store/person-id.js:1a2d62db13fc4849',
  'lib/store/person-id.js:34babac6137db1c0',
  'lib/store/person-id.js:9eebe82d6aca2460',
  'lib/store/schema.js:1c23fd413362f2ed',
  'lib/store/schema.js:38ec0c8d1badf616',
  'lib/store/source-session.js:2e7168d4a9e2810e',
  'lib/store/source-session.js:60de74dac724463c',
  'lib/store/source-session.js:f752adb62c25548d',
]

/** 读取判定形状：命中即"有人在用来源字段做判断" */
const READ_PATTERNS = [
  { name: 'SQL 子句里出现该列（WHERE / SELECT / HAVING / ORDER BY / GROUP BY）', re: /\b(?:WHERE|SELECT|HAVING|ORDER\s+BY|GROUP\s+BY)\b[^]*?(?:source_session_id|sourceSessionId)/i },
  { name: '与 scopeWhere 同行（scope 过滤读该列）', re: /(?:scopeWhere[^\n]*(?:source_session_id|sourceSessionId))|(?:(?:source_session_id|sourceSessionId)[^\n]*scopeWhere)/ },
  { name: '与 isOwner 同行（身份判定读该列）', re: /(?:isOwner[^\n]*(?:source_session_id|sourceSessionId))|(?:(?:source_session_id|sourceSessionId)[^\n]*isOwner)/ },
  { name: '与权威判定符号同行（scopeAllows / classifyOwner / scopeForSession / levelOfRow / isOwnerCwd）', re: /(?:scopeAllows|classifyOwner|scopeForSession|levelOfRow|isOwnerCwd)[^\n]*(?:source_session_id|sourceSessionId)|(?:source_session_id|sourceSessionId)[^\n]*(?:scopeAllows|classifyOwner|scopeForSession|levelOfRow|isOwnerCwd)/ },
  { name: '与该列的等值/比较判定（= ? / === / !== 且不是 INSERT 列名）', re: /(?:source_session_id|sourceSessionId)\s*(?:===|!==|==|!=)\s*[^=\s]|[^=\s]\s*(?:===|!==|==|!=)\s*(?:source_session_id|sourceSessionId)/ },
]

/** 行内注释剥掉再判形状：注释里写 `WHERE source_session_id` 是在解释规则，不是在执行判定 */
const stripComment = (line) => {
  const s = String(line)
  if (/^\s*(\/\/|\*|\/\*)/.test(s)) return ''          // 整行注释
  return s.replace(/\/\/.*$/, '')                      // 行尾注释
}

const walkLib = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((x) => {
  const p = join(dir, x.name)
  if (x.isDirectory()) return x.name === 'node_modules' ? [] : walkLib(p)
  return x.isFile() && x.name.endsWith('.js') ? [p] : []
})

/** 扫出所有提及该列的行（保留行号与原文，供失败时打印） */
function collect() {
  const hits = []
  for (const file of walkLib(join(ROOT, 'lib')).sort()) {
    const rel = relative(ROOT, file).split('\\').join('/')
    readFileSync(file, 'utf8').split('\n').forEach((text, i) => {
      if (COLUMN_RE.test(text)) hits.push({ rel, lineNo: i + 1, text: text.trim(), key: key(rel, text.trim()) })
    })
  }
  return hits
}

const HITS = collect()

test('闸门①：提及 source_session_id 的行必须与快照白名单逐条相等（多一行/少一行都红）', (t) => {
  // 生成器闸门：只打印、不断言（给人刷新快照用，配合文件头的「怎么更新白名单」）
  if (process.env.D13_SNAPSHOT_PRINT === '1') {
    console.log('\n=== 新的 SNAPSHOT（整段粘回本文件，逐条审查后提交）===')
    console.log(JSON.stringify(HITS.map((x) => x.key).sort(), null, 2))
    console.log('=== 共 ' + HITS.length + ' 条 ===')
    return
  }
  const actual = HITS.map((x) => x.key).sort()
  const expected = [...SNAPSHOT].sort()
  const countOf = (arr) => arr.reduce((m, k) => m.set(k, (m.get(k) ?? 0) + 1), new Map())
  const a = countOf(actual)
  const e = countOf(expected)
  const describe = (k) => {
    const row = HITS.find((x) => x.key === k)
    return row ? `${row.rel}:${row.lineNo}  ${row.text}` : k
  }
  const added = []
  const removed = []
  for (const [k, n] of a) { const d = n - (e.get(k) ?? 0); for (let i = 0; i < d; i++) added.push(k) }
  for (const [k, n] of e) { const d = n - (a.get(k) ?? 0); for (let i = 0; i < d; i++) removed.push(k) }
  const msg = [
    added.length ? '【多出来的行（未见过的改动，先审它是不是读取判定）】\n' + added.map((k) => '  + ' + describe(k)).join('\n') : '',
    removed.length ? '【消失的行（写入/DDL 被静默删掉了？）】\n' + removed.map((k) => '  - ' + describe(k)).join('\n') : '',
    '要更新白名单：见本文件头「怎么更新白名单」（D13_SNAPSHOT_PRINT=1 只打印不断言）。',
  ].filter(Boolean).join('\n')
  assert.deepEqual({ added, removed }, { added: [], removed: [] }, msg)
  t.diagnostic(`lib 下提及该列的行 = ${HITS.length} 条，全部命中快照（0 新增 / 0 消失）`)
  console.log(`[d13-gate] 快照白名单：${HITS.length} 行逐条相等 ✔`)
})

test('闸门②：lib/ 里不存在任何「用该列做判定」的写法（WHERE / scopeWhere / isOwner / 比较）', (t) => {
  const offenders = []
  for (const h of HITS) {
    const code = stripComment(h.text)
    if (!code) continue
    for (const p of READ_PATTERNS) {
      if (p.re.test(code)) offenders.push(`${h.rel}:${h.lineNo}  [${p.name}]\n      ${h.text}`)
    }
  }
  assert.deepEqual(offenders, [], '禁止用 source_session_id 做判定（契约 §13.4）：\n' + offenders.join('\n'))
  t.diagnostic(`读取判定黑名单 ${READ_PATTERNS.length} 条规则 × ${HITS.length} 行 = 0 命中`)
  console.log(`[d13-gate] 读取判定：${READ_PATTERNS.length} 条规则扫 ${HITS.length} 行，0 命中 ✔`)
})

test('装置自检：黑名单能抓到红样例、且不误伤合法写法（否则闸门等于形同虚设）', () => {
  /** 必须被抓到的红样例（每条都对应一种真实可能被写出来的读取判定） */
  const redSamples = [
    "db.prepare('SELECT id FROM memories WHERE source_session_id = ?').all(x)",
    "db.prepare('SELECT source_session_id FROM memories').all()",
    "const w = scopeWhere(scope) + ' AND source_session_id = ?'",
    "if (isOwner && row.sourceSessionId) allow = true",
    "if (scopeAllows(scope, row.source_session_id)) return true",
    "const ok = row.source_session_id === target",
  ]
  /** 必须**不**被抓到的合法写法（现状 20 行里的代表形态） */
  const greenSamples = [
    "  try { db.exec('ALTER TABLE memories ADD COLUMN source_session_id TEXT') } catch {}",
    '     source_session_id TEXT',
    '       scope_type,scope_id,meta,quote,revision,updated_at,valid_from,valid_to,temporal_kind,source_session_id)',
    '      sourceSessionId)',
    '  const srcSid = normalizeSourceSessionId(rec.sourceSessionId)',
    '        sourceSessionId: String(scope?.sessionId ?? header?.id ?? \'\'),',
    '// 注释里解释规则：禁止 WHERE source_session_id = ?（这是说明，不是执行）',
  ]
  for (const s of redSamples) {
    assert.ok(READ_PATTERNS.some((p) => p.re.test(stripComment(s))), `红样例必须被抓到：${s}`)
  }
  for (const s of greenSamples) {
    const code = stripComment(s)
    const hit = READ_PATTERNS.find((p) => p.re.test(code))
    assert.equal(hit, undefined, `合法写法被误伤（${hit?.name}）：${s}`)
  }
  console.log(`[d13-gate] 装置自检：${redSamples.length} 个红样例全抓到、${greenSamples.length} 个合法写法零误伤 ✔`)
})
