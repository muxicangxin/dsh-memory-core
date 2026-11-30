/**
 * P0-A / D1=A′ 隐私回归：dy-digest 里第三方私聊原文一律不进摘要，只留提示行。
 *
 * 契约：docs/process/contracts/events.md §6（D1=A′）
 * 主人身份权威：lib/owner.js lookupOwnerBinding / classifyOwner + lib/config.js resolveOwner().ownerQQ
 * 隔离：全部临时目录；**不打开生产库**（/sdcard/DSHA/记忆/数据、/sdcard/DSHA/生活/数据）。
 */
import assert from 'node:assert'
import { mkdirSync, rmSync } from 'node:fs'
const BASE = '/tmp/dy-dgp-' + process.pid
process.env.DY_MEMORY_DIR = BASE
rmSync(BASE, { recursive: true, force: true }); mkdirSync(BASE, { recursive: true })
const { openDb } = await import('../lib/store/db.js')
const { ensureContactsSchema, seedOwner } = await import('../lib/store/contacts.js')
const { RawArchive } = await import('../lib/ingest/archive.js')
const { buildDigest, classifyQQRoom, roomOf, DIGEST_BUDGET } = await import('../lib/inject/digest.js')

const NOW = 1795826993359 // 固定时钟，避免 12h 窗口漂移
// 全部用占位号码：仓库里不得出现真实主人 QQ（desensitize.test.mjs 会扫源码/测试）
const OWNER_QQ = '1000000001'
const THIRD_QQ = '1000000002'
const HOME = '/sdcard/DSHA/生活/数据/home'
const QQ_ROOT = '/sdcard/DSHA/渠道/qq'
const GROUP = '/sdcard/DSHA/渠道/qq-群/10000000101'
const priv = (id) => `/sdcard/DSHA/渠道/qq-私聊/${id}`

// 三个唯一哨兵串：只有出现在摘要里才可能被断言命中（不可拆词搜索）
const S_THIRD_A = '哨兵第三方甲-Zq7x-明晚见面'
const S_THIRD_B = '哨兵第三方乙-Kw3m-我家楼下'
const S_THIRD_C = '哨兵第三方丙-Rt9p-她回的话'
const S_OWNER = '哨兵主人乙-Yh5v-今天有点累'
const S_HOME = '哨兵家里-看海'
const S_GROUP = '哨兵群里-深夜聊天'
const S_ROOT = '哨兵根房-Ui2n-主人旧话'

/** 临时库 + 造行器（raw_meta 由 RawArchive 建表，与既有测试同法） */
const mkDb = (name) => {
  const dir = `${BASE}/${name}`
  rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true })
  const { db } = openDb(dir)
  new RawArchive({ db, dir: `${dir}/raw`, cwdPrefixes: [], log: { info() {}, warn() {} } })
  try { db.exec("ALTER TABLE raw_meta ADD COLUMN speaker_id TEXT DEFAULT ''") } catch {}
  let seq = 0
  // task-13 合并：person 参数默认 ''（保持 P0-A 的 fail-closed 场景），需要「主人/群友行」时显式给
  db.put = (cwd, role, text, at, person = '') => {
    seq += 1
    db.prepare(`INSERT INTO raw_meta(day,file,line_no,seq,role,speaker,channel,tombstone,chars,raw_text,at,extra,cwd,speaker_id,person_id)
      VALUES('2026-11-28','d/x.md',?,?,?,'','qq',0,?,?,?,'{}',?,'',?)`)
      .run(seq, seq, role, text.length, `10:00:00 [${seq}] ${role}：${text}`, at, cwd, person)
  }
  return db
}

// 主库：生产同款——contact_bindings 里 ownerQQ → contact:owner（阶段 4 权威）
const db = mkDb('main')
ensureContactsSchema(db)
seedOwner(db, { ownerQQ: OWNER_QQ })
// 第三方私聊（陌生人）：user 两条 + 她自己回的一条，原文一律不许进摘要
db.put(priv(THIRD_QQ), 'user', S_THIRD_A, NOW - 1000)
db.put(priv(THIRD_QQ), 'user', S_THIRD_B, NOW - 2000)
db.put(priv(THIRD_QQ), 'self', S_THIRD_C, NOW - 3000)
// 主人本人私聊：应当留在正文
db.put(priv(OWNER_QQ), 'user', S_OWNER, NOW - 4000)
// 家 / 群：断言既有行为没被改坏
// task-13 合并：夹具补 person_id（真实形态本来就有；不补的话按 D11=A「身份未知只计数」不会进正文）
db.put(HOME, 'user', S_HOME, NOW - 5000, 'person:owner')
db.put(GROUP, 'user', S_GROUP, NOW - 6000, 'person:contact:qq:group:10000000101')

const ownerCtx = { owner: { ownerQQ: OWNER_QQ }, trustedDirs: [] }
const d = buildDigest(db, { now: NOW, ...ownerCtx })

// ① 第三方私聊原文不出现（唯一哨兵串断言，含她自己在那间房里的回复）
assert.ok(!d.includes(S_THIRD_A), '第三方 user 原文不得进摘要')
assert.ok(!d.includes(S_THIRD_B), '第三方 user 原文（第二条）不得进摘要')
// task-13 合并（RT-05 修 3 裁定「人级优先」）：她在陌生人私聊里的回话按人粒度算「她」→ **进正文**，
// 不再像 P0-A 那样把它算第三方藏起来（P2 侧用例 ④e 断言的正是这条）。正文里只出现一次、不进提示行。
assert.ok(d.includes(S_THIRD_C), '她在陌生人私聊里的回话按人粒度算她 → 进正文')
assert.equal(d.split(S_THIRD_C).length - 1, 1, '只出现一次（不会被既进正文又计数）')
assert.ok(!(d.split('\n').find((l) => l.includes('第三方私聊')) ?? '').includes(S_THIRD_C), '提示行里不许有她的正文')
const noticeLine = d.split('\n').find((l) => l.startsWith('【第三方私聊')) ?? ''
assert.ok(!noticeLine.includes('哨兵'), '提示行里只有计数和地址，不带任何正文片段')
// ② 提示行存在且计数正确（2 条 user + 1 条 self = 3 条；来源标识=地址）
assert.ok(d.includes(`有 2 条第三方私聊，来自 qq:private:${THIRD_QQ}`), `提示行缺失或计数不对（2 条 user，她的 self 回话按裁定进正文）：${d}`)
assert.ok(d.includes('第三方私聊·原文不进摘要'), '提示行带 D1=A′ 标记')
// ③ 主人私聊仍进正文（走 contact_bindings 权威）
assert.ok(d.includes('【QQ】') && d.includes(S_OWNER), '主人本人私聊应留在正文')
// 既有房间不受影响
assert.ok(d.includes('【家】') && d.includes(S_HOME), '家仍在正文')
assert.ok(d.includes('【群】') && d.includes(S_GROUP), '群仍在正文')
assert.ok(d.length <= DIGEST_BUDGET, `摘要 ≤${DIGEST_BUDGET}，实际 ${d.length}`)
assert.equal(DIGEST_BUDGET, 400, 'DIGEST_BUDGET 语义不变')

// ④ 判定不出 → fail-closed：无 binding、无 ownerQQ 的库里，主人私聊目录也按第三方处理
const dbNoOwner = mkDb('noowner')
dbNoOwner.put(priv(OWNER_QQ), 'user', '哨兵无身份-Wq8z-本应被藏起来', NOW - 1000)
const dNo = buildDigest(dbNoOwner, { now: NOW })
assert.ok(!dNo.includes('哨兵无身份-Wq8z'), '判定不出时不得进正文（fail-closed）')
assert.ok(dNo.includes(`有 1 条第三方私聊，来自 qq:private:${OWNER_QQ}`), `fail-closed 应留提示行：${dNo}`)
assert.equal(classifyQQRoom(priv(OWNER_QQ), { db: dbNoOwner, owner: {}, trustedDirs: [] }).via, 'fail-closed')
assert.equal(classifyQQRoom(priv(OWNER_QQ), { db: null, owner: {}, trustedDirs: [] }).isOwner, false, 'db 缺失也 fail-closed')
// ownerQQ 给了但和房间号不一致 → 第三方
assert.equal(classifyQQRoom(priv(THIRD_QQ), { db: dbNoOwner, owner: { ownerQQ: OWNER_QQ }, trustedDirs: [] }).isOwner, false)
// 绑给了别人（bound-to-other）→ 第三方，不因 ownerQQ 相同而翻案
const dbOther = mkDb('other')
ensureContactsSchema(dbOther)
dbOther.prepare("INSERT INTO contact_bindings(contact_id,channel,account_id,external_id,alias,is_primary,created_at) VALUES('person:contact:qq:999','qq','',?,'别人',0,1)").run(OWNER_QQ)
assert.equal(classifyQQRoom(priv(OWNER_QQ), { db: dbOther, owner: { ownerQQ: OWNER_QQ }, trustedDirs: [] }).isOwner, false, 'binding 明确绑给别人时不算主人')

// ⑤ `渠道/qq` 根（历史 503 行的统一房）：身份靠 classifyOwner/trustedDirs
const dbRoot = mkDb('root')
dbRoot.put(QQ_ROOT, 'user', S_ROOT, NOW - 1000)
const dRootTrusted = buildDigest(dbRoot, { now: NOW, owner: { ownerQQ: OWNER_QQ }, trustedDirs: [HOME, QQ_ROOT] })
assert.ok(dRootTrusted.includes('【QQ】') && dRootTrusted.includes(S_ROOT), '生产 profile 把 /渠道/qq 放进 trustedDirs → 仍算主人房')
const dRootBare = buildDigest(dbRoot, { now: NOW })
assert.ok(!dRootBare.includes(S_ROOT), '没有 trustedDirs 证据时根房 fail-closed，不进正文')
assert.ok(dRootBare.includes('有 1 条第三方私聊，来自 qq:unified'), `根房 fail-closed 应留提示行：${dRootBare}`)

// ⑥ 预算：超预算先裁正文，不裁提示行
const dbBig = mkDb('big')
ensureContactsSchema(dbBig)
seedOwner(dbBig, { ownerQQ: OWNER_QQ })
for (let i = 0; i < 4; i++) dbBig.put(HOME, i % 2 ? 'self' : 'user', `家里第${i}条：` + '今天聊了很多很多'.repeat(4), NOW - 1000 - i, i % 2 ? '' : 'person:owner')
for (let i = 0; i < 4; i++) dbBig.put(GROUP, i % 2 ? 'self' : 'user', `群里第${i}条：` + '群里也聊了很多'.repeat(4), NOW - 2000 - i, i % 2 ? '' : 'person:contact:qq:group:10000000101')
dbBig.put(priv(THIRD_QQ), 'user', S_THIRD_A, NOW - 3000)
const dTight = buildDigest(dbBig, { now: NOW, maxChars: 160, ...ownerCtx })
assert.ok(dTight.length <= 160, `maxChars=160 时摘要应 ≤160，实际 ${dTight.length}：${dTight}`)
assert.ok(dTight.includes(`有 1 条第三方私聊，来自 qq:private:${THIRD_QQ}`), '提示行整段保留（不随正文一起被裁）')
assert.ok(dTight.includes('…'), '正文被裁剪（有省略号）')
assert.ok(!dTight.includes(S_THIRD_A), '裁预算也不能把第三方原文漏进来')

// ⑦ roomOf 兼容导出 + 群/私聊不互相串
assert.deepEqual(roomOf(GROUP), { key: 'group', label: '群' })
assert.deepEqual(roomOf(priv(THIRD_QQ)), { key: 'qq', label: 'QQ' })
assert.equal(roomOf('/sdcard/DSHA/渠道/qq/群_1'), null, '老布局 /渠道/qq/群_* 仍按旧行为不进摘要')
assert.deepEqual(roomOf('/sdcard/DSHA/渠道/qq-私聊/unknown'), { key: 'qq', label: 'QQ' }, '未知对方 id 的私聊房仍归类为 qq（fail-closed 出提示行）')
assert.equal(classifyQQRoom('/sdcard/DSHA/渠道/qq-私聊/unknown', { db: dbNoOwner, owner: {}, trustedDirs: [] }).isOwner, false, '对方 id = unknown 时 fail-closed')

console.log(JSON.stringify({ ok: true, test: 'digest-owner-privacy', digest: d, notice: dTight }))
