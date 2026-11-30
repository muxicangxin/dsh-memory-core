/**
 * 读取侧敏感遮盖（D22=B 第一道锁，契约 §12.3a-2）。
 *
 * 只对**非 owner** 会话的检索输出生效：命中的敏感片段整段替换成 `〔已屏蔽·<类别>〕`。
 * 主人 2026-11-28 定稿：这一道**只做遮盖**——不做条数限额、不做截断，其余正文原样给她看。
 *
 * ## 判定前先归一化（2026-11-28 B-1b，RT-10 P1-1）
 *
 * 所有判据都在 `normalizeForDetect()` 之后的文本上跑：全角→半角、去零宽、压空白、
 * 中文数字→阿拉伯。命中的区间再**映射回原文**替换，所以正文里非敏感部分一个字不动、
 * 全角与零宽字符也不会被"顺手改写"。
 *
 * ## 四类判据（每条都有正例/反例测试）
 *
 * - **密钥口令**：`密码 / 口令 / 密钥 / passwd / password / pwd / secret / token / api key /
 *   access key / private key / 验证码` + 取值——取值既可以是 ASCII 记号，也可以是**中文**
 *   （「密码是阿猫阿狗」）；问句/指代（「密码是什么」「密码是你生日」）在白名单里，不遮。
 *   另有裸 `sk-…` 与 `Bearer …`。
 * - **身份证**：18 位，末位可为 `X/x`。
 * - **银行卡**：16–19 位，允许空格 / 短横分组。
 * - **长数字串兜底**：**≥16 位连续数字一律遮**（含全角、分组、插零宽）——身份证与银行卡同形，
 *   先遮再说；订单号/快递单号会被一起遮掉，这是刻意的（宁可多遮，主人已裁定 D-RT-30）。
 * - **家庭住址**：`N号楼 / N号院 / N单元 / N栋 / N幢`、`N室`，
 *   以及「小区|花园|公寓|别墅|新村|街道|街|路|大道|巷|弄|苑 + … + N号」。
 *
 * 反例（**不许**被遮盖）：「服务器地址」「IP 地址」「MAC 地址」「回家路上」「地铁2号线」
 * 「第3号会议室」「密码学很难」「密码是什么」「token 过期了」。
 */

import { normalizeForDetect } from './normalize.js'

/** 类别 → 展示名（`〔已屏蔽·<展示名>〕`） */
export const MASK_LABEL = Object.freeze({
  cred: '密钥口令',
  idcard: '身份证',
  bankcard: '银行卡',
  address: '家庭住址',
})

/** 遮盖占位符 */
export const maskPlaceholder = (kind) => `〔已屏蔽·${MASK_LABEL[kind] ?? kind}〕`

/** 重叠时的类别优先级（关键词命中优先于纯数字 / 门牌） */
const PRIORITY = ['cred', 'idcard', 'bankcard', 'address']

// ── 密钥口令 ──────────────────────────────────────────────────────────
// 取值可以是 ASCII 记号（原有口径）
const CRED_VALUE = '[A-Za-z0-9!@#$%^&*()_+\\-=\\[\\]{}|;:\'",.<>/?~`\\\\]{3,}'
const CRED_LABEL = 'pass\\s*word|passwd|pwd|secret|token|api[\\s_-]?key|access[\\s_-]?key|private[\\s_-]?key|密钥|口令|密码|验证码'
// 连接词与分隔符**可组合**：`密码：x` / `密码是x` / `密码是：x` / `密码是: x` / `密码=x` 都要认
const RE_CRED_KV = new RegExp(`(?:${CRED_LABEL})\\s*(?:(?:是|为|is)\\s*)?[:：=＝]?\\s*${CRED_VALUE}`, 'gi')
const RE_CRED_SK = /\bsk-[A-Za-z0-9_-]{6,}/g
const RE_CRED_BEARER = /\bBearer\s+[A-Za-z0-9._~+/-]{8,}/gi
// 中文取值：**必须有显式分隔符**（是 / 为 / ：/ = ），否则「密码学很难」会被误伤
// 中文取值同样允许「连接词 + 分隔符」组合；但**至少**要有一个（否则「密码学很难」会被误伤）
const CRED_CJK_VALUE = '([^\\s，。；、,;!?！？:：]{1,20})'
const RE_CRED_CJK = new RegExp(
  `(?:${CRED_LABEL})\\s*(?:(?:是|为)\\s*[:：=＝]?|[:：=＝])\\s*${CRED_CJK_VALUE}`
  + `|(?:密码|口令|密钥|验证码)\\s*(?:是|为)\\s*${CRED_CJK_VALUE}`,
  'gi',
)
/** 中文取值白名单：问句 / 指代 / 形容词，不是真取值 */
const CJK_STOP = ['什么', '啥', '多少', '哪', '几', '谁', '忘了', '记不', '是啥', '怎样', '怎么', '如何', '复杂', '太难', '太弱', '太简单', '多长', '那次', '这个', '那个', '之前', '上次', '都行', '随便', '一样', '不对', '错的', '没变', '改了', '吗', '呢', '的', '我', '你', '他', '她', '它']
const isCjkValue = (v) => {
  const s = String(v ?? '').trim()
  if (!s) return false
  if (CJK_STOP.some((w) => s.startsWith(w))) return false
  // 纯标点 / 纯符号不算取值
  return /[\p{L}\p{N}]/u.test(s)
}

// ── 身份证 / 银行卡 / 长数字串 ────────────────────────────────────────
// 身份证先于银行卡：18 位纯数字同时满足两条判据，先吃掉的才不会变成「银行卡」。
// 这类同形串（18 位连续数字）**无法**从形态上区分身份证与银行卡，统一按身份证遮——
// 结论等效（都被盖住），只是占位符里的类别名不同。
const RE_IDCARD = /(?<![0-9A-Za-z])\d{17}[\dXx](?![0-9A-Za-z])/g
// 16–19 位（4+4+4+4..7），分组处允许 1 个空格或短横（归一化后多空格已压成 1 个）
const RE_BANKCARD = /(?<![0-9])\d{4}(?:[ -]?\d{4}){2}[ -]?\d{4,7}(?![0-9])/g
// 兜底：≥16 位连续数字（含分组、含 20 位以上）一律遮
const RE_LONGDIGITS = /(?<![0-9])\d(?:[ -]?\d){15,}(?![0-9])/g

// ── 家庭住址 ──────────────────────────────────────────────────────────
const RE_ADDR_STRONG = /\d{1,4}\s*(?:号楼|号院|单元|栋|幢)/g
const RE_ADDR_ROOM = /\d{1,3}\s*室/g
// 地名特征 + 门牌号：`人民路88号` / `幸福小区3号` / `望江大道12号`
const RE_ADDR_ROAD = /[\u4e00-\u9fa5]{2,10}(?:小区|花园|公寓|别墅|新村|街道|街|路|大道|巷|弄|苑)(?:[\u4e00-\u9fa5]{0,6})?\d{1,4}\s*号/g

/** 判据表（都在归一化文本上跑） */
const REGEX_DETECTORS = [
  ['cred', RE_CRED_BEARER],
  ['cred', RE_CRED_SK],
  ['cred', RE_CRED_KV],
  ['idcard', RE_IDCARD],
  ['bankcard', RE_BANKCARD],
  ['bankcard', RE_LONGDIGITS],
  ['address', RE_ADDR_STRONG],
  ['address', RE_ADDR_ROOM],
  ['address', RE_ADDR_ROAD],
]

/**
 * 找出所有敏感区间（坐标是**原串**下标；可能重叠）。
 *
 * @param {string} text
 * @returns {Array<{kind:string, start:number, end:number}>}
 */
export function findSensitiveSpans(text) {
  const src = String(text ?? '')
  if (!src) return []
  // **按行分段**：read / quote / research 的输出是逐行的（`HH:MM:SS [来源] [说话人] 正文`），
  // 任何命中区间都不许跨行——否则命中会吃掉换行与下一行时间戳，两个说话人的话被粘成一行。
  const spans = []
  let offset = 0
  for (const line of src.split('\n')) {
    if (line) {
      for (const s of findLineSpans(line)) spans.push({ kind: s.kind, start: offset + s.start, end: offset + s.end })
    }
    offset += line.length + 1   // +1 = 被 split 掉的 \n
  }
  return spans
}

/** 单行内的敏感区间（坐标是**该行**下标；调用方负责加行首偏移） */
function findLineSpans(line) {
  const src = String(line ?? '')
  const { text: norm, map } = normalizeForDetect(src)
  if (!norm) return []
  /** 归一化区间 → 原串区间 */
  const toOrig = (start, end) => {
    const s = map[start] ?? 0
    const e = (map[end - 1] ?? map[map.length - 1] ?? 0) + 1
    return { start: Math.max(0, s), end: Math.min(src.length, Math.max(s, e)) }
  }
  const spans = []
  for (const [kind, re] of REGEX_DETECTORS) {
    re.lastIndex = 0
    for (const m of norm.matchAll(re)) {
      const raw = m[0]
      if (!raw) continue
      const { start, end } = toOrig(m.index, m.index + raw.length)
      if (end > start) spans.push({ kind, start, end })
    }
  }
  // 中文口令取值：要看取值再决定，单独一遍
  RE_CRED_CJK.lastIndex = 0
  for (const m of norm.matchAll(RE_CRED_CJK)) {
    const value = m[1] ?? m[2] ?? ''
    if (!isCjkValue(value)) continue
    const { start, end } = toOrig(m.index, m.index + m[0].length)
    if (end > start) spans.push({ kind: 'cred', start, end })
  }
  return spans
}

/**
 * 合并重叠区间：按起点排序，重叠的并成一段，类别取优先级最高者。
 * `〔已屏蔽·X〕` 里只放一个类别，避免同一段敏感信息被拆成两个占位符。
 */
function mergeSpans(spans) {
  if (!spans.length) return []
  const rank = (k) => { const i = PRIORITY.indexOf(k); return i < 0 ? PRIORITY.length : i }
  const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end)
  const out = []
  for (const s of sorted) {
    const last = out[out.length - 1]
    if (last && s.start < last.end) {
      last.end = Math.max(last.end, s.end)
      if (rank(s.kind) < rank(last.kind)) last.kind = s.kind
      continue
    }
    out.push({ ...s })
  }
  return out
}

/**
 * 遮盖一段文本。
 *
 * @param {string} text
 * @returns {{text:string, hits:Array<{kind:string,label:string,count:number}>}} `count` 是该类别的命中段数
 */
export function maskSensitive(text) {
  const src = String(text ?? '')
  const spans = mergeSpans(findSensitiveSpans(src))
  if (!spans.length) return { text: src, hits: [] }
  let out = ''
  let cursor = 0
  const counts = new Map()
  for (const s of spans) {
    out += src.slice(cursor, s.start) + maskPlaceholder(s.kind)
    cursor = s.end
    counts.set(s.kind, (counts.get(s.kind) ?? 0) + 1)
  }
  out += src.slice(cursor)
  const hits = [...counts].map(([kind, count]) => ({ kind, label: MASK_LABEL[kind], count }))
  return { text: out, hits }
}

/** 只要遮盖后的文本 */
export function maskSensitiveText(text) { return maskSensitive(text).text }

/** 文本里是否有敏感片段（不产出遮盖结果，供判据 / 诊断用） */
export function hasSensitive(text) { return findSensitiveSpans(text).length > 0 }
