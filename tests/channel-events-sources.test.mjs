/**
 * 契约 §18.9-1 / §18.9-3：`dyMemory.channelEvents` 的**来源收窄**与**参数 fail-closed**（RT-74 F1 / K7）。
 *
 * 这个文件存在的理由（不是"顺手补两条"）：
 *   ① `afterId` 是**水位线**在服务侧的投影。写成 `Math.max(0, Number(x) || 0)` 看似稳妥，实为 fail-open：
 *      水位线被写坏（`'abc'` / `-5`）时服务把 afterId 归 0 ⇒ **从最旧那条重放**，
 *      同一条观看每个 tick 重算一次情绪。所以这里钉「非法值必须报错」，不是"能给结果就行"。
 *   ② 抖音渠道下不止「观看」：还有**评论**（`source='douyin_comment'`）。不收窄的话，
 *      S3 一开评论写入，观看读就会把评论当「看过的视频」参与评分（同一视频反复计分）。
 *      收窄必须落在 SQL 里（`json_extract(meta,'$.source') IN (…)`），不是事后过滤。
 *   ③ 收窄谓词（`owner` 或 `contact / douyin:%`）要能证明**排除了**群 scope 行 ——
 *      否则"看着收窄了、实际没生效"（pitfalls §0.8）。
 *
 * 装置纪律：只在 `DY_MEMORY_DIR` 临时目录建库；不碰生产 memory.db。
 */
import assert from 'node:assert'
import { mkdirSync, rmSync } from 'node:fs'

const TMP_DIR = `/tmp/dy-channel-sources-${process.pid}`
process.env.DY_MEMORY_DIR = TMP_DIR
rmSync(TMP_DIR, { recursive: true, force: true })
mkdirSync(TMP_DIR, { recursive: true })

const { openDb } = await import('../lib/store/db.js')
const { insertMemory } = await import('../lib/store/memories.js')
const { CHANNEL_SOURCES, createMemoryService } = await import('../lib/service.js')
const { scopeForSession } = await import('../lib/scope.js')

const OWNER_CWD = '/sdcard/DSHA/生活/数据/home'
const { db } = openDb(TMP_DIR)
const warns = []
const log = { info() {}, warn: (m) => warns.push(String(m)) }
const svc = createMemoryService({
  db,
  cfg: {},
  log,
  dataDir: TMP_DIR,
  isOwnerHeader: (h) => String(h?.cwd ?? '') === OWNER_CWD,
  scopeForHeader: (h) => scopeForSession({ cwd: String(h?.cwd ?? ''), sessionId: String(h?.id ?? ''), isOwner: String(h?.cwd ?? '') === OWNER_CWD }),
  hasColumn: () => true,
  insertMemory,
  recallFn: async () => [],
  getVectors: () => new Map(),
  getMonitor: () => null,
  getPersona: () => null,
  lastUserMessageAt: () => null,
  now: () => Date.now(),
})
const PLUGIN = { origin: 'plugin', plugin: 'dsh-persona-core' }
const WATCH = ['douyin_watch', 'douyin_download']

const T0 = 1795000000000
/** 造一条记忆：可控 source（写进 meta JSON）/ scope。 */
const seed = async ({ text, source = 'douyin_watch', scopeType = 'owner', scopeId = '', at = T0, channel = 'douyin' }) => {
  const metaJson = JSON.stringify({ source })
  const id = Number(await insertMemory(db, {
    kind: 'episode', text, layer: 'auto', scopeType, scopeId,
    sourceChannel: channel, sourceTs: at, extractorVersion: 'test-v1', confidence: 1, createdAt: at,
  }))
  db.prepare('UPDATE memories SET status=?, kind=?, source_channel=?, scope_type=?, scope_id=?, source_ts=?, meta=? WHERE id=?')
    .run('active', 'episode', channel, scopeType, scopeId, at, metaJson, id)
  return id
}

const ids = (r) => r.items.map((x) => x.id)
const out = { ok: true, test: 'channel-events-sources' }

/* ── 0. 常量：本渠道登记的来源 ───────────────────────────────────── */

assert.deepEqual([...CHANNEL_SOURCES.douyin], ['douyin_watch', 'douyin_download', 'douyin_comment'], 'douyin 只登记这三类来源')
out.constants = 'ok'

/* ── 1. afterId 非法 ⇒ E_INVALID_ARG（不许静默归 0 重放；类型严格，不做聪明转换） ── */

const idWatch = await seed({ text: '看过抖音视频《甲》今天太开心了', source: 'douyin_watch', at: T0 })
const idDl = await seed({ text: '看过抖音视频《乙》好喜欢', source: 'douyin_download', at: T0 + 1000 })
const idComment = await seed({ text: '评论了一条抖音《丙》', source: 'douyin_comment', at: T0 + 2000 })

// 两档都在这里钉住：
//   (a) 旧口径就已拒的（非数字 / 负数 / 非有限 / 对象）；
//   (b) 曾被 `Number()` 静默「转换成功」的（''、纯空白、数组、布尔、数字字符串）—— 现在同样必须拒。
// 谁把 `typeof rawAfter !== 'number'` 那一层去掉，(b) 会立刻变绿并重放存量。
const BAD_AFTER_IDS = [
  'abc', -5, -0.5, Number.NaN, Number.POSITIVE_INFINITY, {},   // (a) 已拒（6 档）
  '', '   ', [], true, false,                                  // (b) 新拒（5 档）
  '83', '0', '-1',                                             // (b) 数字字符串一律不转换
]
for (const bad of BAD_AFTER_IDS) {
  const shown = typeof bad === 'string' ? JSON.stringify(bad) : String(bad)
  const r = await svc.channelEvents({ channel: 'douyin', afterId: bad, limit: 5, header: PLUGIN })
  assert.equal(r.ok, false, `afterId=${shown} 必须拒绝，实际 ${JSON.stringify(r)}`)
  assert.equal(r.code, 'E_INVALID_ARG', `afterId=${shown} 应 E_INVALID_ARG，实际 ${r.code}`)
  assert.deepEqual(r.items, [], `afterId=${shown} 拒绝时空集（静默归 0 会把存量重放）`)
}
// 正向：省略 与 数字 0 仍合法（fail-closed 不能把合法调用一起关掉）
const omitted = await svc.channelEvents({ channel: 'douyin', limit: 50, header: PLUGIN })
assert.equal(omitted.ok, true, `省略 afterId 仍合法，实际 ${JSON.stringify(omitted)}`)
assert.deepEqual(ids(omitted), [idWatch, idDl, idComment], '省略 afterId = 0：全给')
const zero = await svc.channelEvents({ channel: 'douyin', afterId: 0, limit: 50, header: PLUGIN })
assert.equal(zero.ok, true, 'afterId=0（数字）仍合法')
assert.deepEqual(ids(zero), [idWatch, idDl, idComment], 'afterId=0 数字与省略同义')
out.afterIdStrict = 'ok'

/* ── 2. sources 收窄：评论不许混进「观看」 ─────────────────────────── */

const watchOnly = await svc.channelEvents({ channel: 'douyin', afterId: 0, limit: 50, sources: WATCH, header: PLUGIN })
assert.equal(watchOnly.ok, true, `sources 合法时应可读，实际 ${JSON.stringify(watchOnly)}`)
assert.deepEqual(ids(watchOnly), [idWatch, idDl], '观看读只该拿到 watch/download 两条，评论那条必须被挡住')
assert.ok(!ids(watchOnly).includes(idComment), '评论来源不得出现在观看读里')

const allSources = await svc.channelEvents({ channel: 'douyin', afterId: 0, limit: 50, header: PLUGIN })
assert.deepEqual(ids(allSources), [idWatch, idDl, idComment], '不给 sources ⇒ 不收窄（旧调用方行为不变）')

// 2b. `meta` 不是合法 JSON ⇒ 给了 sources 时**不返回**（契约 §18.9-1/18.9-3 的 json_valid 守卫），
//     且不许把「JSON 解析失败」变成整次查询失败（裸 json_extract 在 SQLite 里会抛 malformed JSON ⇒ E_QUERY）
const idBadJson = await seed({ text: '看过抖音视频《丁》meta 坏了', at: T0 + 2500 })
db.prepare("UPDATE memories SET meta='{not json' WHERE id=?").run(idBadJson)
const withBad = await svc.channelEvents({ channel: 'douyin', afterId: 0, limit: 50, sources: WATCH, header: PLUGIN })
assert.equal(withBad.ok, true, `坏 meta 不得让整次查询失败，实际 ${JSON.stringify(withBad)}`)
assert.ok(!ids(withBad).includes(idBadJson), '坏 meta 的行在给了 sources 时不返回（不猜它算哪一类）')
const noSources = await svc.channelEvents({ channel: 'douyin', afterId: 0, limit: 50, header: PLUGIN })
assert.ok(ids(noSources).includes(idBadJson), '不给 sources 时不按来源过滤，坏 meta 行照常返回（口径可区分）')

// maxId 与 items 用**同一个**谓词（F5 口径）：收窄后 maxId 也只看 watch/download
assert.equal(watchOnly.maxId, idDl, `收窄后 maxId 应为本谓词下的最大 id=${idDl}，实际 ${watchOnly.maxId}`)
out.sources = 'ok'

/* ── 3. sources 非法 ⇒ E_INVALID_ARG（白名单不许自由透传） ─────────── */

const badSources = [
  [],                       // 空数组：等于「什么都不给」但又声称收窄 ⇒ 拒
  'douyin_watch',           // 非数组
  ['nope'],                 // 未登记
  [''],                     // 空串
  ['douyin_watch', 123],    // 数字会被转成 '123' ⇒ 不在白名单
]
for (const bad of badSources) {
  const r = await svc.channelEvents({ channel: 'douyin', sources: bad, header: PLUGIN })
  assert.equal(r.ok, false, `sources=${JSON.stringify(bad)} 必须拒绝，实际 ${JSON.stringify(r)}`)
  assert.equal(r.code, 'E_INVALID_ARG', `sources=${JSON.stringify(bad)} 应 E_INVALID_ARG，实际 ${r.code}`)
}
out.sourcesStrict = 'ok'

/* ── 4. scope 谓词真的把人挡在外面（不是"看着收窄"） ──────────────── */

const idGroupScope = await seed({ text: '抖音渠道但群 scope（不该出现）', scopeType: 'group', scopeId: 'qq:70000000001', at: T0 + 3000 })
const idOtherContact = await seed({ text: '抖音渠道但 QQ 联系人 scope（不该出现）', scopeType: 'contact', scopeId: 'qq:20000000003', at: T0 + 4000 })
const idDouyinContact = await seed({ text: '抖音房联系人 scope（该出现）', scopeType: 'contact', scopeId: 'douyin:9200000001', at: T0 + 5000 })

const scoped = await svc.channelEvents({ channel: 'douyin', afterId: idComment, limit: 50, header: PLUGIN })
assert.ok(!ids(scoped).includes(idGroupScope), `群 scope 行必须被 SQL 挡掉，实际 ${JSON.stringify(ids(scoped))}`)
assert.ok(!ids(scoped).includes(idOtherContact), `别的联系人 scope 行必须被挡掉，实际 ${JSON.stringify(ids(scoped))}`)
assert.ok(ids(scoped).includes(idDouyinContact), `抖音房（contact / douyin:%）该出现，实际 ${JSON.stringify(ids(scoped))}`)
out.scope = 'ok'

/* ── 5. 放行面没变宽：写白名单 / 日记读白名单成员仍拒 ─────────────── */

for (const plugin of ['dsh-autonomy', 'dsh-channel-bridge']) {
  const r = await svc.channelEvents({ channel: 'douyin', header: { origin: 'plugin', plugin } })
  assert.equal(r.code, 'E_PERMISSION', `${plugin} 不该被渠道读白名单放行，实际 ${r.code}`)
}
assert.ok(warns.length > 0, '拒绝必须留 warn（不许静默）')
out.allowlist = 'ok'

db.close()
console.log(JSON.stringify(out))
