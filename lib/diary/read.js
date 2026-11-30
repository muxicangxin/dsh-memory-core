/**
 * 日记**读**实现（E4；契约 §15 规矩①：别人的数据只经 service —— 日记文件归记忆层，
 * 读也必须由记忆层提供，autonomy 不再直接读盘）。
 *
 * 语义基线 = autonomy 旧实现 `lib/run/diary-read.js`（本仓已无该实现）。
 * ⚠ pitfalls §0.4：「照抄现成实现」是工作量的高危假设 —— 这里不是 `cp`，是**按语义新写**，
 *   并用 `tests/diary-list-parity.test.mjs` 与**旧实现的逐字副本**在**真实日记目录**上逐字段对拍。
 *
 * 边界（写死）：
 * - **只读**：只用 `readdirSync` / `readFileSync` / `statSync`，不写、不改、不删；
 * - `root` 只由服务层传（固定 `${DATA_DIR}/diary`），**不接受任何用户路径参数**；
 * - 目录名必须是 `YYYY-MM-DD`（`_import`/`tmp` 之类一律跳过）；文件名必须是 `HHMMSS-SS.md`；
 * - 前端排序：目录名倒序（最近在前）、同目录内文件名倒序（同一秒多篇时 seq 大的在前）。
 *
 * 返回形状与旧实现**逐字段相同**（含 `file`/`bytes`/`chars`/`truncated`/错误码），
 * 因为 `dy_life_diary_read` 的对外输出就是它的直接投影。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** 默认取最近 3 篇 */
export const DIARY_READ_DEFAULT_LIMIT = 3
/** 一次最多 20 篇 */
export const DIARY_READ_MAX_LIMIT = 20
/** 每篇正文默认截 1200 字 */
export const DIARY_READ_DEFAULT_MAX_CHARS = 1200
/** 每篇正文字数上限 4000 */
export const DIARY_READ_MAX_CHARS = 4000

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const FILE_RE = /^[0-9]{6}-[0-9]{2,3}\.md$/
/**
 * R-71：被过滤掉的「补记」文件名前缀。她的意见（2026-11-30 18:09）：
 * 「那天没写」和「那天只有补记、被过滤了」不该报同一句话。
 */
const BACKFILL_PREFIX = '不该写-'
/** ONLY_FILTERED 里最多回几个文件名（只给 invalid-name 档，便于定位） */
const FILTERED_NAMES_MAX = 5

const clampInt = (v, min, max, fallback) => {
  const n = Math.floor(Number(v))
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

/** frontmatter（`---\nkey: value\n---\n\n正文`）→ `{meta, body}`；body 去尾空白 */
function parseEntry(raw) {
  const meta = {}
  let body = raw
  if (raw.startsWith('---\n')) {
    const end = raw.indexOf('\n---\n', 3)
    if (end > 0) {
      for (const line of raw.slice(4, end).split('\n')) {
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

/** 要看的日期目录：给了 date 就只看那一天（格式不对 ⇒ 空）；没给就全部日期目录，新的在前 */
function dateDirs(root, date) {
  if (date) return DATE_RE.test(date) ? [date] : []
  try {
    return readdirSync(root).filter((n) => DATE_RE.test(n)).sort().reverse()
  } catch {
    return []
  }
}

/**
 * 列日记。
 *
 * @param {object} o
 * @param {string} o.root     日记根目录（**服务层固定**，测试可传临时目录）
 * @param {string} [o.date]   `YYYY-MM-DD`；给了就只读那天
 * @param {number} [o.limit]  1..20，默认 3
 * @param {number} [o.maxChars] 每篇正文截断 200..4000，默认 1200
 * @returns {{ok:boolean, code?:string, error?:string, count?:number, date?:string|null,
 *   limit?:number, maxChars?:number, entries?:Array}}
 */
export function listDiaryEntries({ root = '', date = null, limit, maxChars } = {}) {
  const wantDate = date === null || date === undefined || date === '' ? null : String(date).trim()
  if (wantDate && !DATE_RE.test(wantDate)) return { ok: false, code: 'BAD_DATE', error: '日期格式应为 YYYY-MM-DD' }

  const lim = clampInt(limit, 1, DIARY_READ_MAX_LIMIT, DIARY_READ_DEFAULT_LIMIT)
  const cap = clampInt(maxChars, 200, DIARY_READ_MAX_CHARS, DIARY_READ_DEFAULT_MAX_CHARS)

  const entries = []
  // R-71：**只增**——给了 date 且该日期目录「一个合格文件都没有、但确实有文件」时记下来，
  // 让「那天真没写」（NO_ENTRIES）与「那天只有被过滤的补记」（ONLY_FILTERED）能分开报。
  let filteredOnly = null
  try {
    for (const d of dateDirs(String(root ?? ''), wantDate)) {
      const dir = join(String(root ?? ''), d)
      let dirents = []
      try {
        dirents = readdirSync(dir, { withFileTypes: true })
      } catch {
        continue
      }
      const files = dirents.map((x) => x.name).filter((f) => FILE_RE.test(f)).sort().reverse()
      if (wantDate && !files.length) {
        // 只数**文件**（子目录不算「有文件」）；目录不存在/空目录 ⇒ stray 为空 ⇒ 仍走原 NO_ENTRIES
        const stray = dirents.filter((x) => x.isFile()).map((x) => x.name).sort()
        if (stray.length) filteredOnly = stray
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
    // R-71：只有「被 FILE_RE 过滤掉的文件」时才换码；其余三种情形（目录不存在 / 目录空 /
    // 无 date 且全库空）**行为与返回值一个字节都不变**。
    if (filteredOnly) {
      const backfill = filteredOnly.every((n) => n.startsWith(BACKFILL_PREFIX))
      const out = {
        ok: false,
        code: 'ONLY_FILTERED',
        reason: backfill ? 'backfill' : 'invalid-name',
        error: backfill
          ? `${wantDate} 只有被标成『不该写』的补记，没有当天的正式日记`
          : `${wantDate} 只有不合格的文件名（已过滤），没有当天的正式日记`,
        date: wantDate,
        limit: lim,
        maxChars: cap,
        filtered: filteredOnly.length,
      }
      if (!backfill) out.filteredNames = filteredOnly.slice(0, FILTERED_NAMES_MAX)
      return out
    }
    return {
      ok: false,
      code: 'NO_ENTRIES',
      error: wantDate ? `${wantDate} 没有日记` : '还没有任何日记',
      date: wantDate,
      limit: lim,
      maxChars: cap,
    }
  }
  return { ok: true, count: entries.length, date: wantDate, limit: lim, maxChars: cap, entries }
}
