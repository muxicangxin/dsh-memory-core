/**
 * 常驻注入块：事实卡 + 便签 + 人物卡（低频、稳定，走 systemPrompt.context）
 * 预算按字符近似 token：事实卡 ≤300、便签 ≤100。
 *
 * 总量护栏：各段分别 clip 之外，`buildStable` 返回处再断言总长 ≤ `effectiveStableCap`：
 * - **没有 skills index**：owner ≤1640 / 群 ≤1160（与 S1/S2 完全一致，字节级不变）；
 * - **有 skills index（≥1 行）**：+240 ⇒ owner ≤1880 / 群 ≤1400（AC-2 的 3280 = 3040+240 只在有索引时成立）。
 * 超限按优先级丢段，不改各段既有 clip 语义。默认预算饱和时可能超 cap（HEAD 实测 1687 字），
 * 按 L-05 裁定允许按优先级丢段（预期减法，不是回归）。
 * 「整块常驻总账 3040」含 carryover/digest/preference/decisions，不在这里，属验收断言口径。
 *
 * 来源: claude-mem@11b47f9f4b8dc3614fab7452647f578886468849（只借思路，未拷贝代码）
 *       路径: src/services/context/ContextBudget.ts:fitContextToBudget
 *       许可: Apache-2.0（LICENSE 11358B / sha256 前16 cfc7749b96f63bd3）——固定丢序 + 预算降级器。
 */
import { touchAccess } from './access.js'
import { existsSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { pickRemembered } from './remembered.js'
import { parseTriggers, validateTriggers } from './skills.js'
import { partsOf } from '../adapter/timefmt.js'
import { buildRulesBlock } from './rules.js'

function readFirst(cands) {
  for (const p of cands) { try { if (existsSync(p)) return { path: p, text: readFileSync(p, 'utf8') } } catch {} }
  return null
}

/**
 * 事实卡候选路径。
 * - 配了 `factsPath` → **只认这一份**（配置优先，不回退；路径不存在时返回它，readFirst 会读不到 → 空块）
 * - 没配 → 旧逻辑：`<cwd>/事实卡.md` → `<父目录>/事实卡.md` → `<ownerDir>/事实卡.md`
 */
export function factsPathFor(cwd, ownerDir = '', factsPath = '') {
  const explicit = String(factsPath ?? '').trim()
  if (explicit) return [explicit]
  const cands = []
  const dir = String(cwd ?? '').trim()
  if (dir) cands.push(join(dir, '事实卡.md'), join(dirname(dir), '事实卡.md'))
  // 兜底：主人私聊的事实卡（目录来自本地配置，不写死 QQ 号）
  const owner = String(ownerDir ?? '').trim()
  if (owner) cands.push(join(owner, '事实卡.md'))
  return cands
}

/**
 * 占位符防护（2026-11-05）：含 `{{` 的行整行丢弃。
 *
 * 背景：宿主 `dsh-system-prompt` 的 context 默认会插值，遇到未注册变量（如 `{{display_name}}`）
 * 会 `throw unknown prompt variable`，整个回合失败（11-02 01:51 已发生过一次）。
 * 第一道是 `systemPrompt.context({interpolate:false})`（index.js），这是第二道：
 * 用户可编辑文本（事实卡/便签/记得的事）里任何 `{{…}}` 都不许进 prompt。
 * 只回传「丢了几个 + 占位符样例（≤40 字）」，**不碰正文**。
 *
 * @param {string[]} lines
 * @param {{onDrop?: (d:{dropped:number, samples:string[]}) => void}} [opts]
 * @returns {{lines:string[], dropped:number, samples:string[]}}
 */
/** 已知可解析的占位符（只有这些会渲染，其余一律当未知丢弃） */
export const KNOWN_PLACEHOLDERS = Object.freeze({ display_name: 'display_name' })

/**
 * 先渲染、再丢弃（2026-11-05 B-1b）。
 *
 * - 已知占位符 `{{display_name}}`：有 displayName 就替换成真名（`名字：汐`）；
 *   取不到（persona 未就绪/空）就保留原样 → 落到下一道「含 {{ 就丢」。
 * - 未知占位符（`{{foo}}`、裸 `{{`）：不猜，整行丢。
 * - 只回传「丢了几个 + 占位符样例（≤40 字）」，**不碰正文**。
 *
 * @param {string[]} lines
 * @param {{onDrop?: Function, displayName?: string}} [opts]
 */
export function scrubLines(lines, { onDrop = null, displayName = '' } = {}) {
  const kept = []
  const samples = []
  const dn = String(displayName ?? '').trim()
  let dropped = 0
  for (const raw of lines ?? []) {
    const orig = String(raw ?? '')
    let line = orig
    if (dn && line.includes('{{')) line = line.replace(/\{\{\s*display_name\s*\}\}/g, dn)
    if (!line.includes('{{')) { kept.push(line); continue }
    dropped += 1
    if (samples.length < 3) {
      const m = orig.match(/\{\{[^}]{0,40}\}\}?|\{\{/)
      if (m) samples.push(m[0].slice(0, 40))
    }
  }
  if (dropped && typeof onDrop === 'function') {
    try { onDrop({ dropped, samples }) } catch {}
  }
  return { lines: kept, dropped, samples }
}

/**
 * 取「`## 全局`」+ 本会话那一节（事实卡标准格式，2026-11-05）
 *
 * 标准格式（11-02《事实卡分节》，见 `部分报告-事实卡格式.md`）：
 *   # 事实卡
 *   ## 全局                      ← 所有会话都能看到
 *   - …
 *   ## 会话 私聊 主人(<QQ>)      ← 只有这个 QQ / 这个 label 的会话能看到
 *   - …
 *
 * 规则：
 * - `## 全局`：一律可见（旧实现会把这一节当「别人的」丢掉，是本次修的 bug）
 * - 其它 `##`：标题里出现 `(<ownerQQ>)`（或纯 ownerQQ）或 `label` 才可见；不再用 `/私聊/` 通配（那会把别人的私聊节也带出来）
 * - 没有 `##` 的扁平卡：整张取（兼容旧卡；等价于全员可见，写卡的人自负）
 * - `#` / `>` / 空行：跳过
 */
export function pickFacts(text, { ownerQQ = '', label = '', isOwner = false, isGroup = false } = {}) {
  const lines = String(text ?? '').split('\n')
  const out = []
  let mode = 'all'                     // 扁平卡 = 全取（旧行为；见报告：等于全员可见）
  const me = String(ownerQQ ?? '').trim()
  const lab = String(label ?? '').trim()
  const owner = isOwner === true       // 2026-11-05 P0：只有主人/可信会话才允许非「全局」节；未传 = false（fail-closed）
  for (const line of lines) {
    if (/^##\s+/.test(line)) {
      const title = line.replace(/^##\s+/, '').trim()
      if (title === '全局') { mode = 'mine'; continue }
      if (title === '主人') { mode = isOwner ? 'mine' : 'other'; continue }
      if (title === '群') { mode = isGroup ? 'mine' : 'other'; continue }
      if (title === '人') { mode = 'other'; continue }   // 「人」节预留（以后按联系人取），当前不自动注入
      if (!owner) { mode = 'other'; continue }
      // 有 ownerQQ：按 QQ 精确匹配（label 可额外命中）；没有 ownerQQ 时，把「私聊…主人」视为主人节
      const byQQ = me ? (title.includes(`(${me})`) || title.includes(me)) : (/私聊/.test(title) && /主人/.test(title))
      const hit = byQQ || (lab && title.includes(lab))
      mode = hit ? 'mine' : 'other'
      continue
    }
    if (mode === 'other') continue
    if (/^>/.test(line) || /^#\s/.test(line)) continue
    if (!line.trim()) continue
    out.push(line.trim())
  }
  return out
}

/**
 * 便签（话头）只取**未完成**项，且取**最近** maxLines 条（2026-11-05 B-1b）。
 * 话头是追加写的：文件越靠后越新，所以取尾部而不是头部（旧实现会注入早已 `[x]` 的旧项）。
 */
export function pickPin(text, maxLines = 5) {
  const n = Math.max(1, Number(maxLines) || 5)
  const todo = String(text ?? '').split('\n').map((l) => l.trim()).filter((l) => /^- \[ \]/.test(l))
  return todo.slice(-n)
}

function clip(lines, budgetChars) {
  const out = []
  let used = 0
  for (const l of lines) {
    if (used + l.length + 1 > budgetChars) break
    out.push(l); used += l.length + 1
  }
  return { out, dropped: lines.length - out.length }
}

/**
 * 常驻块总量上限（字符）——口径 = **该会话可见段的默认预算之和**（不含段头尾/提示，F2）：
 * - owner：rules 400 + facts 420 + shortterm 320 + pin 100 + remembered 400 = **1640**
 * - 群及其它非 owner：facts 420 + pin 100 + group 240 + remembered 400 = **1160**；
 *   rules/shortterm 只在 `ownerVisible` 时注入（见下方 buildStable 内条件），不算群可见段。
 *   ⚠ 红队 RT-08 §4.3 的 1480 把 shortterm 320 也算进了群可见段，实测代码里 shortterm 是
 *   `if (db && ownerVisible)` 守卫，群拿不到；正确可见段和是 1160。
 * 默认预算饱和时（owner 实测 1687 字）会超 cap，按 L-05 裁定丢段；低负载时输出与 HEAD 逐字节相同。
 * 注意：3040 是「整块常驻总账」= stable 1640 + carryover 440 + digest 400 + preference 180 + decisions 380，
 * 后四项不在 buildStable 视野内 —— 3040 只能做验收断言，不能当这里的 cap；有 skills index 时是 3040+240=3280。
 */
export const STABLE_TOTAL_CAP = Object.freeze({ owner: 1640, group: 1160 })

/** 做法索引段（skills index）的预算，与常驻基线分开记：**只有真的有索引行时才 +240**。 */
export const SKILLS_INDEX_BUDGET = 240
/** 有 skills index 时的可见段 cap = 常驻基线 + 索引预算（owner 1880 / 群 1400）。 */
export const SKILLS_TOTAL_CAP = Object.freeze({
  owner: STABLE_TOTAL_CAP.owner + SKILLS_INDEX_BUDGET,
  group: STABLE_TOTAL_CAP.group + SKILLS_INDEX_BUDGET,
})

/**
 * 按「本轮是否真的有 skills index 段」选 cap：没有索引 ⇒ 常驻基线（与 S1/S2 完全一致）；
 * 有索引 ⇒ 基线 + 240。这样 AC-2 的 3040 总账只在无索引时成立，3280 = 3040+240 只在有索引时成立。
 */
export function effectiveStableCap(ownerVisible, hasSkillsIndex) {
  const table = hasSkillsIndex ? SKILLS_TOTAL_CAP : STABLE_TOTAL_CAP
  return ownerVisible ? table.owner : table.group
}

const SKILLS_HEAD = '【做法·可触发索引】'
const SKILLS_TAIL = '【做法索引结束】'
const SKILLS_MAX_ITEMS = 6
const SKILLS_ITEM_CHARS = 40

// grapheme 截断（与 skills.js 一致）：Intl.Segmenter 优先，回退按 code point（至少不切代理对）
let stableGraphemeSegmenter = null
try {
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    stableGraphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  }
} catch { stableGraphemeSegmenter = null }

function stableGraphemes(value) {
  const text = String(value ?? '')
  if (stableGraphemeSegmenter) {
    try { return Array.from(stableGraphemeSegmenter.segment(text), (part) => part.segment) } catch { /* 回退 */ }
  }
  return Array.from(text)
}

function stableClipGraphemes(value, max) {
  const list = stableGraphemes(value)
  const limit = Math.max(0, Math.floor(Number(max) || 0))
  return list.length <= limit ? list.join('') : list.slice(0, limit).join('')
}

/**
 * 常驻「做法索引」段（S3b）：只列 `meta.triggers` 通过登记校验（≥2 个不同 kw 等）的 skill，
 * ≤6 条 / 整段 ≤240 字，每行 `- [做法] 标题（k 步）`（≤40 字/grapheme）；
 * 没有 triggers 的旧条目（生产 11 条）不进索引。
 * 索引只给 owner（跨会话披露按 L-04 fail-closed）；本段只读，不写库。
 */
export function buildSkillsIndex(db, { now = Date.now(), scope = null, log = null } = {}) {
  if (!db) return []
  try {
    // 只读 owner 行（索引本身 owner-only）；scope 参数保留给调用方语义校验，不用来放宽查询。
    void scope
    const rows = db.prepare(`SELECT id,text,meta FROM memories
      WHERE kind='skill' AND status='active' AND scope_type='owner'
        AND (valid_to IS NULL OR valid_to>?)
      ORDER BY pinned DESC, importance DESC, COALESCE(last_access_epoch,created_at_epoch) DESC LIMIT 80`).all(Number(now))
    const lines = []
    const injectedIds = []
    let used = SKILLS_HEAD.length + SKILLS_TAIL.length + 2
    for (const row of rows) {
      let meta = {}
      try { meta = JSON.parse(String(row.meta ?? '{}')) || {} } catch { meta = {} }
      let checked = null
      try { checked = validateTriggers(parseTriggers(meta)) } catch { checked = null }
      if (!checked?.ok) continue
      const title = String(meta.title ?? '').trim() ||
        String(row.text ?? '').replace(/^\s*做法\s*[:：]\s*/, '').trim() || '未命名做法'
      const steps = Array.isArray(meta.steps) ? meta.steps.filter((s) => String(s ?? '').trim()).length : 0
      let line = `- [做法] ${title}${steps ? `（${steps} 步）` : ''}`
      if (stableGraphemes(line).length > SKILLS_ITEM_CHARS) line = `${stableClipGraphemes(line, SKILLS_ITEM_CHARS - 1)}…`
      const cost = stableGraphemes(line).length + 1
      if (used + cost > SKILLS_INDEX_BUDGET) break
      lines.push(line)
      injectedIds.push(Number(row.id))
      used += cost
      if (lines.length >= SKILLS_MAX_ITEMS) break
    }
    // S5c W5：进了做法索引的行回写访问
    if (injectedIds.length) touchAccess(db, injectedIds, { now, log })
    if (!lines.length) return []
    return [SKILLS_HEAD, ...lines, SKILLS_TAIL]
  } catch { return [] }
}

const FACTS_HEAD = '【记忆·事实卡（必须遵守）】'
const FACTS_TAIL = '【事实卡结束】'
const FACTS_NOTE_PREFIX = '（事实卡还有 '

function joinSections(sections) {
  const out = []
  for (const s of sections) for (const l of s.lines) out.push(l)
  return out.join('\n')
}

/**
 * 总量断言（返回处护栏）：超过 cap 时按优先级丢，绝不修改各段内部的 clip 结果。
 * 丢序：shortterm → pin → 事实卡尾部（最后一条内容，连带超预算提示）→ 群块 / 记得的事 / 做法索引 / 事实卡 / 规则。
 * 最后仍有极端残留时硬截断，保证返回值 ≤ cap。
 */
export function enforceStableCap(sections, cap) {
  const limit = Math.max(0, Math.floor(Number(cap) || 0))
  const kept = sections.map((s) => ({ name: s.name, lines: [...s.lines] }))
  if (!limit) return ''
  let text = joinSections(kept)
  for (const name of ['shortterm', 'pin']) {
    if (text.length <= limit) return text
    const sec = kept.find((s) => s.name === name)
    if (!sec) continue
    sec.lines = []
    text = joinSections(kept)
  }
  const facts = kept.find((s) => s.name === 'facts')
  while (text.length > limit && facts && facts.lines.length > 2) {
    const noteIdx = facts.lines.length - 2
    if (String(facts.lines[noteIdx] ?? '').startsWith(FACTS_NOTE_PREFIX)) facts.lines.splice(noteIdx, 1)
    if (facts.lines.length <= 2) break
    facts.lines.splice(facts.lines.length - 2, 1)
    text = joinSections(kept)
  }
  for (const name of ['group', 'remembered', 'skills', 'facts', 'rules']) {
    if (text.length <= limit) break
    const sec = kept.find((s) => s.name === name)
    if (!sec) continue
    sec.lines = []
    text = joinSections(kept)
  }
  return text.length > limit ? text.slice(0, limit) : text
}

/**
 * 生成常驻块；返回 '' 表示这轮没有可注入内容。
 *
 * @param {string} cwd
 * @param {object} [opts]
 * @param {string} [opts.factsPath] 事实卡显式路径（空 = 旧逻辑）
 * @param {function} [opts.onDrop]  占位符清洗回调（{dropped, samples}，不含正文）
 */
export function buildStable(cwd, { budget = { facts: 420, pin: 100 }, label = '', db = null, ownerDir = '', ownerQQ = '', factsPath = '', displayName = '', isOwner = false, isGroup = false, scope = null, onDrop = null, rulesEnabled = true, rulesBudget = null } = {}) {
  const ownerVisible = scope ? scope.level === 'owner' : isOwner
  const groupVisible = scope ? scope.level === 'group' : isGroup
  const f = readFirst(factsPathFor(cwd, ownerDir, factsPath))
  const pinFile = readFirst([join(cwd, '话头.md'), join(dirname(cwd), '话头.md')])
  const sections = []
  const addSection = (name, lines) => { if (lines?.length) sections.push({ name, lines }) }
  if (db && ownerVisible) {
    try {
      const rulesBlock = buildRulesBlock(db, { scope: scope ?? { level: 'owner' }, enabled: rulesEnabled, budget: rulesBudget })
      if (rulesBlock) addSection('rules', [rulesBlock])
    } catch {}
  }
  if (f) {
    const scrub = scrubLines(pickFacts(f.text, { label, ownerQQ, isOwner: ownerVisible, isGroup: groupVisible }), { onDrop, displayName })
    const r = clip(scrub.lines, budget.facts)
    if (r.out.length) {
      addSection('facts', [
        FACTS_HEAD,
        ...r.out,
        ...(r.dropped > 0 ? [`（事实卡还有 ${r.dropped} 条没注入，超预算了）`] : []),
        FACTS_TAIL,
      ])
    }
  }
  // 2026-11-12 P0：短期记忆层（最近 3 天还要用的约定/待办/状态），独立于长期记忆
  if (db && ownerVisible) {
    try {
      const rows = db.prepare(
        "SELECT kind,content,context,importance,at FROM shortterm WHERE expires_at>? ORDER BY importance DESC, at DESC LIMIT ?",
      ).all(Date.now(), Number(budget.shorttermItems ?? 5))
      const lines = []
      for (const r of rows) {
        const t = String(r.content ?? '').replace(/\s+/g, ' ').trim()
        if (!t) continue
        const ctx = String(r.context ?? '').trim()
        const p = partsOf(r.at)
        lines.push(`- [${r.kind}]（${p.month}-${p.day} 记）${t}${ctx ? `（${ctx}）` : ''}`)
      }
      const r = clip(lines, Number(budget.shortterm ?? 320))
      if (r.out.length) addSection('shortterm', ['【记忆·最近三天（短期）】', ...r.out, '【最近三天结束】'])
    } catch {}
  }
  if (pinFile) {
    const scrub = scrubLines(pickPin(pinFile.text), { onDrop, displayName })
    const r2 = clip(scrub.lines, budget.pin)
    if (r2.out.length) addSection('pin', ['【记忆·便签（还没接上的话头）】', ...r2.out, '【便签结束】'])
  }
  // S3b：做法索引段（owner-only；只列 triggers 有效的 skill；≤6 条 / ≤240 字）
  const skillsIndex = (db && ownerVisible) ? buildSkillsIndex(db, { now: Date.now(), scope }) : []
  if (skillsIndex.length) addSection('skills', skillsIndex)
  // 群记忆：本群最近的几条 episode（不进 pickRemembered —— 它只收 preference/relation）。
  // 只在群会话注入，别的群看不到；预算 240 字，单条 80 字。
  if (db && scope?.level === 'group' && scope.groupId) {
    try {
      const rows = db.prepare(
        "SELECT text FROM memories WHERE status='active' AND scope_type='group' AND scope_id=? ORDER BY id DESC LIMIT 3",
      ).all(String(scope.groupId))
      const lines = []
      for (const r of rows) {
        const t = String(r.text ?? '').replace(/\s+/g, ' ').trim()
        if (!t) continue
        lines.push(`- ${t.length > 80 ? `${t.slice(0, 80)}…` : t}`)
      }
      const g = clip(lines, 240)
      if (g.out.length) addSection('group', ['【这个群最近的事】', ...g.out, '【这个群的事结束】'])
    } catch {}
  }
  if (db) {
    try {
      const r3 = pickRemembered(db, { stableText: joinSections(sections), scope })
      if (r3.block) {
        const scrub = scrubLines(String(r3.block).split('\n'), { onDrop, displayName })
        if (scrub.lines.join('').trim()) addSection('remembered', scrub.lines)
      }
    } catch {}
  }
  // 最后一道兜底：无论前面哪一段漏了，含 {{ 的行都不许出这个函数（不再回调，避免重复记日志）
  const scrubbed = sections
    .map((s) => ({ name: s.name, lines: scrubLines(s.lines, { displayName }).lines }))
    .filter((s) => s.lines.length)
  // 返回处总量断言：分段落各自 clip 之外的总护栏（超限按优先级丢，见 enforceStableCap）
  // 有 skills index 才 +240；没有索引时与 S1/S2 的 cap 完全一致
  const hasSkillsIndex = scrubbed.some((s) => s.name === 'skills' && s.lines.length)
  return enforceStableCap(scrubbed, effectiveStableCap(ownerVisible, hasSkillsIndex))
}
