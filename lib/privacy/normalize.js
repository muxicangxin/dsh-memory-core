/**
 * 判定用归一化（2026-11-28 B-1b，依据 RT-10 P1-1）。
 *
 * 只用于**判定**：把同一段敏感信息的各种写法压到同一个形态，再跑判据；
 * 命中后由调用方把区间映射回**原文**再去遮盖，所以正文里保留原样（全角还是全角）。
 *
 * 做四件事：
 *   1. NFKC（`１`→`1`、`ａ`→`a`、全角空格→半角空格）；
 *   2. 去零宽字符（U+200B–U+200F / U+2060 / U+FEFF）——插在号码中间是常见绕过手法；
 *   3. 连续空白压成一个空格（`6-8-4` 的「双空格分组」压完才认得出是一串数字）；
 *   4. 中文数字 → 阿拉伯数字（`三号楼`→`3号楼`、`五零一室`→`501室`），只做**逐位**映射
 *      与 `X十[Y]` / `十Y` 这类简单量级，不做 `三百千` 的算术（地址门牌里极少见，见交付报告「已知问题」）。
 *
 * `map` 与归一化文本等长：`map[i]` = 归一化文本第 i 个字符在**原串**里的下标。
 * 因此 `[s,e)` 的归一化区间可以还原成原串区间 `[map[s], map[e-1]+1)`。
 */

const ZERO_WIDTH = /[\u200b-\u200f\u2060\ufeff]/
const isSpace = (ch) => /\s/.test(ch) || ch === '\u3000'

const CN_DIGIT = { 零: '0', 〇: '0', 一: '1', 二: '2', 两: '2', 三: '3', 四: '4', 五: '5', 六: '6', 七: '7', 八: '8', 九: '9' }
// 单字也要转：「三号楼」「二单元」都是 1 个数字字符；只转数字字符，误伤面仅限「一下」「两个」这类口语，
// 而判定侧只看四类判据，不会因此多遮（见 tests/privacy-mask.test.mjs 的反例）
const CN_RUN = /[零〇一二三四五六七八九两十]+/g

/** 把一段中文数字串转成阿拉伯数字串（只用于判定；长度可变） */
export function cnDigits(run) {
  let s = String(run ?? '')
  if (!s) return ''
  s = s.replace(/([一二两三四五六七八九])十([一二三四五六七八九])/g, (_, a, b) => `${CN_DIGIT[a]}${CN_DIGIT[b]}`)
    .replace(/([一二两三四五六七八九])十/g, (_, a) => `${CN_DIGIT[a]}0`)
    .replace(/十([一二三四五六七八九])/g, (_, b) => `1${CN_DIGIT[b]}`)
    .replace(/十/g, '10')
  let out = ''
  for (const ch of s) out += CN_DIGIT[ch] ?? ch
  return out
}

/**
 * 判定用归一化。
 * @param {string} input
 * @returns {{text:string, map:number[]}} `map[i]` = 归一化文本第 i 个字符对应的原串下标
 */
export function normalizeForDetect(input) {
  const src = String(input ?? '')
  const chars = []
  let map = []
  let lastWasSpace = false
  let i = 0
  for (const ch of src) {
    const at = i
    i += ch.length
    if (ZERO_WIDTH.test(ch)) continue
    // 换行是**硬边界**：必须原样保留在归一化文本里，否则跨行的数字会被压成一串
    // （`…2222\n18:34:52` 会连成 20 位数字，命中「≥16 位」后把换行和下一行开头一起吞掉）。
    // 保留 \n 之后，所有判据里的 `[ -]?` 都不可能跨行匹配。
    if (ch === '\n') {
      chars.push('\n')
      map.push(at)
      lastWasSpace = false
      continue
    }
    if (isSpace(ch)) {
      if (lastWasSpace) continue
      lastWasSpace = true
      chars.push(' ')
      map.push(at)
      continue
    }
    lastWasSpace = false
    const nf = ch.normalize('NFKC')
    for (const c of nf) { chars.push(c); map.push(at) }
  }
  const text1 = chars.join('')

  // 中文数字：在 text1 上整段替换，输出字符统一映射到该段的起点
  let text2 = ''
  const map2 = []
  let cursor = 0
  CN_RUN.lastIndex = 0
  for (const m of text1.matchAll(CN_RUN)) {
    const start = m.index
    if (start > cursor) {
      text2 += text1.slice(cursor, start)
      for (let k = cursor; k < start; k++) map2.push(map[k])
    }
    const out = cnDigits(m[0])
    text2 += out
    // 输出字符尽量一对一映射回原串（`五零一室`→`501室` 是 1:1，遮出来的原文区间才准）；
    // 长度发生变化时（`十八`→`18`）超出部分一律指向该段最后那个原字符，宁可多遮一个字。
    const runLen = m[0].length
    for (let k = 0; k < out.length; k++) map2.push(map[start + Math.min(k, runLen - 1)])
    cursor = start + m[0].length
  }
  if (cursor < text1.length) {
    text2 += text1.slice(cursor)
    for (let k = cursor; k < text1.length; k++) map2.push(map[k])
  }
  return { text: text2, map: map2 }
}

/** 只要归一化文本（出站闸门的逐字比对用它，语料与待判文本必须同一套归一化） */
export function normalizeText(input) { return normalizeForDetect(input).text }
