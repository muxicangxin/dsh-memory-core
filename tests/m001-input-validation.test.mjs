/**
 * M-001 规格测试：31 个 dy_memory_* 工具「非法入参必须被兜住」的回归矩阵
 *
 * 来源：需求核对件 §3.5 的非法输入词表与 AC-1 ~ AC-6（本文件从规格独立编写，
 * 不参考实现细节；只 import 被测模块 ../lib/index.js）。
 *
 * 判据（每一条非法用例都按这三层判）：
 *   AC-1  execute 必须 resolve（不 reject / 不 throw），外层返回对象 ok === false
 *   AC-2  detail 解析出的内层对象里 message 或 error 至少一个为非空字符串，且 detail 不含堆栈（"\n    at "）
 *   AC-3  写类工具（14 个，见 WRITE_TOOLS）收到非法参数后零写入：
 *         memories / rules / memory_pins / projects / decisions / contacts 行数一致，
 *         事实卡.md 不存在或 sha256 不变
 *   AC-6  只写 process.env.DY_MEMORY_DIR = /tmp/m001-validate-<pid>，测试结束清理；
 *         不读写生产数据目录。
 *
 * 用例矩阵（逐工具：工具名 → 适用非法类 → 参数样例；P1 对全部 31 个工具都适用）
 *
 *   | # | 工具 | 用例类与参数样例 | 用例数 |
 *   | 01 | dy_memory_consolidate | P1 undefined；P4 {mode:'乱写'}；P3 {mode:123} | 3 |
 *   | 02 | dy_memory_stats | P1 null；P1 'abc'；P1 undefined（声明无参数，按词表只有 P1 适用） | 3 |
 *   | 03 | dy_memory_shortterm | P1 'abc'；P3 {limit:'x'} | 2 |
 *   | 04 | dy_memory_pin | P1 undefined；P2 {}；P3 {action:'done',id:'abc'}；P4 {action:'乱写'}；P5 {action:'add',text:'   '} | 5 |
 *   | 05 | dy_memory_add | P1 null；P2 {}；P3 {text:123}；P4 {text:'x',kind:'乱写'}；P5 {text:'   '} | 5 |
 *   | 06 | dy_memory_rule_add | P1 'abc'；P2 {}；P3 {text:'规则',priority:'x'}；P5 {text:''} | 4 |
 *   | 07 | dy_memory_rule_revoke | P1 undefined；P2 {}；P3 {id:'abc'} | 3 |
 *   | 08 | dy_memory_rules_list | P1 null；P3 {all:'x'} | 2 |
 *   | 09 | dy_memory_quote_search | P1 'abc'；P2 {limit:5}；P3 {query:'x',limit:'x'}；P4 {query:'x',channel:'乱写'}；P5 {query:'   '} | 5 |
 *   | 10 | dy_memory_raw_verify | P1 undefined；P2 {}；P3 {day:123}；P5 {day:''} | 4 |
 *   | 11 | dy_memory_fact_add | P1 null；P2 {section:'全局'}；P3 {section:'全局',text:123}；P4 {section:'乱写',text:'x'}；P5 {section:'全局',text:'   '} | 5 |
 *   | 12 | dy_memory_facts_list | P1 'abc'；P1 null；P1 undefined（声明无参数，按词表只有 P1 适用） | 3 |
 *   | 13 | dy_memory_project_upsert | P1 undefined；P2 {}；P3 {id:123}；P5 {id:'   ',root:'   '} | 4 |
 *   | 14 | dy_memory_decision_add | P1 null；P2 {title:'x'}；P3 {title:'x',choice:'y',decidedAt:'x'}；P5 {title:'   ',choice:'   '} | 4 |
 *   | 15 | dy_memory_decision_list | P1 'abc'；P3 {limit:'x'} | 2 |
 *   | 16 | dy_memory_group_archive | P1 undefined；P3 {limit:'x'} | 2 |
 *   | 17 | dy_memory_publish | P1 null；P2 {}；P3 {text:'近况',ttlDays:'x'}；P5 {text:'   '} | 4 |
 *   | 18 | dy_memory_person_archive | P1 'abc'；P3 {limit:'x'} | 2 |
 *   | 19 | dy_memory_contacts | P1 undefined；P1 null；P1 'abc'（声明无参数，按词表只有 P1 适用） | 3 |
 *   | 20 | dy_memory_contact_merge | P1 null；P2 {from:'contact:a'}；P5 {from:'',to:''} | 3 |
 *   | 21 | dy_memory_conflicts | P1 'abc'；P1 null；P1 undefined（声明无参数，按词表只有 P1 适用） | 3 |
 *   | 22 | dy_memory_conflict_resolve | P1 undefined；P2 {id:1}；P3 {id:'abc',action:'keep'}；P4 {id:1,action:'乱写'}；P4 {id:1,action:'keep',side:'乱写'} | 5 |
 *   | 23 | dy_memory_auto_list | P1 null；P3 {limit:'x'} | 2 |
 *   | 24 | dy_memory_pending_audit | P1 'abc'；P3 {limit:'x'} | 2 |
 *   | 25 | dy_memory_forget_by_source | P1 undefined；P2 {}；P5 {sourcePrefix:'',extractor:''} | 3 |
 *   | 26 | dy_memory_recall | P1 null；P2 {}；P3 {query:'x',limit:'x'}；P5 {query:'   '} | 4 |
 *   | 27 | dy_memory_locate | P1 'abc'；P2 {id:1}；P3 {id:'abc',query:'x'}；P5 {id:1,query:'   '} | 4 |
 *   | 28 | dy_memory_detail | P1 undefined；P2 {}；P3 {id:'abc'}；P3 {id:1,segments:'x'} | 4 |
 *   | 29 | dy_memory_asof | P1 null；P2 {}；P3 {query:'x',date:'乱码'}；P5 {query:'   ',date:'2026-01-01'} | 4 |
 *   | 30 | dy_memory_forget | P1 'abc'；P2 {}；P3 {id:'abc'} | 3 |
 *   | 31 | dy_memory_outbound_report | P1 undefined；P3 {days:'x'} | 2 |
 *
 *   合计 104 条（P1 39 = 31 个工具各 1 条 + 4 个声明无参数的工具各补 2 条；P2 18、P3 26、P4 7、P5 14，逐类以代码里的 CASES 为准）。
 *
 * 写类工具静态核对（AC-3，符号取自被测源码的公开注册块）：
 *   1 dy_memory_pin → addPin / donePin / dropPin（memory_pins）
 *   2 dy_memory_add → insertMemory（memories）
 *   3 dy_memory_rule_add → addRule（rules）
 *   4 dy_memory_rule_revoke → revokeRule（rules）
 *   5 dy_memory_fact_add → appendFact（事实卡.md）
 *   6 dy_memory_project_upsert → upsertProject（projects）
 *   7 dy_memory_decision_add → addDecision（decisions）
 *   8 dy_memory_publish → memoryService.publishPublic（memories + meta）
 *   9 dy_memory_contact_merge → UPDATE memories / contact_bindings（contacts）
 *  10 dy_memory_conflict_resolve → resolveConflictRow（conflict_queue + memories）
 *  11 dy_memory_forget → deleteMemory（memories）
 *  12 dy_memory_forget_by_source → deleteMemory（memories）
 *  13 dy_memory_consolidate → dry-run 只写归纳报告文件，不应写库 / 事实卡
 *  14 dy_memory_group_archive → 仅拒绝分支写 meta，不应写库 / 事实卡
 *   共 14 个，满足「≥14」；其余 16 个工具无持久化写入。
 *
 * AC-6 证据：`grep -n "DY_MEMORY_DIR" tests/m001-input-validation.test.mjs`
 */
import assert from 'node:assert/strict'
import { describe, it, after } from 'node:test'
import { mkdirSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

// ── AC-6：测试隔离，只写 /tmp 下的临时库 ──────────────────────────────
process.env.DY_MEMORY_DIR = '/tmp/m001-validate-' + process.pid
const DIR = process.env.DY_MEMORY_DIR
rmSync(DIR, { recursive: true, force: true })
mkdirSync(DIR, { recursive: true })

// ── 装置：假 ctx 只在内存里收集 register（照既有 harness 范式） ─────────
const registered = {}
const ctx = {
  get(n) {
    if (n === 'tools') return { register(def) { registered[def.name] = def } }
    if (n === 'systemPrompt') return { context: () => () => {} }
    if (n === 'agents') return { list: () => [] }
    return undefined
  },
  on() {},
  provide() { return () => {} },
  logger: { info() {}, warn() {} },
}
const mod = await import('../lib/index.js')
mod.apply(ctx, { ownerQQ: '1000000001' })

const tools = Object.fromEntries(
  Object.entries(registered).filter(([n]) => n.startsWith('dy_memory_')),
)
// exec 用主人私聊 cwd 形态：避免权限分支短路成 E_PERMISSION 掩盖入参缺陷
const exec = {
  agent: { session: { header: { cwd: '/root/qq-agent/QQ会话/私聊_1000000001', id: 'm001-validate' } } },
}

// ── AC-3：写类工具与状态快照 ────────────────────────────────────────────
const WRITE_TOOLS = new Set([
  'dy_memory_pin',
  'dy_memory_add',
  'dy_memory_rule_add',
  'dy_memory_rule_revoke',
  'dy_memory_fact_add',
  'dy_memory_project_upsert',
  'dy_memory_decision_add',
  'dy_memory_publish',
  'dy_memory_contact_merge',
  'dy_memory_conflict_resolve',
  'dy_memory_forget',
  'dy_memory_forget_by_source',
  'dy_memory_consolidate',
  'dy_memory_group_archive',
])
const TABLES = ['memories', 'rules', 'memory_pins', 'projects', 'decisions', 'contacts']
const FACTS = join(DIR, '事实卡.md')
const db = new DatabaseSync(join(DIR, 'memory.db'), { readOnly: true })
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')

function snapshot() {
  const tables = {}
  for (const t of TABLES) tables[t] = db.prepare(`SELECT count(*) c FROM ${t}`).get().c
  const facts = existsSync(FACTS) ? sha256(readFileSync(FACTS)) : 'ABSENT'
  return JSON.stringify({ tables, facts })
}

// ── 用例矩阵（P1 对全部 30 个工具适用；其余类按各工具声明选适用项） ────
const CASES = [
  ['dy_memory_consolidate', [
    ['P1', '参数对象缺失（undefined）', undefined],
    ['P4', 'mode 枚举越界', { mode: '乱写' }],
    ['P3', 'mode 类型错误', { mode: 123 }],
  ]],
  ['dy_memory_stats', [
    ['P1', '参数对象为 null', null],
    ['P1', '参数对象为字符串', 'abc'],
    ['P1', '参数对象缺失（undefined）', undefined],
  ]],
  ['dy_memory_shortterm', [
    ['P1', '参数对象为字符串', 'abc'],
    ['P3', 'limit 类型错误', { limit: 'x' }],
  ]],
  ['dy_memory_pin', [
    ['P1', '参数对象缺失（undefined）', undefined],
    ['P2', '缺必填 action', {}],
    ['P3', 'id 类型错误', { action: 'done', id: 'abc' }],
    ['P4', 'action 枚举越界', { action: '乱写' }],
    ['P5', 'text 全空白', { action: 'add', text: '   ' }],
  ]],
  ['dy_memory_add', [
    ['P1', '参数对象为 null', null],
    ['P2', '缺必填 text', {}],
    ['P3', 'text 类型错误', { text: 123 }],
    ['P4', 'kind 枚举越界', { text: 'x', kind: '乱写' }],
    ['P5', 'text 全空白', { text: '   ' }],
  ]],
  ['dy_memory_rule_add', [
    ['P1', '参数对象为字符串', 'abc'],
    ['P2', '缺必填 text', {}],
    ['P3', 'priority 类型错误', { text: '规则', priority: 'x' }],
    ['P5', 'text 空串', { text: '' }],
  ]],
  ['dy_memory_rule_revoke', [
    ['P1', '参数对象缺失（undefined）', undefined],
    ['P2', '缺必填 id', {}],
    ['P3', 'id 类型错误', { id: 'abc' }],
  ]],
  ['dy_memory_rules_list', [
    ['P1', '参数对象为 null', null],
    ['P3', 'all 类型错误', { all: 'x' }],
  ]],
  ['dy_memory_quote_search', [
    ['P1', '参数对象为字符串', 'abc'],
    ['P2', '缺必填 query', { limit: 5 }],
    ['P3', 'limit 类型错误', { query: 'x', limit: 'x' }],
    ['P4', 'channel 枚举越界', { query: 'x', channel: '乱写' }],
    ['P5', 'query 全空白', { query: '   ' }],
  ]],
  ['dy_memory_raw_verify', [
    ['P1', '参数对象缺失（undefined）', undefined],
    ['P2', '缺必填 day', {}],
    ['P3', 'day 类型错误', { day: 123 }],
    ['P5', 'day 空串', { day: '' }],
  ]],
  ['dy_memory_fact_add', [
    ['P1', '参数对象为 null', null],
    ['P2', '缺必填 text', { section: '全局' }],
    ['P3', 'text 类型错误', { section: '全局', text: 123 }],
    ['P4', 'section 枚举越界', { section: '乱写', text: 'x' }],
    ['P5', 'text 全空白', { section: '全局', text: '   ' }],
  ]],
  ['dy_memory_facts_list', [
    ['P1', '参数对象为字符串', 'abc'],
    ['P1', '参数对象为 null', null],
    ['P1', '参数对象缺失（undefined）', undefined],
  ]],
  ['dy_memory_project_upsert', [
    ['P1', '参数对象缺失（undefined）', undefined],
    ['P2', 'id 与 root 都缺', {}],
    ['P3', 'id 类型错误', { id: 123 }],
    ['P5', 'id 与 root 全空白', { id: '   ', root: '   ' }],
  ]],
  ['dy_memory_decision_add', [
    ['P1', '参数对象为 null', null],
    ['P2', '缺必填 choice', { title: 'x' }],
    ['P3', 'decidedAt 类型错误', { title: 'x', choice: 'y', decidedAt: 'x' }],
    ['P5', 'title 与 choice 全空白', { title: '   ', choice: '   ' }],
  ]],
  ['dy_memory_decision_list', [
    ['P1', '参数对象为字符串', 'abc'],
    ['P3', 'limit 类型错误', { limit: 'x' }],
  ]],
  ['dy_memory_group_archive', [
    ['P1', '参数对象缺失（undefined）', undefined],
    ['P3', 'limit 类型错误', { limit: 'x' }],
  ]],
  ['dy_memory_publish', [
    ['P1', '参数对象为 null', null],
    ['P2', '缺必填 text', {}],
    ['P3', 'ttlDays 类型错误', { text: '近况', ttlDays: 'x' }],
    ['P5', 'text 全空白', { text: '   ' }],
  ]],
  ['dy_memory_person_archive', [
    ['P1', '参数对象为字符串', 'abc'],
    ['P3', 'limit 类型错误', { limit: 'x' }],
  ]],
  ['dy_memory_contacts', [
    ['P1', '参数对象缺失（undefined）', undefined],
    ['P1', '参数对象为 null', null],
    ['P1', '参数对象为字符串', 'abc'],
  ]],
  ['dy_memory_contact_merge', [
    ['P1', '参数对象为 null', null],
    ['P2', '缺必填 to', { from: 'contact:a' }],
    ['P5', 'from 与 to 空串', { from: '', to: '' }],
  ]],
  ['dy_memory_conflicts', [
    ['P1', '参数对象为字符串', 'abc'],
    ['P1', '参数对象为 null', null],
    ['P1', '参数对象缺失（undefined）', undefined],
  ]],
  ['dy_memory_conflict_resolve', [
    ['P1', '参数对象缺失（undefined）', undefined],
    ['P2', '缺必填 action', { id: 1 }],
    ['P3', 'id 类型错误', { id: 'abc', action: 'keep' }],
    ['P4', 'action 枚举越界', { id: 1, action: '乱写' }],
    ['P4', 'side 枚举越界', { id: 1, action: 'keep', side: '乱写' }],
  ]],
  ['dy_memory_auto_list', [
    ['P1', '参数对象为 null', null],
    ['P3', 'limit 类型错误', { limit: 'x' }],
  ]],
  ['dy_memory_pending_audit', [
    ['P1', '参数对象为字符串', 'abc'],
    ['P3', 'limit 类型错误', { limit: 'x' }],
  ]],
  ['dy_memory_forget_by_source', [
    ['P1', '参数对象缺失（undefined）', undefined],
    ['P2', 'sourcePrefix 与 extractor 都缺', {}],
    ['P5', 'sourcePrefix 与 extractor 空串', { sourcePrefix: '', extractor: '' }],
  ]],
  ['dy_memory_recall', [
    ['P1', '参数对象为 null', null],
    ['P2', '缺必填 query', {}],
    ['P3', 'limit 类型错误', { query: 'x', limit: 'x' }],
    ['P5', 'query 全空白', { query: '   ' }],
  ]],
  ['dy_memory_locate', [
    ['P1', '参数对象为字符串', 'abc'],
    ['P2', '缺必填 query', { id: 1 }],
    ['P3', 'id 类型错误', { id: 'abc', query: 'x' }],
    ['P5', 'query 全空白', { id: 1, query: '   ' }],
  ]],
  ['dy_memory_detail', [
    ['P1', '参数对象缺失（undefined）', undefined],
    ['P2', '缺必填 id', {}],
    ['P3', 'id 类型错误', { id: 'abc' }],
    ['P3', 'segments 类型错误', { id: 1, segments: 'x' }],
  ]],
  ['dy_memory_asof', [
    ['P1', '参数对象为 null', null],
    ['P2', '缺必填 query/date', {}],
    ['P3', 'date 乱码', { query: 'x', date: '乱码' }],
    ['P5', 'query 全空白', { query: '   ', date: '2026-01-01' }],
  ]],
  ['dy_memory_forget', [
    ['P1', '参数对象为字符串', 'abc'],
    ['P2', '缺必填 id', {}],
    ['P3', 'id 类型错误', { id: 'abc' }],
  ]],
  ['dy_memory_outbound_report', [
    ['P1', '参数对象缺失（undefined）', undefined],
    ['P3', 'days 类型错误', { days: 'x' }],
  ]],
]

const TOTAL_CASES = CASES.reduce((n, [, cs]) => n + cs.length, 0)
const results = []

/** 跑一条非法用例，返回问题清单（空数组 = 该条绿） */
async function runCase(toolName, cls, label, args) {
  const tool = tools[toolName]
  if (!tool) return [`工具未注册：${toolName}`]
  const isWrite = WRITE_TOOLS.has(toolName)
  const before = isWrite ? snapshot() : null
  let result
  let threw = null
  try {
    result = await tool.execute(args, exec)
  } catch (e) {
    threw = e
  }
  const afterSnap = isWrite ? snapshot() : null

  const problems = []
  if (threw) {
    problems.push(`AC-1 execute 抛异常（必须 resolve 且回 ok:false）: ${threw?.name ?? 'Error'}: ${String(threw?.message ?? threw).slice(0, 300)}`)
  } else if (!result || typeof result !== 'object') {
    problems.push(`AC-1 返回不是对象: ${typeof result}`)
  } else {
    if (result.ok !== false) problems.push(`AC-1 外层 ok=${JSON.stringify(result.ok)}（必须严格 false）`)
    const detail = result.detail
    if (typeof detail !== 'string' || detail === '') {
      problems.push('AC-2 detail 不是非空字符串')
    } else {
      let inner = null
      try { inner = JSON.parse(detail) } catch { problems.push('AC-2 detail 不是合法 JSON') }
      if (inner && typeof inner === 'object') {
        const msg = typeof inner.message === 'string' ? inner.message.trim() : ''
        const err = typeof inner.error === 'string' ? inner.error.trim() : ''
        if (!msg && !err) problems.push(`AC-2 message/error 均为空（内层字段: ${Object.keys(inner).join(',') || '(无)'}）`)
      }
      if (detail.includes('\n    at ') || detail.includes('\\n    at ')) problems.push('AC-2 detail 含堆栈')
    }
  }
  if (isWrite && before !== afterSnap) {
    problems.push(`AC-3 写类工具非法参数后状态变化: ${before} -> ${afterSnap}`)
  }
  return problems
}

// ── 装置自检（矩阵规模 / 类覆盖 / 隔离） ────────────────────────────────
describe('装置自检（AC-1/AC-6）', () => {
  it('31 个 dy_memory_* 工具全部注册（AC-1）', () => {
    assert.equal(Object.keys(tools).length, 31, 'dy_memory_* 工具数必须是 31')
    for (const [toolName] of CASES) assert.ok(tools[toolName], `矩阵里的工具未注册：${toolName}`)
  })
  it('用例矩阵 ≥60 条且 P1~P5 全覆盖（AC-1）', () => {
    assert.ok(TOTAL_CASES >= 60, `用例数 ${TOTAL_CASES} 必须 ≥60`)
    for (const [toolName, cs] of CASES) {
      assert.ok(cs.some(([cls]) => cls === 'P1'), `${toolName} 必须覆盖 P1`)
      assert.ok(cs.length >= 2, `${toolName} 至少 2 条非法用例`)
    }
    for (const cls of ['P1', 'P2', 'P3', 'P4', 'P5']) {
      assert.ok(CASES.some(([, cs]) => cs.some(([c]) => c === cls)), `矩阵必须覆盖 ${cls}`)
    }
  })
  it('只使用 /tmp 临时库、不碰生产数据目录（AC-6）', () => {
    assert.ok(DIR.startsWith('/tmp/m001-validate-'), `临时目录应为 /tmp/m001-validate-<pid>，实际 ${DIR}`)
    assert.ok(!DIR.includes('/sdcard'), `临时目录不得落在 /sdcard：${DIR}`)
    assert.ok(!DIR.includes('/记忆/数据'), `临时目录不得落在生产记忆目录：${DIR}`)
    assert.ok(existsSync(join(DIR, 'memory.db')), '插件必须在临时目录建库（证明 DY_MEMORY_DIR 生效）')
  })
})

// ── 逐工具跑矩阵 ────────────────────────────────────────────────────────
for (const [toolName, cases] of CASES) {
  describe(`${toolName} 非法入参（AC-1/AC-2）`, () => {
    for (const [cls, label, args] of cases) {
      it(`${cls} ${label}（AC-1/AC-2）`, async () => {
        const problems = await runCase(toolName, cls, label, args)
        results.push({ tool: toolName, cls, label, pass: problems.length === 0, problems })
        assert.deepEqual(problems, [], `${toolName} · ${cls} ${label}：\n- ${problems.join('\n- ')}`)
      })
    }
  })
}

// ── 汇总（逐类红绿）+ AC-6 清理 ─────────────────────────────────────────
after(() => {
  const byCls = {}
  const byTool = {}
  for (const r of results) {
    byCls[r.cls] ??= { total: 0, passed: 0, failed: 0 }
    byCls[r.cls].total += 1
    byCls[r.cls][r.pass ? 'passed' : 'failed'] += 1
    byTool[r.tool] ??= { total: 0, passed: 0, failed: 0 }
    byTool[r.tool].total += 1
    byTool[r.tool][r.pass ? 'passed' : 'failed'] += 1
  }
  const summary = {
    total: results.length,
    passed: results.filter((r) => r.pass).length,
    failed: results.filter((r) => !r.pass).length,
    byCls,
    failedCases: results.filter((r) => !r.pass).map((r) => `${r.tool} ${r.cls} ${r.label}`),
    failedDetail: results.filter((r) => !r.pass).map((r) => ({ case: `${r.tool} ${r.cls} ${r.label}`, problems: r.problems })),
    byToolFailed: Object.fromEntries(Object.entries(byTool).filter(([, v]) => v.failed > 0)),
  }
  console.log('M001_SUMMARY ' + JSON.stringify(summary))
  try { db.close() } catch {}
  rmSync(DIR, { recursive: true, force: true })
})
