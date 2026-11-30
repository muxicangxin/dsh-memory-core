/**
 * **参考实现（对拍基准）** —— 逐字复制自 E4 收口前的 autonomy `lib/run/diary-read.js`。
 *
 * 用途：`tests/diary-list-parity.test.mjs` 用它和记忆层新实现（`lib/diary/read.js`）在
 * **真实日记目录**上逐字段对拍。它**不是**生产代码，不会被任何 lib 引用；
 * 保留它是为了「参考实现独立于被测实现」（pitfalls §0.10：等价声明必须靠差分对拍）。
 *
 * 许可/归属：本仓自己的历史代码（同一作者、同一项目），复制过来只为对拍。
 */
/**
 * 只读日记：列最近 N 篇 / 读指定某一天。
 *
 * 与 diary-append.js 共用同一目录与 frontmatter 格式（`---\nkey: value\n---\n\n正文`）。
 * 纪律：
 *   - **绝不写盘**（只 readdir/readFile/stat）；
 *   - 目录名必须是 `YYYY-MM-DD`（`_import` 之类一律跳过）；
 *   - root 只能由调用方传入（工具层固定 DIARY_APPEND_ROOT，不接受用户路径）。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
const DIARY_APPEND_ROOT = ''

export const DIARY_READ_DEFAULT_LIMIT = 3
export const DIARY_READ_MAX_LIMIT = 20
export const DIARY_READ_DEFAULT_MAX_CHARS = 1200
export const DIARY_READ_MAX_CHARS = 4000

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const FILE_RE = /^[0-9]{6}-[0-9]{2,3}\.md$/

const clampInt = (v, min, max, fallback) => {
  const n = Math.floor(Number(v))
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

function parseEntry(raw) {
  const meta = {}
  let body = raw
  if (raw.startsWith('---\n')) {
    const end = raw.indexOf('\n---\n', 3)
    if (end > 0) {
      const head = raw.slice(4, end)
      for (const line of head.split('\n')) {
        const i = line.indexOf(':')
        if (i <= 0) continue
        const k = line.slice(0, i).trim()
        const v = line.slice(i + 1).trim()
        if (k) meta[k] = v
      }
      body = raw.slice(end + 5).replace(/^\n+/, '')
    }
  }
  return { meta, body: body.replace(/\s+$/, '') }
}

function dateDirs(root, date) {
  if (date) return DATE_RE.test(date) ? [date] : []
  let names = []
  try {
    names = readdirSync(root)
  } catch {
    return []
  }
  return names.filter((n) => DATE_RE.test(n)).sort().reverse()
}

/**
 * @param {object} o
 * @param {string} [o.root] 日记根目录（工具层固定，测试可传 tmp）
 * @param {string} [o.date] `YYYY-MM-DD`；给了就只读那一天
 * @param {number} [o.limit] 1..20，默认 3
 * @param {number} [o.maxChars] 每篇正文截断长度 200..4000，默认 1200
 * @returns {{ok:boolean, code?:string, count?:number, entries?:Array, date?:string|null, limit?:number, maxChars?:number}}
 */
export function listDiary({ root = DIARY_APPEND_ROOT, date = null, limit, maxChars, now = Date.now() } = {}) {
  const wantDate = date === null || date === undefined || date === '' ? null : String(date).trim()
  if (wantDate && !DATE_RE.test(wantDate)) return { ok: false, code: 'BAD_DATE', error: '日期格式应为 YYYY-MM-DD' }

  const lim = clampInt(limit, 1, DIARY_READ_MAX_LIMIT, DIARY_READ_DEFAULT_LIMIT)
  const cap = clampInt(maxChars, 200, DIARY_READ_MAX_CHARS, DIARY_READ_DEFAULT_MAX_CHARS)

  const entries = []
  const dirs = dateDirs(root, wantDate)
  try {
    for (const d of dirs) {
      const dir = join(root, d)
      let files = []
      try {
        files = readdirSync(dir).filter((f) => FILE_RE.test(f)).sort().reverse()
      } catch {
        continue
      }
      for (const f of files) {
        if (entries.length >= lim) break
        const file = join(dir, f)
        let raw = ''
        let bytes = 0
        try {
          raw = readFileSync(file, 'utf8')
          bytes = statSync(file).size
        } catch {
          continue
        }
        const { meta, body } = parseEntry(raw)
        const truncated = body.length > cap
        entries.push({
          id: meta.id ?? '',
          date: meta.date ?? d,
          at: Number(meta.at ?? 0) || null,
          seq: Number(meta.seq ?? 0) || null,
          author: meta.author ?? '',
          title: meta.title ?? '',
          mood: meta.mood ?? '',
          tags: meta.tags ?? '',
          file,
          bytes,
          chars: body.length,
          truncated,
          text: truncated ? `${body.slice(0, cap)}…` : body,
        })
      }
      if (entries.length >= lim) break
    }
  } catch (e) {
    return { ok: false, code: 'READ_FAILED', error: String(e?.message ?? e) }
  }

  if (!entries.length) {
    return { ok: false, code: 'NO_ENTRIES', error: wantDate ? `${wantDate} 没有日记` : '还没有任何日记', date: wantDate, limit: lim, maxChars: cap }
  }
  return { ok: true, count: entries.length, date: wantDate, limit: lim, maxChars: cap, entries }
}
