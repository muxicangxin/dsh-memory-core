/**
 * E4 对拍：记忆层新实现 `lib/diary/read.js` vs **E4 之前的旧实现**（`tests/fixtures/diary-read-reference.mjs`，
 * 逐字复制自旧 autonomy `lib/run/diary-read.js`）。
 *
 * 三条纪律（照 pitfalls §0.10）：
 * 1. **差分对拍**，不是"我读过代码所以等价"：穷举参数网格，逐字段比较；
 * 2. 参考实现**独立于被测实现**（它是旧代码，不是新实现的包装）；
 * 3. **在真实日记目录上跑**（`/sdcard/DSHA/记忆/数据/diary`，只读），不当纯夹具测试。
 *
 * 另外两块：
 * - 夹具边界（空目录 / 非日期目录 / 坏 frontmatter / 超长截断 / 格式非法日期 / 不存在日期）；
 * - 服务层**读权限**（`dyMemory.listDiary`）：无 header / 子智能体 / 不在读白名单 / 写白名单成员
 *   但不在读白名单 ⇒ 全部 fail-closed；owner 会话放行。**读权限与写白名单分开**是本包的关键口径。
 *
 * ⚠ **有意分歧声明（R-71，2026-11-30）**：新实现比参考实现**多一个失败码 `ONLY_FILTERED`**
 *   （给了 date、该日期目录一个合格文件都没有、但目录里确实有文件 ⇒ 区分「只有被过滤的补记」
 *   与「那天真没写」）。参考实现（旧 autonomy 副本）只会返回 `NO_ENTRIES`。
 *   这是**本包的需求**（她的意见：两种情形不该报同一句话），**不是等价性回归**。
 *   因此对拍（①②段 30 组）只覆盖**不涉及过滤**的参数网格 —— 新码由 ④段单独断言。
 */
import assert from 'node:assert'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

const BASE = '/tmp/dy-e4-diary-' + process.pid
process.env.DY_MEMORY_DIR = BASE
rmSync(BASE, { recursive: true, force: true })
mkdirSync(BASE, { recursive: true })

const { listDiaryEntries } = await import('../lib/diary/read.js')
const { listDiary: reference } = await import('./fixtures/diary-read-reference.mjs')
const { createMemoryService } = await import('../lib/service.js')

const REAL_ROOT = '/sdcard/DSHA/记忆/数据/diary'
const out = { parity: [], cases: 0 }

/** 逐字段比较：deepEqual 之外再比一次 JSON 字符串（字段顺序/类型也钉住） */
function sameFields(label, got, want) {
  out.cases += 1
  try {
    assert.deepEqual(got, want)
    assert.equal(JSON.stringify(got), JSON.stringify(want), `字段顺序/字面量必须完全一致：${label}`)
  } catch (e) {
    assert.fail(`对拍不一致（${label}）：\n  新实现=${JSON.stringify(got).slice(0, 400)}\n  参考实现=${JSON.stringify(want).slice(0, 400)}\n  ${e?.message ?? e}`)
  }
}

// ── ① 真实日记目录：参数网格穷举 + **只读不变量** ───────────────────────────
{
  const dates = (() => {
    try { return require_readdir(REAL_ROOT) } catch { return [] }
  })()
  // R-71：对拍网格必须**不落在「只有被过滤文件」的日期**上 —— 那类日期新实现返回 `ONLY_FILTERED`，
  // 旧实现返回 `NO_ENTRIES`，属**有意分歧**（见文件头声明），不该拿来做等价性比较。
  const parityDates = dates.filter((d) => {
    try {
      return require('node:fs').readdirSync(join(REAL_ROOT, d)).some((n) => /^[0-9]{6}-[0-9]{2,3}\.md$/.test(n))
    } catch {
      return false
    }
  })
  // RT-70 P3-3：旧 autonomy 测试有「只读：调用前后目录内容不变」，收口后这条不变量没人守。
  // 读实现是**唯一**可能对真实日记目录造成不可逆副作用的层 ⇒ 整树 sha256 前后必须相同。
  const realTreeBefore = hashTree(REAL_ROOT)
  const grids = [
    {},
    { limit: 1 },
    { limit: 5 },
    { limit: 20 },
    { limit: 999 },          // 夹到 20
    { limit: 0 },            // 夹到 1
    { limit: -3 },
    { limit: 'abc' },        // 非法 → 默认 3
    { maxChars: 200 },
    { maxChars: 4000 },
    { maxChars: 50 },        // 夹到 200
    { maxChars: 99999 },     // 夹到 4000
    { date: '2026-13-45' },  // 形状对但月份非法：旧实现只做正则 → 读不到 ⇒ NO_ENTRIES
    { date: '2026/11/01' },  // 形状不对 → BAD_DATE
    { date: '1900-01-01' },  // 形状对但没有 → NO_ENTRIES
    { date: '' },            // 空串 = 不指定
    ...(parityDates.length ? [{ date: parityDates[0] }, { date: parityDates[parityDates.length - 1] }, { date: parityDates[0], limit: 1, maxChars: 300 }] : []),
  ]
  for (const g of grids) {
    const got = listDiaryEntries({ root: REAL_ROOT, ...g })
    const want = reference({ root: REAL_ROOT, ...g })
    sameFields(`real ${JSON.stringify(g)}`, got, want)
    out.parity.push({ grid: g, ok: got.ok, code: got.code ?? null, count: got.count ?? 0, limit: got.limit ?? null, maxChars: got.maxChars ?? null })
  }
  // 防空转：真实目录上**必须**真读到东西（否则「对拍相同」只证明了两边都返回 NO_ENTRIES）
  const realOk = out.parity.filter((x) => x.ok === true && (x.count ?? 0) > 0)
  assert.ok(realOk.length >= 5, `真实日记目录对拍必须有实际内容（当前仅 ${realOk.length} 个参数组合读到 >0 篇）—— 否则这条对拍是空转`)
  out.realDirNonEmpty = realOk.length
  // 只读不变量：跑完重算整树 sha256，必须与调用前逐字节相同（相对路径 + 内容 + 文件增删）
  const realTreeAfter = hashTree(REAL_ROOT)
  assert.equal(
    realTreeAfter,
    realTreeBefore,
    `读实现改了真实日记目录（整树 sha256 前后不同）：before=${realTreeBefore} after=${realTreeAfter}`,
  )
  out.realDirReadOnly = { before: realTreeBefore, after: realTreeAfter }
}

// ── ② 夹具边界：空目录 / 非日期目录 / 坏 frontmatter / 截断 ─────────────────
{
  const root = mkdtempSync(join(tmpdir(), 'dy-e4-fix-'))
  try {
    // 非日期目录 + 非日期文件：都必须跳过
    mkdirSync(join(root, '_import'), { recursive: true })
    writeFileSync(join(root, '_import', '123456-01.md'), '---\nid: x\n---\n\n不该被读到\n')
    mkdirSync(join(root, '2026-11-08'), { recursive: true })
    writeFileSync(join(root, '2026-11-08', '123456-01.md'),
      '---\nid: 20261108-123456-01\ndate: 2026-11-08\nat: 1794000000000\nseq: 1\nauthor: self\ntitle: 安静\nmood: 平静\ntags: 生活,心情\nschema: 1\n---\n\n八号第一篇\n')
    writeFileSync(join(root, '2026-11-08', '123500-01.md'), '没有 frontmatter 的正文-only 文件\n')
    writeFileSync(join(root, '2026-11-08', 'notes.txt'), '不是 md，跳过\n')
    mkdirSync(join(root, '2026-11-09'), { recursive: true })
    writeFileSync(join(root, '2026-11-09', '090000-01.md'), '---\nid: b\n---\n\n' + '长'.repeat(5000) + '\n')
    // 打不开的文件（权限）：跳过而不炸
    writeFileSync(join(root, '2026-11-09', '090001-01.md'), '---\nid: c\n---\n\n会被 chmod 掉\n')
    try { require('node:fs').chmodSync(join(root, '2026-11-09', '090001-01.md'), 0o000) } catch {}

    const grids = [
      {}, { limit: 1 }, { limit: 20 }, { maxChars: 200 }, { maxChars: 4000 },
      { date: '2026-11-08' }, { date: '2026-11-09' }, { date: '2026-11-10' },
      { date: 'bad' }, { date: '' },
    ]
    for (const g of grids) {
      sameFields(`fixture ${JSON.stringify(g)}`, listDiaryEntries({ root, ...g }), reference({ root, ...g }))
      out.parity.push({ fixture: g, ...(listDiaryEntries({ root, ...g }).ok ? { ok: true } : { code: listDiaryEntries({ root, ...g }).code }) })
    }
    // 不存在的 root：两边都得是 NO_ENTRIES（不抛）
    sameFields('missing root', listDiaryEntries({ root: join(root, 'nope') }), reference({ root: join(root, 'nope') }))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ── ③ 服务层：读权限 fail-closed（与写白名单**分开**）────────────────────────
const dataDir = join(BASE, 'data')
mkdirSync(join(dataDir, 'diary', '2026-11-08'), { recursive: true })
writeFileSync(join(dataDir, 'diary', '2026-11-08', '123456-01.md'),
  '---\nid: s1\ndate: 2026-11-08\nat: 1794000000000\nseq: 1\nauthor: self\nschema: 1\n---\n\n服务层夹具\n')

const svc = createMemoryService({
  db: { prepare: () => ({ get: () => null, all: () => [], run: () => ({}) }), exec: () => {} },
  recallFn: () => [], getVectors: () => new Map(), getMonitor: () => null, getPersona: () => null,
  isOwnerHeader: (h) => String(h?.cwd ?? '') === '/sdcard/DSHA/生活/数据/home',
  lastUserMessageAt: () => null, now: () => Date.now(), hasColumn: () => false, insertMemory: () => 1,
  cfg: {}, log: { info() {}, warn() {} }, dataDir,
})

const expectReject = async (label, call) => {
  try {
    const r = await call()
    assert.fail(`${label} 必须被拒绝，实际返回 ${JSON.stringify(r).slice(0, 160)}`)
  } catch (e) {
    assert.match(String(e?.code ?? e?.name ?? ''), /PERMISSION|E_PERMISSION/, `${label} 必须是权限错误，实际：${e?.code ?? e?.name} ${e?.message}`)
  }
}
await expectReject('无 header', () => svc.listDiary({}))
await expectReject('空对象 header', () => svc.listDiary({ header: {} }))
await expectReject('子智能体', () => svc.listDiary({ header: { origin: 'plugin', plugin: 'dsh-autonomy', parentSession: 'x' } }))
await expectReject('陌生插件', () => svc.listDiary({ header: { origin: 'plugin', plugin: 'dsh-unknown' } }))
// 桥在**写**白名单里，但不在读白名单 ⇒ 必须拒（这条就是"读权限单独立"的证据）
await expectReject('写白名单成员（dsh-channel-bridge）读日记', () => svc.listDiary({ header: { origin: 'plugin', plugin: 'dsh-channel-bridge' } }))
// 非 owner 的用户会话
await expectReject('非 owner 会话', () => svc.listDiary({ header: { cwd: '/sdcard/DSHA/渠道/qq-群/10000000101', id: 's' } }))

// 放行：autonomy 插件身份
{
  const r = await svc.listDiary({ header: { origin: 'plugin', plugin: 'dsh-autonomy' } })
  assert.equal(r.ok, true, `autonomy 读日记必须放行，实际 ${JSON.stringify(r).slice(0, 200)}`)
  assert.equal(r.count, 1)
  assert.equal(r.entries[0].text, '服务层夹具')
  out.service = { ok: r.ok, count: r.count, limit: r.limit, maxChars: r.maxChars }
}
// 放行：owner 会话
{
  const r = await svc.listDiary({ header: { cwd: '/sdcard/DSHA/生活/数据/home', id: 'home' } })
  assert.equal(r.ok, true, `owner 会话读日记必须放行，实际 ${JSON.stringify(r).slice(0, 160)}`)
  out.service.ownerOk = true
}
// 只读：服务不暴露任何写能力给读路径（找一下返回里没有写字段即可）
{
  const r = await svc.listDiary({ header: { origin: 'plugin', plugin: 'dsh-autonomy' }, root: '/tmp/evil' })
  assert.equal(r.entries[0].file.startsWith(dataDir), true, '服务不接受调用方传 root（必须固定 dataDir/diary）')
  out.service.rootFixed = true
}

// ── ④ R-71：区分「那天真没写」与「只有被过滤的补记」（有意分歧，不对拍）────────
// 她的意见（2026-11-30 18:09）：「『那天没写』和『那天只有补记、被过滤了』现在报同一句话，能分开说就更好」。
// 新码 `ONLY_FILTERED` 是本包需求 ⇒ 这一段**只测新实现**，参考实现不参与（见文件头声明）。
{
  // ④-1 真实目录 `2026-11-09`：目录里只有 `不该写-补记-*.md`（被 FILE_RE 过滤）
  const dir0909 = join(REAL_ROOT, '2026-11-09')
  let realFiles = []
  try {
    realFiles = require('node:fs').readdirSync(dir0909, { withFileTypes: true }).filter((d) => d.isFile()).map((d) => d.name).sort()
  } catch {}
  if (!realFiles.length) {
    // 前提消失（她把那篇补记删了 / 目录被清）：这不是回归，明确记账而不静默
    out.r71 = { skipped: '真实 2026-11-09 目录不存在或没有文件（前提消失，非回归）' }
  } else {
    const expectReason = realFiles.every((n) => n.startsWith('不该写-')) ? 'backfill' : 'invalid-name'
    const r = listDiaryEntries({ root: REAL_ROOT, date: '2026-11-09' })
    assert.equal(r.ok, false, `真实 2026-11-09 只有被过滤的文件，不许报成功：${JSON.stringify(r).slice(0, 200)}`)
    assert.equal(r.code, 'ONLY_FILTERED', `真实 2026-11-09 必须是 ONLY_FILTERED（不是 NO_ENTRIES），实际 ${r.code}`)
    assert.equal(r.reason, expectReason, `真实 2026-11-09 的 reason 应由文件名推出 ${expectReason}，实际 ${r.reason}`)
    assert.equal(r.filtered, realFiles.length, `filtered 计数必须等于被过滤的文件数 ${realFiles.length}`)
    assert.equal(r.date, '2026-11-09')
    assert.equal(r.limit, 3)
    assert.equal(r.maxChars, 1200)
    assert.deepEqual(Object.keys(r), ['ok', 'code', 'reason', 'error', 'date', 'limit', 'maxChars', 'filtered'], '字段顺序按契约 §17.1')
    if (expectReason === 'backfill') {
      assert.equal(r.error, '2026-11-09 只有被标成『不该写』的补记，没有当天的正式日记')
      assert.equal(r.filteredNames, undefined, 'backfill 档不带 filteredNames')
    } else {
      assert.equal(r.error, '2026-11-09 只有不合格的文件名（已过滤），没有当天的正式日记')
      assert.ok(Array.isArray(r.filteredNames) && r.filteredNames.length <= 5)
    }
    out.r71 = { realDate: '2026-11-09', reason: r.reason, filtered: r.filtered, files: realFiles }
  }

  // ④-2 夹具：目录里只有一个 `notes.txt`（无合格文件）⇒ invalid-name + filteredNames
  const root = mkdtempSync(join(tmpdir(), 'r71-fix-'))
  try {
    mkdirSync(join(root, '2026-11-11'), { recursive: true })
    writeFileSync(join(root, '2026-11-11', 'notes.txt'), '不是 md，会被 FILE_RE 过滤\n')
    const r = listDiaryEntries({ root, date: '2026-11-11' })
    assert.equal(r.code, 'ONLY_FILTERED', `夹具只有 notes.txt 时必须 ONLY_FILTERED，实际 ${JSON.stringify(r)}`)
    assert.equal(r.reason, 'invalid-name')
    assert.equal(r.filtered, 1)
    assert.deepEqual(r.filteredNames, ['notes.txt'], 'invalid-name 档必须给出被过滤的文件名（≤5）')
    assert.equal(r.error, '2026-11-11 只有不合格的文件名（已过滤），没有当天的正式日记')

    // ④-3 NO_ENTRIES 的三种原有情形**一个字节都不许变**（防止顺手把 NO_ENTRIES 也改掉）
    mkdirSync(join(root, '2026-11-10'), { recursive: true })                 // 目录存在但空
    const empty = listDiaryEntries({ root, date: '2026-11-10' })
    assert.equal(empty.code, 'NO_ENTRIES', '空目录必须仍是 NO_ENTRIES')
    assert.equal(empty.error, '2026-11-10 没有日记')
    const missing = listDiaryEntries({ root, date: '1900-01-01' })            // 目录不存在
    assert.equal(missing.code, 'NO_ENTRIES', '不存在的日期必须仍是 NO_ENTRIES')
    assert.equal(missing.error, '1900-01-01 没有日记')
    assert.deepEqual(Object.keys(missing), ['ok', 'code', 'error', 'date', 'limit', 'maxChars'], 'NO_ENTRIES 字段集合不许变')
    const emptyDb = mkdtempSync(join(tmpdir(), 'r71-empty-'))                 // 无 date 且全库空
    try {
      mkdirSync(join(emptyDb, '_import'), { recursive: true })
      const nodate = listDiaryEntries({ root: emptyDb })
      assert.equal(nodate.code, 'NO_ENTRIES', '无 date 且全库空必须仍是 NO_ENTRIES')
      assert.equal(nodate.error, '还没有任何日记')
      assert.equal(nodate.date, null)
    } finally {
      rmSync(emptyDb, { recursive: true, force: true })
    }
    out.r71Fixture = { invalidName: r.filteredNames, emptyDir: empty.code, missingDir: missing.code }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }

  // ④-4（RT-71 C1）**无 date 时永不返回 ONLY_FILTERED**：临时树只放一个日期目录，里面只有 notes.txt。
  // 没有这条，`if (wantDate && !files.length)` 里的 `wantDate &&` 被删掉也没人喊（RT-71 实测变异全绿）。
  const ndRoot = mkdtempSync(join(tmpdir(), 'r71-nodate-'))
  try {
    mkdirSync(join(ndRoot, '2026-11-12'), { recursive: true })
    writeFileSync(join(ndRoot, '2026-11-12', 'notes.txt'), '没有合格文件\n')
    const r = listDiaryEntries({ root: ndRoot })            // ← 故意**不给 date**
    assert.equal(r.ok, false, `无 date + 只有被过滤文件 不许报成功：${JSON.stringify(r).slice(0, 200)}`)
    assert.equal(r.code, 'NO_ENTRIES', `无 date 永不许返回 ONLY_FILTERED，实际 ${JSON.stringify(r)}`)
    assert.equal(r.error, '还没有任何日记')
    assert.equal(r.date, null)
    assert.deepEqual(Object.keys(r), ['ok', 'code', 'error', 'date', 'limit', 'maxChars'], 'NO_ENTRIES 字段集合不许变')
    out.r71NoDate = { code: r.code, error: r.error, date: r.date }
  } finally {
    rmSync(ndRoot, { recursive: true, force: true })
  }

  // ④-5（RT-71 C2）backfill 用**合成夹具**覆盖：真实 2026-11-09 万一被删/改名，这一档也不至于整段 skipped 绿
  const bfRoot = mkdtempSync(join(tmpdir(), 'r71-backfill-'))
  try {
    mkdirSync(join(bfRoot, '2026-11-05'), { recursive: true })
    writeFileSync(join(bfRoot, '2026-11-05', '不该写-补记-000000-00.md'), '---\nid: synth\n---\n\n合成补记\n')
    const r1 = listDiaryEntries({ root: bfRoot, date: '2026-11-05' })
    assert.equal(r1.code, 'ONLY_FILTERED', `合成 backfill 夹具必须 ONLY_FILTERED，实际 ${JSON.stringify(r1)}`)
    assert.equal(r1.reason, 'backfill', `全是「不该写-」开头必须是 backfill，实际 ${JSON.stringify(r1)}`)
    assert.equal(r1.filtered, 1)
    assert.equal(r1.filteredNames, undefined, 'backfill 档不带 filteredNames')
    assert.equal(r1.error, '2026-11-05 只有被标成『不该写』的补记，没有当天的正式日记')
    // 对照：同目录再放一个**别的**非法名 ⇒ 不再是「全部补记」⇒ invalid-name + filtered:2
    writeFileSync(join(bfRoot, '2026-11-05', 'notes.txt'), '不是 md\n')
    const r2 = listDiaryEntries({ root: bfRoot, date: '2026-11-05' })
    assert.equal(r2.reason, 'invalid-name', `混入别的非法名必须 invalid-name（every→some 会在这里红），实际 ${JSON.stringify(r2)}`)
    assert.equal(r2.filtered, 2)
    assert.deepEqual(r2.filteredNames, ['notes.txt', '不该写-补记-000000-00.md'], '升序前 5')
    out.r71Backfill = { synth: r1.reason, filtered: r1.filtered, mixed: r2.reason, mixedFiltered: r2.filtered }
  } finally {
    rmSync(bfRoot, { recursive: true, force: true })
  }
}

console.log(JSON.stringify({ ok: true, test: 'e4-diary-parity', ...out }, null, 1))

/** 小工具：读目录名（只在测试里用，避免顶部 import 让没装 fs 的场景炸） */
function require_readdir(dir) {
  return require('node:fs').readdirSync(dir).filter((n) => /^\d{4}-\d{2}-\d{2}$/.test(n)).sort().reverse()
}

/**
 * 整树 sha256（**相对路径 + 内容**，含文件增删；目录名也进哈希）。
 * 只读用途：不写、不建、不改 mtime（readdir / readFile / Stat 都不改）。
 * 读不到的子项写进哈希而不是跳过 —— 否则「读不到」与「空目录」会算出同一个哈希。
 */
function hashTree(root) {
  const h = require('node:crypto').createHash('sha256')
  const walk = (dir, rel) => {
    let entries = []
    try {
      entries = require('node:fs').readdirSync(dir, { withFileTypes: true })
    } catch {
      h.update(`!unreadable-dir:${rel}\n`)
      return
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const d of entries) {
      const r = rel ? `${rel}/${d.name}` : d.name
      if (d.isDirectory()) {
        h.update(`dir:${r}\u0000`)
        walk(join(dir, d.name), r)
      } else if (d.isFile()) {
        h.update(`file:${r}\u0000`)
        try {
          h.update(require('node:fs').readFileSync(join(dir, d.name)))
        } catch {
          h.update('!unreadable-file')
        }
      } else {
        h.update(`other:${r}\u0000`)
      }
    }
  }
  walk(root, '')
  return h.digest('hex')
}
