/**
 * S6 批次单测（2026-11-26）
 * 覆盖：S6-0 原话永久保留（0/负数=不清理，30 天行为不变）
 *       S6-1 预算默认值 + 块长精确计算（旧 +2 估算会超 maxChars）
 *       S6-2 kind tie-break（±0.05 内按 relation/preference/episode > fact > skill/todo）
 *       S6-3 新房间前 3 轮 20 次/3000 字，turn 4 恢复 10 次/2000 字
 *       S6-5 模糊指代只放大 query（5 条/220 字，总预算 600 不变）
 * 全程隔离 /tmp 目录；不读生产 config、不碰生产库。
 */
import assert from 'node:assert'
import { rmSync, mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from '../lib/store/db.js'
import { RawArchive } from '../lib/ingest/archive.js'
import { DEFAULTS, PROVENANCE_DEFAULTS } from '../lib/config.js'
import {
  buildHits, buildHitsBlock, buildHitQuery, shouldInject, createHitState,
  orderHitsForInjection, isFuzzyRecall, FUZZY_RECALL_PATTERNS,
  FUZZY_MAX_USERS, FUZZY_USER_CHARS,
} from '../lib/inject/hits.js'

const DIR = '/tmp/dy-s6-batch-' + process.pid
rmSync(DIR, { recursive: true, force: true })
const { db } = openDb(DIR)
const logLines = []
const log = { info: (m) => logLines.push(String(m)), warn: (m) => logLines.push('WARN ' + m) }
const out = { ok: true, test: 's6-memory-batch' }
const mk = (kind, rel, text) => ({ kind, text, scores: { keyword: rel } })

// ── S6-0：retentionDays <= 0 = 永久保留；30 天行为不变 ─────────────────────
{
  const rawDir = join(DIR, 'raw')
  mkdirSync(join(rawDir, '2020-01-01'), { recursive: true })
  writeFileSync(join(rawDir, '2020-01-01', 'a.md'), 'old')
  const keep = new RawArchive({ db, dir: rawDir, log })
  assert.equal(keep.retentionDays, 0, '默认 retentionDays=0（永久保留）')
  assert.equal(keep.cleanup(), 0, '0 天不删任何目录')
  assert.equal(existsSync(join(rawDir, '2020-01-01')), true, '0 = 永久保留，旧目录不许删')
  assert.ok(logLines.some((l) => l.includes('永久保留')), '跳过清理要记一条 info')
  const negative = new RawArchive({ db, dir: rawDir, retentionDays: -7, log })
  assert.equal(negative.cleanup(), 0, '负数同样 = 永久保留（不能当成“保留 -7 天”）')
  assert.equal(existsSync(join(rawDir, '2020-01-01')), true)
  const del = new RawArchive({ db, dir: rawDir, retentionDays: 30, log })
  assert.equal(del.cleanup(), 1, '30 天行为不变：2020 目录被清理')
  assert.equal(existsSync(join(rawDir, '2020-01-01')), false)
  mkdirSync(join(rawDir, '2099-12-31'), { recursive: true })
  assert.equal(del.cleanup(), 0, '未来日期不删')
  assert.equal(existsSync(join(rawDir, '2099-12-31')), true)
  out.s6_0 = { defaultRetention: keep.retentionDays, removedWith0: 0, removedWith30: 1 }
}

// ── S6-1：默认预算 + 块长精确计算 ──────────────────────────────────────────
{
  assert.deepEqual(DEFAULTS.hitsBudget, { maxItems: 5, maxChars: 520, minScore: 0.55 }, 'hits 预算 5/520/0.55（门槛不降）')
  assert.equal(PROVENANCE_DEFAULTS.maxChars, 1680, 'provenance 2000→1680（借 320 给 hits）')
  assert.equal(DEFAULTS.rawRetentionDays, 0, 'config 默认 rawRetentionDays=0')

  const HEAD = '【记忆·本轮相关】'.length
  const TAIL = '【本轮相关结束】'.length
  const lineLen = (h) => `- [${h.kind}] ${String(h.text).slice(0, 60)}`.length
  const hs = [mk('episode', 0.9, '甲'.repeat(60)), mk('fact', 0.9, '乙'.repeat(60)), mk('preference', 0.9, '丙'.repeat(60))]
  // 三条全放进来的真实块长 = HEAD+TAIL+∑line+4（4 个换行）；旧 +2 估算会在 maxChars 差 1 时放行第 3 条
  const exact3 = HEAD + TAIL + lineLen(hs[0]) + lineLen(hs[1]) + lineLen(hs[2]) + 4
  const pickedCount = (b) => (b ? b.split('\n').length - 2 : 0)
  const r = buildHits(hs, { maxChars: exact3 - 1, maxItems: 5, minScore: 0, kindTieBreak: false })
  assert.equal(r.block.length <= exact3 - 1, true, '块长不得超过 maxChars（旧 +2 估算会超 1）')
  assert.equal(pickedCount(r.block), 2, '第 3 条会超预算 → 必须拒绝')
  // 给够预算就 3 条全进
  const r2 = buildHits(hs, { maxChars: exact3, maxItems: 5, minScore: 0, kindTieBreak: false })
  assert.equal(r2.block.length, exact3)
  assert.equal(pickedCount(r2.block), 3)
  // 任意预算下 block 长度都不超过 maxChars（含空块）
  for (let mc = 10; mc <= 300; mc += 7) {
    const rr = buildHits(hs, { maxChars: mc, maxItems: 5, minScore: 0, kindTieBreak: false })
    assert.ok(rr.block.length <= mc, `maxChars=${mc} 时块长 ${rr.block.length} 超预算`)
  }
  out.s6_1 = { hitsBudget: DEFAULTS.hitsBudget, provenanceMaxChars: PROVENANCE_DEFAULTS.maxChars, exact3, pickedWithTightBudget: pickedCount(r.block), overBudget: r.block.length > exact3 - 1 }
}

// ── S6-2：kind tie-break ───────────────────────────────────────────────────
{
  // Δ=0.02 ≤0.05 → episode 先于 fact
  assert.deepEqual(orderHitsForInjection([mk('fact', 0.9, 'f'), mk('episode', 0.88, 'e')]).map((h) => h.kind), ['episode', 'fact'])
  // Δ=0.06 >0.05 → 按相关度，fact 仍在前
  assert.deepEqual(orderHitsForInjection([mk('fact', 0.9, 'f'), mk('episode', 0.84, 'e')]).map((h) => h.kind), ['fact', 'episode'])
  // 三档（同一档内保持相关度顺序/稳定）：relation/preference/episode > fact > skill/todo
  const band = orderHitsForInjection([
    mk('skill', 0.9, 's'), mk('todo', 0.9, 't'), mk('fact', 0.9, 'f'),
    mk('preference', 0.9, 'p'), mk('episode', 0.9, 'e'), mk('relation', 0.9, 'r'),
  ]).map((h) => h.kind)
  assert.deepEqual(band, ['preference', 'episode', 'relation', 'fact', 'skill', 'todo'], '档内按 kind 优先级、同 kind 稳定')
  // buildHits 实际落块顺序
  const block = buildHitsBlock([mk('fact', 0.9, '事实句'), mk('episode', 0.88, '经历句')], { maxItems: 5, maxChars: 520, minScore: 0 })
  assert.ok(block.indexOf('经历句') < block.indexOf('事实句'), 'Δ≤0.05 时经历句应先于事实句')
  out.s6_2 = { band }
}

// ── S6-3：新房间前 3 轮只放行不加字 ────────────────────────────────────────
{
  const hit = [mk('episode', 0.6, 'x')]
  const st = createHitState()
  let injected = 0
  for (let i = 1; i <= 15; i++) {
    const turn = i <= 5 ? 1 : i <= 10 ? 2 : 3
    const r = shouldInject(st, 'room', { hits: hit, turn, entities: ['e' + i], chars: 50 })
    if (r.inject) injected++
  }
  assert.equal(injected, 15, 'turn 1–3 期间连续 15 次都放行（旧上限 10 会挡）')

  const seed = (over = {}) => {
    const s = createHitState()
    s.set('k', { turn: 2, top1: 0.5, entities: 'a', at: Date.now(), injected: 15, turnInjected: 0, chars: 0, exhausted: false, ...over })
    return s
  }
  const hi = [mk('episode', 0.9, 'x')]
  // turn <= 3：20 次/3000 字
  assert.equal(shouldInject(seed(), 'k', { hits: hi, turn: 3, entities: ['a'], chars: 0 }).inject, true, 'turn3 15 次未到 20 → 放行')
  assert.equal(shouldInject(seed({ chars: 2500 }), 'k', { hits: hi, turn: 3, entities: ['a'], chars: 0 }).inject, true, 'turn3 2500 字未到 3000 → 放行')
  // turn 4 恢复 10 次/2000 字
  assert.deepEqual(shouldInject(seed(), 'k', { hits: hi, turn: 4, entities: ['a'], chars: 0 }), { inject: false, reason: 'exhausted' })
  assert.deepEqual(shouldInject(seed({ chars: 2500 }), 'k', { hits: hi, turn: 4, entities: ['a'], chars: 0 }), { inject: false, reason: 'exhausted' })
  out.s6_3 = { earlyTurnInjected: injected, turn3With15: 'inject', turn4With15: 'exhausted' }
}

// ── S6-5：模糊指代只放大 query（不新增 recall 调用）────────────────────────
{
  // 6 条用户消息 + 1 条 assistant；最后一条是模糊指代
  const msgs = []
  for (let i = 0; i < 6; i++) msgs.push({ role: 'user', content: [{ type: 'text', text: `第${i + 1}条用户消息` }] })
  msgs.push({ role: 'assistant', content: [{ type: 'text', text: '她的上一句' }] })
  const plain = buildHitQuery(msgs, { includeSelf: false })
  assert.equal(plain.fuzzy, false)
  assert.equal(plain.user.split('\n').length, 3, '非模糊：仍取 3 条用户消息')
  const fuzzyMsgs = msgs.map((m, i) => (i === 5 ? { role: 'user', content: [{ type: 'text', text: '你还记得吗？继续上次那个事' }] } : m))
  const fuzzy = buildHitQuery(fuzzyMsgs, { includeSelf: false })
  assert.equal(fuzzy.fuzzy, true, '检测到模糊指代')
  assert.equal(fuzzy.user.split('\n').length, FUZZY_MAX_USERS, '模糊：取 5 条用户消息')
  assert.equal(FUZZY_MAX_USERS, 5)
  assert.equal(FUZZY_USER_CHARS, 220)
  // 单条消息放宽到 220 字；总预算 600 不变
  const big = []
  for (let i = 0; i < 6; i++) big.push({ role: 'user', content: [{ type: 'text', text: '字'.repeat(300) }] })
  const bigFuzzy = big.map((m, i) => (i === 5 ? { role: 'user', content: [{ type: 'text', text: '上次聊的那个事' + '字'.repeat(300) }] } : m))
  const got = buildHitQuery(bigFuzzy, { includeSelf: false, maxChars: 600 })
  assert.equal(got.user.length, 600, '模糊增强仍受 600 字总预算')
  assert.equal(buildHitQuery(msgs, { includeSelf: false, fuzzyRecall: false }).fuzzy, false, 'fuzzyRecall:false 时不做放大')
  assert.equal(buildHitQuery(fuzzyMsgs, { includeSelf: false, fuzzyRecall: false }).user.split('\n').length, 3, 'fuzzyRecall:false 时不放大')
  // 6 个模式都能命中
  for (const text of ['继续上次', '那个事', '你之前答应', '我们说过', '还记得吗', '上次聊']) {
    assert.equal(isFuzzyRecall(text), true, `模式应命中：${text}`)
  }
  assert.equal(isFuzzyRecall('今天天气不错'), false)
  assert.equal(FUZZY_RECALL_PATTERNS.length, 6)
  out.s6_5 = { plainUsers: 3, fuzzyUsers: FUZZY_MAX_USERS, fuzzyBudgetChars: got.user.length }
}

rmSync(DIR, { recursive: true, force: true })
console.log(JSON.stringify(out))
