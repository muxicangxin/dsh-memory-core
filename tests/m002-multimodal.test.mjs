/**
 * M-002 AC-1（写入侧）：scanMultimodal —— OCR/转写为空的附件不写 kind='episode'，
 * 只留 meta(k/v) 扫描标记；二次扫描不重跑外部命令。
 *
 * 判据来源：docs/process/input/M-002-需求核对件.md AC-1 / §4（multimodal.js:50/100）/ §6 S1。
 * 依赖处理：**不依赖本机 tesseract / ffmpeg**——在临时目录放同名桩件（可执行 sh），
 *          把该目录 prepend 到 PATH，用调用计数文件证明「跑了/没跑」，因此机器没装 OCR
 *          或装了也会得到同一结论（外部依赖不进判据）。
 * 隔离：库与附件全部在 /tmp 进程私有目录，不打开生产库。
 *
 * @prd M-002
 * @prdVersion 2026-11-25
 */
import { test } from 'node:test'
import assert from 'node:assert'
import { mkdirSync, rmSync, writeFileSync, chmodSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join('/tmp', 'm002-mm-' + process.pid)
const DIR = join(ROOT, 'db')
const ATT = join(ROOT, 'att')
const STUB = join(ROOT, 'stub')
process.env.DY_MEMORY_DIR = DIR
rmSync(ROOT, { recursive: true, force: true })
mkdirSync(ATT, { recursive: true })
mkdirSync(STUB, { recursive: true })
mkdirSync(DIR, { recursive: true })

// —— 外部命令桩件：tesseract / ffmpeg 的替身（不调用真二进制）——
const TESS_CALLS = join(STUB, 'tesseract.calls')
const FFMPEG_CALLS = join(STUB, 'ffmpeg.calls')
writeFileSync(join(STUB, 'tesseract'), [
  '#!/bin/sh',
  `echo "$@" >> "${TESS_CALLS}"`,
  `if [ -f "${STUB}/tesseract.out" ]; then cat "${STUB}/tesseract.out"; fi`,
  'exit 0',
  '',
].join('\n'))
chmodSync(join(STUB, 'tesseract'), 0o755)
writeFileSync(join(STUB, 'ffmpeg'), [
  '#!/bin/sh',
  `echo "$@" >> "${FFMPEG_CALLS}"`,
  'last=""',
  'for a in "$@"; do last="$a"; done',
  'dir=$(dirname "$last")',
  'touch "$dir/f_01.png" "$dir/f_02.png" "$dir/f_03.png"',
  'exit 0',
  '',
].join('\n'))
chmodSync(join(STUB, 'ffmpeg'), 0o755)
process.env.PATH = `${STUB}:${process.env.PATH ?? ''}`

const countLines = (p) => (existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter(Boolean).length : 0)

const { openDb } = await import('../lib/store/db.js')
const { scanMultimodal } = await import('../lib/multimodal.js')
const { buildSessionIndex } = await import('../lib/inject/session-index.js')

const { db } = openDb(DIR)
// raw_meta 不在 schema.js：由 RawArchive 构造器建（与生产同路径），再补迁移列
const { RawArchive } = await import('../lib/ingest/archive.js')
new RawArchive({ db, dir: join(DIR, 'raw'), cwdPrefixes: ['/tmp/m002-cwd'], log: { info() {}, warn() {} } })
db.exec("ALTER TABLE raw_meta ADD COLUMN speaker_id TEXT DEFAULT ''")

// 附件：3 个「空」（图片/视频/语音 + 另一个看起来像文本的图，用于非空对照）+ 2 个有字
const blankImg = join(ATT, 'blank.png')
const clipVid = join(ATT, 'clip.mp4')
const voiceWav = join(ATT, 'voice.wav')
const posterImg = join(ATT, '海报.png')
const voiceTxt = join(ATT, '有转写.wav')
for (const [p, body] of [
  [blankImg, 'not-a-real-png'], [clipVid, 'not-a-real-mp4'], [voiceWav, 'not-a-real-wav'],
  [posterImg, 'not-a-real-png'], [voiceTxt, 'not-a-real-wav'],
]) writeFileSync(p, body)
writeFileSync(`${posterImg}.txt`, '海报上写着：周末一起去看海')
writeFileSync(`${voiceTxt}.txt`, '主人说晚上想喝汤')

const putRaw = (rawText, at) => {
  const info = db.prepare(`INSERT INTO raw_meta(day,file,line_no,seq,role,speaker,channel,tombstone,chars,raw_text,at,extra,cwd,speaker_id)
    VALUES('2026-11-25','d/s-mm.md',1,1,'user','','qq',0,?,?,?,'{}','/tmp/m002-cwd','')`).run(rawText.length, rawText, at)
  return Number(info.lastInsertRowid)
}
// 一行内三个空附件（图片/视频/语音）；另两行各一个「有字」附件
putRaw(`[图片] ${blankImg}\n[视频] ${clipVid}\n[语音] ${voiceWav}`, 1000)
putRaw(`[图片] ${posterImg}`, 2000)
putRaw(`[语音] ${voiceTxt}`, 3000)

const episodeCount = () => Number(db.prepare("SELECT COUNT(*) c FROM memories WHERE kind='episode'").get().c)
const markerCount = () => Number(db.prepare("SELECT COUNT(*) c FROM meta WHERE k LIKE 'mm:%'").get().c)

test('三类型空 OCR/转写：dryRun 只预演、不写 memories 也不留标记（AC-1）', async () => {
  // @case TC-M002-08
  const r = await scanMultimodal({ db, dryRun: true, now: 9_999_999 })
  assert.equal(r.ok, true)
  assert.equal(r.found, 5, '5 个附件都应被发现')
  assert.equal(r.inserted, 0, 'dryRun 不许写库')
  assert.equal(r.skippedEmpty, 0, 'dryRun 不落写入，skippedEmpty 不应计数（预演语义）')
  assert.equal(episodeCount(), 0, 'dryRun 后不应有任何 episode')
  assert.equal(markerCount(), 0, 'dryRun 后不应有扫描标记')
  const empties = r.items.filter((x) => x.empty)
  assert.equal(empties.length, 3, '空附件应为 3 个（图片/视频/语音）')
  assert.deepEqual([...new Set(empties.map((x) => x.type))].sort(), ['audio', 'image', 'video'], '三类型都判空')
})

test('三类型空附件：不写 kind=episode、只留 k/v 标记，有字附件照常落 episode（AC-1）', async () => {
  // @case TC-M002-09
  const tessBefore = countLines(TESS_CALLS)
  const ffmpegBefore = countLines(FFMPEG_CALLS)
  const r = await scanMultimodal({ db, dryRun: false, now: 9_999_999 })
  assert.equal(r.ok, true)
  assert.equal(r.found, 5)
  assert.equal(r.inserted, 2, '只有 2 个「有字」附件应落 memories')
  assert.equal(r.skippedEmpty, 3, '三个空附件应计为 skippedEmpty')
  assert.equal(episodeCount(), 2, '空附件不写 episode —— 库里只应有 2 条（有字的）')
  // 3 个空附件 + 2 个有字附件都留 k/v 标记（空附件靠它跳过重扫；有字附件同样标记避免重复入库）
  assert.equal(markerCount(), 5, '5 个被扫到的附件都应留 meta mm:* 标记')
  // 空附件一行都没进 memories（按兜底文案断言，不按类型猜）
  const placeholderRows = Number(db.prepare(`SELECT COUNT(*) c FROM memories
    WHERE text LIKE '%图片附件（无文字）%' OR text LIKE '%视频附件（无可读文字）%' OR text LIKE '%语音附件（未转写%'`).get().c)
  assert.equal(placeholderRows, 0, '占位文案不应出现在 memories')
  // 有字的两条带 meta.multimodal=true（首屏侧靠这个标记挡）
  const rows = db.prepare("SELECT text,meta FROM memories WHERE kind='episode' ORDER BY id").all()
  assert.equal(rows.length, 2)
  for (const row of rows) {
    assert.match(String(row.meta), /"multimodal":true/, `有字附件应带 multimodal 标记：${row.text}`)
  }
  assert.ok(rows.some((x) => String(x.text).includes('周末一起去看海')), '图片 OCR（此处走 sidecar）文字应落库')
  assert.ok(rows.some((x) => String(x.text).includes('晚上想喝汤')), '语音转写文字应落库')
  // 外部命令确实被调过：图片 1 次 OCR + 视频 3 帧 OCR = 4 次；sidecar 的两条不调 OCR
  assert.equal(countLines(TESS_CALLS) - tessBefore, 4, 'tesseract 应被调用 4 次（1 图片 + 3 视频帧），sidecar 命中不调')
  assert.equal(countLines(FFMPEG_CALLS) - ffmpegBefore, 1, '本次扫描视频应抽帧一次')
})

test('二次扫描不重跑：k/v 标记命中即跳过，外部命令调用数不增（AC-1）', async () => {
  // @case TC-M002-10
  const tessBefore = countLines(TESS_CALLS)
  const ffmpegBefore = countLines(FFMPEG_CALLS)
  const r = await scanMultimodal({ db, dryRun: false, now: 9_999_999 })
  assert.equal(r.found, 0, '第二次扫描应全部被 k/v 标记跳过（found=0）')
  assert.equal(r.inserted, 0)
  assert.equal(r.skippedEmpty, 0)
  assert.equal(countLines(TESS_CALLS), tessBefore, '第二次扫描不许重跑 OCR')
  assert.equal(countLines(FFMPEG_CALLS), ffmpegBefore, '第二次扫描不许重跑抽帧')
  assert.equal(episodeCount(), 2, '第二次扫描不应新增 episode')
})

test('有字附件仍可检索、但不进首屏（AC-1：数据不丢、首屏只是不注入）', async () => {
  // @case TC-M002-11
  const ep = db.prepare("SELECT id,text FROM memories WHERE kind='episode' ORDER BY id").all()
  assert.equal(ep.length, 2, 'episode 数据应仍在（首屏过滤不等于删数据）')
  const imgRow = ep.find((x) => String(x.text).includes('周末一起去看海'))
  const voiceRow = ep.find((x) => String(x.text).includes('晚上想喝汤'))
  assert.ok(imgRow && voiceRow, '两条有字附件都应落库')
  const out = buildSessionIndex(db, { episodes: 3, agreements: 0 })
  assert.equal(out, '', '库里只有带 meta.multimodal 的附件行时，首屏应为空（附件不是跨会话经历）')
  // 直接验证首屏闸：把图片那条的 meta 去掉（模拟「真实经历」），它就能进首屏
  db.prepare('UPDATE memories SET meta=? WHERE id=?').run('{}', imgRow.id)
  const after = buildSessionIndex(db, { episodes: 3, agreements: 0 })
  assert.ok(after.includes('周末一起去看海'), '去掉 multimodal 标记后同一行应能进首屏（证明挡的是标记而非文案）')
  assert.ok(!after.includes('晚上想喝汤'), '另一条仍带 multimodal 标记 → 仍不进首屏')
})
