/**
 * M-002 AC-1：首屏去噪 —— buildSessionIndex() 只放会话经历，附件零信息占位不占首屏。
 *
 * 判据来源：docs/process/input/M-002-需求核对件.md（唯一验收依据）AC-1 / R-07 / L-01 / L-02。
 * 测试纪律：只读源码、不改源码；库一律建在 /tmp 临时目录（DY_MEMORY_DIR），不打开生产库。
 * 边界：AC-1 的核心不是「占位被挡」而是「**过滤先于 LIMIT**」——被挡行若仍占槽，真实经历会被挤出。
 *      所以本文件对每个用例都先做装置自检：naive 的 LIMIT 查询必须先把被挡行排到前面，
 *      否则该用例测不到「后过滤」缺陷。
 *
 * @prd M-002
 * @prdVersion 2026-11-25
 */
import { test } from 'node:test'
import assert from 'node:assert'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const DIR = join('/tmp', 'm002-si-' + process.pid)
process.env.DY_MEMORY_DIR = DIR
rmSync(DIR, { recursive: true, force: true })
mkdirSync(DIR, { recursive: true })

const { openDb } = await import('../lib/store/db.js')
const { insertMemory } = await import('../lib/store/memories.js')
const {
  buildSessionIndex,
  INJECTABLE_EPISODE_KINDS,
  PLACEHOLDER_TEXT_PATTERNS,
} = await import('../lib/inject/session-index.js')

const BASE = 1_760_000_000_000
let dbSeq = 0
const freshDb = () => openDb(join(DIR, 'db-' + (++dbSeq))).db

let rowSeq = 0
/** 用唯一文本插入一行；createdAt 显式给，避免用例依赖墙钟。 */
const addRow = async (db, text, {
  kind = 'episode', createdAt = null, meta = {}, scope = 'owner', status = 'active', validTo = null,
} = {}) => insertMemory(db, {
  kind,
  text,
  createdAt: createdAt ?? (BASE + (++rowSeq)),
  meta,
  scopeType: scope,
  scopeId: scope === 'group' ? 'g-test' : '',
  status,
  validTo,
})

const PLACEHOLDER_TEXTS = [
  '图片附件（无文字）',
  '视频附件（无可读文字）',
  '语音附件（未转写，可手动补 .txt）',
]

const outLines = (out) => String(out ?? '').split('\n').filter(Boolean)

test('首屏去噪：5 条更新占位 + 3 类占位 + 带字图片 + 2 条真实 ⇒ 只含真实（AC-1）', async () => {
  // @case TC-M002-01
  const db = freshDb()
  const r1 = await addRow(db, '真实经历·周末带主人去看海', { createdAt: BASE + 1_000 })
  const r2 = await addRow(db, '真实经历·帮主人搬家到新房子', { createdAt: BASE + 2_000 })
  // 三类占位（老库里已有的 episode 行：无 meta 标记，只剩文案族可挡）
  await addRow(db, PLACEHOLDER_TEXTS[0], { createdAt: BASE + 3_000 })
  await addRow(db, PLACEHOLDER_TEXTS[1], { createdAt: BASE + 4_000 })
  await addRow(db, PLACEHOLDER_TEXTS[2], { createdAt: BASE + 5_000 })
  // 带字图片：OCR 有字，但 meta.multimodal=true ⇒ 仍是附件描述，不进首屏
  const withTextImage = await addRow(db, '[图片] 海报上写着我们一起去看海', {
    createdAt: BASE + 7_000,
    meta: { multimodal: true, path: '/tmp/m002-img.png', type: 'image' },
  })
  // 5 条**更新**的占位：naive 的 LIMIT 3 会先被它们占满
  for (let i = 0; i < 5; i++) {
    await addRow(db, `图片附件（无文字）`, {
      createdAt: BASE + 9_000 + i,
      meta: { multimodal: true, path: `/tmp/m002-new-${i}.png`, type: 'image' },
    })
  }

  // 装置自检：改造前的 naive 查询（无过滤）top3 必须全是被挡的占位，
  // 否则「过滤先于 LIMIT」在这个 fixture 上测不出来（会退化成恒绿）。
  const naive = db.prepare(`SELECT text FROM memories
    WHERE kind='episode' AND status='active' AND scope_type='owner' AND (valid_to IS NULL OR valid_to>?)
    ORDER BY created_at_epoch DESC LIMIT 3`).all(BASE + 999_999)
  assert.equal(naive.length, 3, '自检：fixture 里应该有 3 条以上可被 naive 查询取到的行')
  assert.ok(
    naive.every((r) => PLACEHOLDER_TEXTS.some((p) => String(r.text).includes(p))),
    `自检：naive top3 必须全是占位，否则本用例测不出「后过滤」缺陷；实际 ${JSON.stringify(naive.map((r) => r.text))}`,
  )

  const out = buildSessionIndex(db, { now: BASE + 999_999 })
  assert.ok(out.startsWith('【跨会话经历】'), '应有块头')
  assert.ok(out.endsWith('【跨会话经历结束】'), '应有块尾')
  assert.ok(out.includes('真实经历·周末带主人去看海'), '真实经历 1 必须仍在（过滤不能把它挤掉）')
  assert.ok(out.includes('真实经历·帮主人搬家到新房子'), '真实经历 2 必须仍在')
  for (const p of PLACEHOLDER_TEXTS) assert.ok(!out.includes(p), `占位不应出现：${p}`)
  assert.ok(!out.includes('[图片] 海报上写着我们一起去看海'), 'meta.multimodal=true 的带字图片不进首屏')
  // 只有块头 + 2 条真实 + 块尾，没有多出来的占位行
  assert.equal(outLines(out).length, 4, `应为头+2条+尾，实际 ${outLines(out).length} 行：${JSON.stringify(outLines(out))}`)
  // 带字图片的数据没丢（recall/hits 仍按 kind='episode' 能取到）
  const imgRow = db.prepare('SELECT kind,meta FROM memories WHERE id=?').get(withTextImage)
  assert.equal(imgRow.kind, 'episode', '带字图片仍以 episode 落库（首屏只是不注入，不删数据）')
  assert.match(String(imgRow.meta), /"multimodal":true/, '带字图片应带 multimodal 标记')
  db.close()
})

test('LIMIT 边界：episodes=1 取最新真实、episodes=0 不产 episode 段（AC-1）', async () => {
  // @case TC-M002-02
  const db = freshDb()
  await addRow(db, '真实经历·较早的那条', { createdAt: BASE + 1_000 })
  await addRow(db, '真实经历·最近的那条', { createdAt: BASE + 2_000 })
  for (let i = 0; i < 3; i++) {
    await addRow(db, PLACEHOLDER_TEXTS[0], { createdAt: BASE + 9_000 + i })
  }
  const one = buildSessionIndex(db, { episodes: 1, agreements: 0, now: BASE + 999_999 })
  assert.ok(one.includes('真实经历·最近的那条'), 'episodes=1 时应取到「最新的真实」而不是占位')
  assert.ok(!one.includes('真实经历·较早的那条'), 'episodes=1 时只放 1 条')
  assert.ok(!one.includes(PLACEHOLDER_TEXTS[0]), 'episodes=1 也不能放占位')
  const zero = buildSessionIndex(db, { episodes: 0, agreements: 0, now: BASE + 999_999 })
  assert.equal(zero, '', 'episodes=0 且无约定/待办时应返回空串')
  db.close()
})

test('不挡非多模态的含文字短事实：短 episode 与 "multimodal":false 照常进首屏（AC-1 / R-07）', async () => {
  // @case TC-M002-03
  const db = freshDb()
  await addRow(db, '今天看了海', { createdAt: BASE + 1_000 })                       // 短事实：不能按长度挡
  const falseId = await addRow(db, '真实经历·"multimodal":false 不是附件标记', { createdAt: BASE + 2_000 })
  db.prepare('UPDATE memories SET meta=? WHERE id=?').run('{"multimodal":false,"note":"手工行"}', falseId)
  await addRow(db, '真实经历·一条普通的长经历，讲的是主人和汐一起把插件文档重新整理了一遍', { createdAt: BASE + 3_000 })
  const out = buildSessionIndex(db, { episodes: 3, agreements: 0, now: BASE + 999_999 })
  assert.ok(out.includes('今天看了海'), '短 episode 不许被任何长度/重要度闸挡掉（R-07）')
  assert.ok(out.includes('"multimodal":false 不是附件标记'), '"multimodal":false 不应被误伤')
  assert.ok(out.includes('一条普通的长经历'), '普通长 episode 照常进首屏')
  assert.ok(!out.includes('图片附件'), '没有占位文案时应干净')
  db.close()
})

test('三类占位文案族与类型白名单是导出常量，且白名单只含 episode（AC-1）', () => {
  // @case TC-M002-04
  assert.deepEqual([...INJECTABLE_EPISODE_KINDS], ['episode'], '可注入首屏的类型白名单应只有 episode')
  assert.equal(PLACEHOLDER_TEXT_PATTERNS.length, 3, '占位文案族应有 3 条（图片/视频/语音）')
  // 与 lib/multimodal.js 的兜底文案逐字对应（语音允许是前缀，历史文案带后缀）
  assert.ok(PLACEHOLDER_TEXT_PATTERNS.includes('图片附件（无文字）'))
  assert.ok(PLACEHOLDER_TEXT_PATTERNS.includes('视频附件（无可读文字）'))
  assert.ok(PLACEHOLDER_TEXT_PATTERNS.some((p) => '语音附件（未转写，可手动补 .txt）'.startsWith(p)), '语音占位应按前缀匹配')
  for (const p of PLACEHOLDER_TEXT_PATTERNS) assert.ok(p.length > 0 && p.length <= 40, `占位模式应是短文案：${p}`)
})

test('类型白名单：fact/todo/skill/relation 再新也进不了首屏（AC-1）', async () => {
  // @case TC-M002-05
  const db = freshDb()
  await addRow(db, '真实经历·唯一一条 episode', { kind: 'episode', createdAt: BASE + 1_000 })
  await addRow(db, '短事实·主人喜欢看海', { kind: 'fact', createdAt: BASE + 9_000 })
  await addRow(db, '待办·周末去买菜', { kind: 'todo', createdAt: BASE + 9_100 })
  await addRow(db, '做法·装插件先查插件市场', { kind: 'skill', createdAt: BASE + 9_200 })
  await addRow(db, '关系·主人和汐', { kind: 'relation', createdAt: BASE + 9_300 })
  const out = buildSessionIndex(db, { episodes: 3, agreements: 0, now: BASE + 999_999 })
  assert.ok(out.includes('真实经历·唯一一条 episode'), 'episode 应进入首屏')
  for (const t of ['短事实·主人喜欢看海', '待办·周末去买菜', '做法·装插件先查插件市场', '关系·主人和汐']) {
    assert.ok(!out.includes(t), `非 experience 类型不应进首屏：${t}`)
  }
  db.close()
})

test('老闸不放宽：非 active / 非 owner scope / 已失效 episode 仍被挡（AC-1 回归面）', async () => {
  // @case TC-M002-06
  const db = freshDb()
  await addRow(db, '真实经历·仍然有效', { createdAt: BASE + 1_000, validTo: BASE + 5_000_000 })
  await addRow(db, '不该出现·已删除', { createdAt: BASE + 9_000, status: 'deleted' })
  await addRow(db, '不该出现·群 scope', { createdAt: BASE + 9_100, scope: 'group' })
  await addRow(db, '不该出现·有效期已过', { createdAt: BASE + 9_200, validTo: BASE + 2_000 })
  const out = buildSessionIndex(db, { episodes: 3, agreements: 0, now: BASE + 999_999 })
  assert.ok(out.includes('真实经历·仍然有效'), '有效的 owner episode 应在')
  assert.ok(!out.includes('不该出现'), 'status/scope/valid_to 闸必须与改造前一致')
  db.close()
})

test('meta 脏数据不炸：旧格式带空格 multimodal 被挡，非法 JSON 行照常出（AC-1）', async () => {
  // @case TC-M002-07
  const db = freshDb()
  const legacy = await addRow(db, '老格式带空格的图片行', { createdAt: BASE + 1_000 })
  db.prepare('UPDATE memories SET meta=? WHERE id=?').run('{"multimodal": true, "path": "/tmp/x.png"}', legacy)
  const dirty = await addRow(db, 'meta 是坏 JSON 的真实经历', { createdAt: BASE + 2_000 })
  db.prepare('UPDATE memories SET meta=? WHERE id=?').run('{not-json', dirty)
  const out = buildSessionIndex(db, { episodes: 3, agreements: 0, now: BASE + 999_999 })
  assert.ok(!out.includes('老格式带空格的图片行'), '历史带空格 "multimodal": true 也要挡（LIKE 覆盖两种写法）')
  assert.ok(out.includes('meta 是坏 JSON 的真实经历'), '脏 JSON 不能让整段查询抛错（COALESCE + LIKE 兜底）')
  db.close()
})
