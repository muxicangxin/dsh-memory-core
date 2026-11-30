/** P4：偏好 / 关系 / 技能 三类保守抽取（显式陈述沿用 explicit-v1，不在这里） */
import { GENERIC_TRIGGER_WORDS, hostsOf, validateTriggers } from '../inject/skills.js'

const GREET = /^(在吗|在不在|早|早安|晚安|你好|嗨|哈喽|拜拜|睡了|吃饭了吗)[。！？!?~～\s]*$/

/** 教学句里不该当触发词的短语（在泛词黑名单之外的补充；全等判定）。 */
const SKILL_KW_STOPWORDS = new Set([
  ...GENERIC_TRIGGER_WORDS,
  '就这样做', '这样做', '这么弄', '那样做', '就这么做', '就好', '就行', '即可',
  '的时候', '之后', '然后', '接着', '顺便', '遇到', '碰到', '收到', '看到', '发来', '主人', '饲养员',
  '以后', '下次', '往后', '第一步', '第二步', '第三步', '最后', '先', '再',
])

export function isTooShortOrGreeting(text) {
  const s = String(text ?? '').trim()
  return s.length < 4 || GREET.test(s)
}

export function extractPreference(text) {
  const s = String(text ?? '')
  // 把修饰/否定词与偏好谓词一起保留，避免「不喜欢」被抽成「喜欢」。
  const m = s.match(/(?:我|她|他)?((?:很|超|特别|最|不太|不)?(?:喜欢|讨厌|爱吃|不爱吃|最爱|最怕|受不了|习惯))([^\n，。！？!?]{1,20})/)
  if (!m) return null
  const body = `${m[1]}${m[2]}`.trim()
  return body.length >= 3 ? { kind: 'preference', text: body, confidence: 0.6 } : null
}

export function extractRelation(text) {
  const s = String(text ?? '')
  const m = s.match(/(?:以后)?(?:就)?(?:叫我|称呼我|管我叫)([^\n，。！？!?]{1,12})/) ||
            s.match(/(?:我是|你是)([^\n，。！？!?]{1,12})(?:的|吧|呀|哦|$)/)
  if (!m) return null
  const body = m[0].trim()
  return body.length >= 3 ? { kind: 'relation', text: body, confidence: 0.55 } : null
}

/**
 * 从教学句派生 skill 的 `meta.triggers`（S3b 写入侧）：
 * - URL host → `host:<domain>`（label 边界校验交给 `validateTriggers`）；
 * - 「以后/下次/往后 + 遇到 X…」的 X 子句 → CJK 短语 `kw:`；句内 ASCII 词（如 share/SSR）也收；
 * - 泛词/停用词按**全等**过滤，重复词去重；
 * - `validateTriggers` 判定有效（≥2 个不同 kw 等）才返回，否则返回 `[]`（无 triggers 的旧条目行为不变）。
 */
// 带 scheme 的 URL + 裸域名/裸 host（含可选路径）统一剥掉：host 已由 hostsOf 走 host: 通道，
// 正文里残留的 douyin / com / https 等 token 不得再变成 kw。
const SKILL_URL_RE = /(?:https?:\/\/[^\s，。！？；、）)】」"'<>]+|(?<![\w./-])(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s，。！？；、）)】」"'<>]*)?)/gi
// 教学句里的元话语/虚词边界（不是触发词）
const SKILL_STOP_PHRASE_RE = /(这种|那种|这些|那些|以后|下次|往后|遇到|碰到|收到|看到|发来|按这个流程做|按这个流程|这个流程|流程|步骤|就这样做|就要这样做|就要这么做|就那样做|这样做|这么弄|那样做|就好|就行|即可|的时候|之后)/g
const SKILL_FILLER_CHARS_RE = /[的了着过就再先也都又还把被给让在是和与或有没这那个些一下吧呀哦呢啊然后接着]+/g
const SKILL_ASCII_RE = /[A-Za-z][A-Za-z0-9-]{2,}/g

export function deriveSkillTriggers(text) {
  const raw = String(text ?? '')
  if (!raw.trim()) return []
  const triggers = []
  for (const host of hostsOf(raw)) triggers.push(`host:${host}`)
  // 只在「教学句」里派生 kw（以后/下次/往后… 或 按这个来/记住这个流程/照这个做）；
  // 普通正文即使含 share/SSR 也不硬造触发词。
  const isTeaching = /(以后|下次|往后)/.test(raw) || /(按这个来|记住这个流程|照这个做)/.test(raw)
  if (!isTeaching) return triggers
  // 先剥 URL/裸 host，避免 douyin/com/https 被当 kw
  const clean = raw.replace(SKILL_URL_RE, ' ')
  const clauseMatch = clean.match(/(?:以后|下次|往后)(?:就|都)?(?:遇到|碰到|收到|看到|发来|要|再)?\s*([^。！？\n]{2,80})/)
  const clause = (clauseMatch ? clauseMatch[1] : clean).split(/[：:；;]/)[0] ?? ''
  // 先按停用短语/虚词切边界，再取 X 子句里 2–8 字的名词性 CJK 短语
  const head = String(clause).replace(SKILL_STOP_PHRASE_RE, '|').replace(SKILL_FILLER_CHARS_RE, '|')
  const kws = []
  const pushKw = (value) => {
    const w = String(value ?? '').trim()
    if (w.length < 2 || w.length > 8) return
    if (!/^[\u4e00-\u9fff]{2,8}$/.test(w)) return
    const key = w.toLowerCase()
    if (SKILL_KW_STOPWORDS.has(w) || SKILL_KW_STOPWORDS.has(key)) return
    if (kws.some((existing) => existing.toLowerCase() === key)) return
    kws.push(w)
  }
  for (const m of head.matchAll(/[\u4e00-\u9fff]{2,8}/g)) pushKw(m[0])
  // 句内 ASCII 词（share/SSR 之类；URL/裸 host 已在 clean 里剥掉）
  const pushAscii = (value) => {
    const w = String(value ?? '').trim()
    if (!/^[A-Za-z][A-Za-z0-9-]{2,8}$/.test(w)) return
    const key = w.toLowerCase()
    if (kws.some((existing) => existing.toLowerCase() === key)) return
    kws.push(w)
  }
  for (const m of clean.matchAll(SKILL_ASCII_RE)) pushAscii(m[0])
  for (const word of kws) triggers.push(`kw:${word}`)
  const checked = validateTriggers(triggers)
  // 写入策略不变：kw 必须 ≥2 个不同词才落；不足 2 个时只保留 host trigger（或 []），不硬造 kw。
  // （validateTriggers 的合法性另有 L-06：host-only / host+1kw 本身是有效触发，手工登记可用。）
  if (checked.ok && checked.kws.length >= 2) return checked.triggers
  return triggers.filter((t) => t.startsWith('host:'))
}

export function extractSkill(text) {
  const s = String(text ?? '')
  // S3b：教学句常带前置条件（主人/遇到 URL/这种…），截到 30 字会把「就要这样做」的谓词截掉、
  // 被 P4 质量闸判 fragment 而永远落不了库；放宽到 60 字以保留「主语+谓词」。
  const m = s.match(/(以后|下次|往后)(?:就|都)?([^\n。！？!?]{2,60})/) ||
            s.match(/(按这个来|记住这个流程|照这个做)([^\n。！？!?]{0,20})/)
  if (!m) return null
  const body = m[0].trim()
  if (body.length < 4) return null
  const triggers = deriveSkillTriggers(s)
  return { kind: 'skill', text: body, confidence: 0.55, ...(triggers.length ? { triggers } : {}) }
}

export function extractAll(text) {
  return [extractPreference(text), extractRelation(text), extractSkill(text)].filter(Boolean)
}
