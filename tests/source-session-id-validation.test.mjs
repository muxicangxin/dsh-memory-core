/**
 * memories.source_session_id 写入轻校验（2026-11-28）
 *
 * 口径：这一列的值来自会话 header.id，是「会话自己声称的身份」，**只溯源、永不作授权依据**。
 * 写入侧只做轻校验：非法值**丢弃写 NULL + 记一条 warn**，不阻断整条记忆写入。
 *
 * 本文件钉住的边界（每条都要能独立说明后果）：
 *   ① 路径片段、超长、未知前缀冒充（`self:spoofed`）、控制字符 → NULL + 恰好一条 warn；
 *   ② 空串 / 纯空白 → NULL，且**不刷告警**（「拿不到」不是「非法」）；
 *   ③ 仓库里真实出现过的会话 id 形态（uuid / session-uuid / bridge:* / qq:* / 短 token）
 *      → **原样入库，一个都不许误杀**（误杀会让溯源断掉，比不校验更糟）；
 *   ④ 真实生产路径（apply() → dy_memory_add，header.id 即那一列的值）同样被拦、同样留痕。
 *
 * 隔离：全部用 /tmp 下的临时库与临时 DY_MEMORY_DIR，**不打开任何生产库**。
 */
import assert from 'node:assert'
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const DIR = '/tmp/dy-source-session-validation-' + process.pid
rmSync(DIR, { recursive: true, force: true })
mkdirSync(DIR, { recursive: true })

const {
  normalizeSourceSessionId,
  setSourceSessionIdWarnSink,
  SOURCE_SESSION_ID_MAX,
} = await import('../lib/store/source-session.js')
const { openDb } = await import('../lib/store/db.js')
const { insertMemory } = await import('../lib/store/memories.js')

// ── 0. 告警捕获装置（store 层没有 logger，sink 由插件入口注入；测试自己抓） ─────
const warns = []
setSourceSessionIdWarnSink((m) => warns.push(String(m)))
const takeWarns = () => warns.splice(0, warns.length)

// ── 1. 纯函数：非法值逐条给原因 ───────────────────────────────────────────
{
  const long200 = 'a'.repeat(200)
  const cases = [
    ['../../etc/passwd', 'dotdot'],
    [long200, 'too-long'],
    ['self:spoofed', 'unknown-shape'],
    ['a\u0000b', 'control-char'],
    ['a\tb', 'control-char'],
    ['a b', 'inner-space'],
    ['a/b', 'unknown-shape'],
    ['a\\b', 'unknown-shape'],
    ['session:spoofed', 'unknown-shape'],
    ['bridge:owner:123', 'unknown-shape'],
    [123, 'not-string'],
  ]
  for (const [raw, code] of cases) {
    const got = normalizeSourceSessionId(raw)
    assert.equal(got.value, null, `${JSON.stringify(String(raw)).slice(0, 40)} 必须归一成 NULL`)
    assert.equal(got.rejected, code, `${JSON.stringify(String(raw)).slice(0, 40)} 的拒绝原因应为 ${code}，实际 ${got.rejected}`)
  }
  console.log(`[d13] 纯函数：${cases.length} 类非法值全部 NULL（原因 ${[...new Set(cases.map((c) => c[1]))].join(' / ')}）`)
}

// ── 2. 纯函数：空 / 纯空白 = 拿不到（NULL 但不告警） ────────────────────────
{
  for (const raw of ['', '   ', '\t\n', null, undefined]) {
    const got = normalizeSourceSessionId(raw)
    assert.equal(got.value, null)
    assert.equal(got.rejected, '', `${JSON.stringify(raw)} 属于「拿不到」，不该记 reject`)
  }
  console.log('[d13] 纯函数：空串 / 纯空白 / null / undefined → NULL 且不算非法')
}

// ── 3. 纯函数：真实形态一个都不许误杀 ─────────────────────────────────────
{
  /** 形态来源：/root/.dsh/sessions/<房间>/<会话id> 目录名（宿主真实会话 id）+ 通道/群房标签 + 既有夹具 */
  const legal = [
    'bfd29a79-e435-4c7c-895a-8ba646c78187',             // 宿主 uuid（磁盘真实目录名）
    'c74e2361-3bcb-48e3-8a9f-736f026377bc',             // 群房会话
    'A1b2C3d4-E5f6-7890-AbCd-Ef1234567890',             // uuid 大小写混用也不误杀
    'session-17835c7d-c2ed-4fdd-bda7-a071d4fd0c86',     // 旧档案目录形态
    'bridge:group:10000000101',                           // 通道桥：群
    'bridge:private:1000000001',                        // 通道桥：私聊
    'qq:10000000101',                                     // 群房 groupId
    's-insert-1', 's-explicit-9', 's-p4-1', 's-pipe-1', 's-tool-777', // 既有路径的夹具 token
    'b'.repeat(SOURCE_SESSION_ID_MAX),                  // 上限本身合法
  ]
  for (const raw of legal) {
    const got = normalizeSourceSessionId(raw)
    assert.equal(got.rejected, '', `真实形态不许误杀：${raw}（原因 ${got.rejected}）`)
    assert.equal(got.value, raw, `必须原样保留（不改大小写、不截断）：${raw}`)
  }
  // 上限 +1 立刻拒
  assert.equal(normalizeSourceSessionId('b'.repeat(SOURCE_SESSION_ID_MAX + 1)).rejected, 'too-long')
  console.log(`[d13] 纯函数：${legal.length} 个真实形态全部原样通过；上限 ${SOURCE_SESSION_ID_MAX} 合法、+1 拒`)
}

// ── 4. 写入路径：非法 → 库里 NULL + 恰好一条 warn；合法 → 原样入库 ──────────
{
  const { db } = openDb(join(DIR, 'db'))
  const read = (id) => db.prepare('SELECT source_session_id s, text t FROM memories WHERE id=?').get(id)

  const illegal = ['../../etc/passwd', 'c'.repeat(200), 'self:spoofed', 'self:owner', 'x\u0000y']
  for (const raw of illegal) {
    takeWarns()
    const id = await insertMemory(db, { kind: 'fact', text: `非法来源 ${raw.slice(0, 8)}`, extractorVersion: 'test', sourceSessionId: raw })
    const row = read(id)
    assert.equal(row.s, null, `${JSON.stringify(raw.slice(0, 24))} 必须落 NULL，实际 ${JSON.stringify(row.s)}`)
    assert.ok(row.t.startsWith('非法来源'), '非法来源**不得阻断**记忆正文写入')
    const w = takeWarns()
    assert.equal(w.length, 1, `每条非法值必须恰好记一条 warn，实际 ${w.length} 条：${JSON.stringify(w)}`)
    assert.ok(w[0].includes('source_session_id') && w[0].includes('NULL'), `warn 要说明丢弃写 NULL：${w[0]}`)
  }
  console.log(`[d13] 写入：${illegal.length} 条非法值 → 库内 NULL、正文照写、各 1 条 warn`)

  takeWarns()
  const keep = [
    'bfd29a79-e435-4c7c-895a-8ba646c78187',
    'session-17835c7d-c2ed-4fdd-bda7-a071d4fd0c86',
    'bridge:group:10000000101',
    'bridge:private:1000000001',
    'qq:10000000101',
    's-insert-1',
  ]
  for (const raw of keep) {
    const id = await insertMemory(db, { kind: 'fact', text: `合法来源 ${raw}`, extractorVersion: 'test', sourceSessionId: raw })
    assert.equal(read(id).s, raw, `合法值必须原样落库：${raw}`)
  }
  assert.deepEqual(takeWarns(), [], '合法值不该产生任何 warn')
  console.log(`[d13] 写入：${keep.length} 个真实形态原样落库，零告警`)

  takeWarns()
  for (const raw of ['', '   ', undefined]) {
    const id = await insertMemory(db, { kind: 'fact', text: '拿不到会话来源', extractorVersion: 'test', sourceSessionId: raw })
    assert.equal(read(id).s, null, '拿不到会话 id → NULL')
  }
  assert.deepEqual(takeWarns(), [], '「拿不到」不得刷告警')
  console.log('[d13] 写入：拿不到会话 id → NULL 且零告警')
  db.close()
}

// ── 5. 告警通道自身坏掉，也不能让记忆写不进去 ─────────────────────────────
{
  const { db } = openDb(join(DIR, 'db-sink-throw'))
  setSourceSessionIdWarnSink(() => { throw new Error('sink down') })
  const id = await insertMemory(db, { kind: 'fact', text: '告警通道坏了也要落库', extractorVersion: 'test', sourceSessionId: '../../etc/passwd' })
  const row = db.prepare('SELECT source_session_id s, text t FROM memories WHERE id=?').get(id)
  assert.equal(row.s, null, '非法值仍写 NULL')
  assert.ok(String(row.t).length > 0, 'sink 抛错不得冒到写入路径（正文必须落库）')
  console.log('[d13] 写入：sink 抛错被吞，记忆仍入库、值仍 NULL')
  db.close()
  setSourceSessionIdWarnSink((m) => warns.push(String(m)))
}

// ── 6. 生产路径端到端：apply() → dy_memory_add（值就是 header.id） ─────────
// 子进程隔离（DY_MEMORY_DIR 必须在 import 之前生效，同进程两个 DatabaseSync 句柄会抢锁）。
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
const call = (id) => registered.dy_memory_add.execute(
  { text: '端到端写入 ' + id },
  { agent: { session: { header: { cwd: ownerDir, id } } } },
)
const spoofed = await call('self:spoofed')
const traversal = await call('../../etc/passwd')
const legit = await call('bfd29a79-e435-4c7c-895a-8ba646c78187')
await new Promise((r) => setTimeout(r, 300))
const { DatabaseSync } = await import('node:sqlite')
const db = new DatabaseSync(process.env.DY_MEMORY_DIR + '/memory.db', { readOnly: true })
const rows = db.prepare("SELECT id,text,source_session_id FROM memories WHERE extractor_version='manual' ORDER BY id").all()
console.log('CHILD ' + JSON.stringify({
  ok: [spoofed?.ok, traversal?.ok, legit?.ok],
  rows: rows.map((r) => ({ id: Number(r.id), t: String(r.text), s: r.source_session_id })),
}))
`, 'utf8')
  const out = spawnSync(process.execPath, [childPath], {
    encoding: 'utf8',
    timeout: 120_000,
    env: { ...process.env, DY_MEMORY_DIR: toolDir },
  })
  const line = String(out.stdout ?? '').split('\n').find((l) => l.startsWith('CHILD '))
  assert.ok(line, `子进程应输出 CHILD 行；stdout=${String(out.stdout).slice(-600)} stderr=${String(out.stderr).slice(-600)}`)
  const got = JSON.parse(line.slice(6))
  assert.deepEqual(got.ok, [true, true, true], '非法来源不得让工具调用失败（记忆本身有价值）')
  // 按正文找回三行（pack() 只回 ok/detail，不直接回 id，所以按 text 对号）
  const rowOf = (marker) => got.rows.find((r) => r.t.includes(marker))
  assert.equal(got.rows.length, 3, `三条都应该写进去，实际 ${JSON.stringify(got.rows)}`)
  assert.equal(rowOf('self:spoofed')?.s, null, 'header.id=self:spoofed → NULL（冒充不得入库）')
  assert.equal(rowOf('../../etc/passwd')?.s, null, 'header.id=../../etc/passwd → NULL')
  assert.equal(rowOf('bfd29a79-e435')?.s, 'bfd29a79-e435-4c7c-895a-8ba646c78187', '合法 uuid 必须原样落库')
  console.log(`[d13] 端到端：${JSON.stringify(got.rows)}`)

  const logFile = join(toolDir, 'logs', 'memory.log')
  assert.ok(existsSync(logFile), '插件入口应把 warn 写进 logs/memory.log：' + logFile)
  const text = readFileSync(logFile, 'utf8')
  const warnLines = text.split('\n').filter((l) => l.includes('source_session_id') && l.includes('[warn]'))
  assert.equal(warnLines.length, 2, `两次被拒各留一条痕，实际 ${warnLines.length} 条：\n${text.slice(-800)}`)
  assert.ok(warnLines.some((l) => l.includes('unknown-shape')), '冒充值要留下「不在白名单」的原因：' + JSON.stringify(warnLines))
  assert.ok(warnLines.some((l) => l.includes('dotdot')), '路径片段要留下「含 .. 」的原因：' + JSON.stringify(warnLines))
  assert.ok(!warnLines.some((l) => l.includes('bfd29a79')), '合法 uuid 不得出现在告警里：' + JSON.stringify(warnLines))
  console.log(`[d13] 端到端日志：${warnLines.length} 条 warn（unknown-shape / dotdot）`)
}

setSourceSessionIdWarnSink(null)
console.log(JSON.stringify({ ok: true, test: 'source-session-id-validation', dir: DIR, prodDbTouched: false }))
