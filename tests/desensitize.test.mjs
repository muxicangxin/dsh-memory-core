/**
 * D1 脱敏回归（阶段 2.5a）
 *
 * 1. 源码/脚本/测试/README/package.json 里不含真实主人 QQ 号（分片拼接，避免测试自己写死）
 * 2. resolveOwner：ownerPrivateDir 解析、ownerQQ 拼目录、两者都缺 → ok:false
 * 3. 主人身份缺失时插件**不崩**：不注入、不写主人记忆，工具明确拒绝
 * 4. （E9）**4 类真实标识**——群号 / 她的 QQ / 真实群成员 / 真实 self uuid——全仓扫，黑名单只存 sha256
 */
import assert from 'node:assert'
import { readdirSync, readFileSync, statSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { rmSync } from 'node:fs'

process.env.DY_MEMORY_DIR = '/tmp/dy-desens-' + process.pid
rmSync(process.env.DY_MEMORY_DIR, { recursive: true, force: true })

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
// E9 r3：删掉原来的 NEEDLE（把真主人 QQ 分片拼回）—— 它与下面 sha256 黑名单第 6 条**功能重复**，
// 而分片本身仍是「可重建真值」的原料（红队 P2-1）。现在只保留 sha256 黑名单一条路。

// ── E9 r4（本轮升级）：真实标识全仓闸门 ────────────────────────────────────────
// 上一版只有「固定 6 条 sha256」，六个真值在外面裸奔却全绿（实测 11 文件 32 处、
// 8 文件 19 处、4 处、2 文件 3 处 全都漏了；下面只记计数，不回显漏的是什么）。本轮改成四层：
//   ① **固定 sha256 表**（HISTORICAL：源已脱敏 / 已不可推导的历史真值，留着挡扩散）
//   ② **真源推导**：profile 的 owner 身份 + selfId、/root/.dsh/sessions、/sdcard/DSHA/渠道/*
//   ③ **fail-closed**：真源不可读默认 assert.fail，唯一逃生口 DY_DESENSITIZE_ALLOW_MISSING_TRUTH=1
//   ④ **中文显示名黑名单**：2–6 字中文子串算 sha256 比对；只存哈希，报错只给 file:line + 哈希前 12 位
//   ⑤ **运行期昵称的文件级白名单**（R3）：只有 5 个**运行时清单**文件可以出现那两个昵称，
//      按相对路径 + 按「这个文件真正用到的那几个昵称」放行；路径不存在 / 复制到别处 / 任何其它文件 ⇒ 照旧红
// **只存 sha256**：明文黑名单等于「为检测泄漏又把真值写一遍」（pitfalls §1）。
// 扫描方式是「抽候选 token → 算 sha256 → 比对」，不扫字面量：真值被拼进 `qq-群/<真值>`、
// `self:<uuid>` 这类更长的串里也能命中。
const sha = (token) => createHash('sha256').update(String(token), 'utf8').digest('hex')

/** 固定黑名单：`[sha256, 类别]`。类别只描述「是哪一类」，不写值、不写能反推值的提示。 */
const HISTORICAL_SHA256 = [
  // —— 上一版就有的 6 条（保留，标注 HISTORICAL）——
  ['2fc202dc8ce1d098abc9ffaca4fd4cae62feb314596c93e6a5f523d3abfb4877', 'owner.qq'], // 主人 QQ（profile owner.identities.qq，当前真源仍在）
  ['4ba626100ce6bf4a121584b909a241790cb4d18f0c59db07ce81c839e3a758c0', 'self.qq'], // 她自己的 QQ（桥登录号；桥源已脱敏 ⇒ 已无当前真源，HISTORICAL）
  ['62d79ebf51e5a22728c39544ca36a3f85ba96972f7428b75e5951e7961cbebe2', 'group.qq'], // 一个真实 QQ 群号（HISTORICAL：本轮未被替换口径覆盖，靠固定表挡）
  ['0bf4ec6f00b5d5eddfa9b3eb768a2ea72b9fc4fb86bd407bb3a554d7970e1017', 'group.member.qq'], // 一个真实群成员 QQ（HISTORICAL）
  ['d6164c630e5140ab65d56e78cb9e229f6f86b6a5dc91b78f24743f1e8458e6cb', 'self.uuid'], // selfId 的 uuid 段（裸形）
  ['ed8a149de0cacb2f73f294a6f3aca1432822f6089fedee4f534a879b29ea3d59', 'self.uuid.self:'], // 同一 uuid 的 `self:` 形态
  // —— 本轮新增：之前完全漏掉的 6 个真值（4 个号 + 3 个邮箱，其中群号/主人 QQ 与上面重复则共用）——
  ['ce9ad0d7295fd309b60f42e9bda4ab082696c01d3013724fc9ee64f0b309c9d5', 'private.qq'], // 一个真人好友的 QQ（本机有他的私聊房）
  ['1271bf925b18a80e88dcf182a223404d8722a10cccf4a24405099305eb120412', 'private.qq'], // 一个私聊房号，同时也是某邮箱前缀
  ['26d39a3c9bdff9a0159ef696285226f96a5f1cf2875dc3cc6fcc1b69b6d07f11', 'group.qq'], // 一个真实 QQ 群号
  ['816be7be2db8c155b0acd55cc54463f8a9b24c470f8f13d430cd82a655d08934', 'owner.douyin'], // 主人抖音号
  ['f2b4439a1319cc98159ddbe35b92821b21823c3d6d75a5970ad432a8bf0d22d0', 'email'], // 一个真实邮箱（私聊房号拼出来的）
  ['866893375e9710a4e7989f91a7be9b1aa2d8a24ca424c7737f24fb41b65b49fa', 'email'], // 主人邮箱（由 QQ 拼出来的那个）
  ['3804ce035a8a6e8c81b85ba071c6d4a2834f8c5b06442507d56904850c67f371', 'email'], // 主人邮箱（另一个地址）
]

/** 中文显示名黑名单（sha256；本轮新增，抓中文昵称——数字/邮箱/uuid 三类 token 看不见它）。 */
const DISPLAY_NAME_SHA256 = [
  '8588b83db3029a1f769f4ee9e2469834f76f19f1d6b6f0561d087a7e1df03936', // 真·主人抖音昵称（3 字）
  '1f70438dfd578f63aa03377386067a8c132519542b025d33d2abc6109163373d', // 真·她自己的抖音昵称（2 字）
  '4e90448e828ef7d1828c7ee86618fa041c5e3d6ab6d0a871245505734fa85e84', // 真·一个真人昵称（2 字）
]
const DISPLAY_NAME_BLACKLIST = new Set(DISPLAY_NAME_SHA256.map((h) => String(h).toLowerCase()))

/* ── R3：运行期昵称的**文件级白名单**（放行的是「运行时清单」，不是「这两个昵称」）─────
 * 为什么必须放行（主控实测，不是推断）：真实语料 `raw_meta.raw_text` 里含「主人抖音昵称」的行
 * **910 行**，其中 `role='user'` **238 行**；真实样本形如 `主人：\n[<主人昵称>] 十点了哦，可以写日记了`
 * ⇒ `[<主人昵称>] ` 就是她真实消息的前缀，`lib/ingest/utterance.js` 的 PREFIX 剥的正是它。
 * （本文件不写那两个昵称的明文：写了会被本闸门自己判红，见运行输出。）
 * ⇒ 把这两个昵称从运行时清单里删掉/换掉＝**真实功能退化**，不是脱敏。
 * 为什么这不算纵容泄漏：**昵称非身份**（RT-05 已裁定：owner.identities 只认号 / 邮箱，名称类一律不认），
 * 昵称只活在下面这 5 个运行时启发式清单里；测试 / docs / README / 任何新文件出现它照旧红。
 * 边界（三条，都写进断言）：
 *   ① 按**相对路径**放行，路径必须真实存在（不存在 ⇒ 红）；
 *   ② 每条只放行它**真正用到的那几个昵称**（按 `DISPLAY_NAME_SHA256` 下标），不是整文件开锁；
 *   ③ 白名单条目数锁死（加一条必须动闸门，防「顺手多放行一个文件」）；
 *   ④ 每个文件的放行**命中数**也锁死（`hits`）：清单里那处昵称被换成合成名 ⇒ 命中数掉 ⇒ 红。
 *      —— 这条是「白名单不是装饰」的真正锁：只断言「> 0」的话，删掉一处真名仍然绿。
 */
const NICK = { owner: 0, her: 1 } // 下标 → DISPLAY_NAME_SHA256：0=主人的抖音昵称（3 字）、1=她自己的抖音昵称（2 字）
const RUNTIME_NICKNAME_ALLOWLIST = new Map([
  ['lib/ingest/utterance.js', {
    names: [NICK.owner],
    hits: 2,
    why: '运行时前缀剥离：`PREFIX` 剥 `[昵称] ` 原话前缀（真实语料 910 行 / 其中 role=user 238 行依赖）+ `STOP` 块级停用词「对…的主观印象」；昵称非身份（RT-05）',
  }],
  ['lib/ingest/classes.js', {
    names: [NICK.owner],
    hits: 1,
    why: '停用词表 `SKILL_KW_STOPWORDS`：教学句里昵称本身不许当触发词；昵称非身份（RT-05）',
  }],
  ['lib/ingest/quality.js', {
    names: [NICK.owner],
    hits: 2,
    why: '主语判定 `SUBJECT_RE` + `head.matchAll` 内联正则：判「这句有没有主语」时昵称算主语；昵称非身份（RT-05）',
  }],
  ['lib/index.js', {
    names: [NICK.owner],
    hits: 1,
    why: '调试日志里的 `hasSubject` 正则：与 quality.js 同口径，只影响 P4 日志；昵称非身份（RT-05）',
  }],
  ['lib/store/graph.js', {
    names: [NICK.owner, NICK.her],
    hits: 2,
    why: '实体抽取 `PERSON`：昵称要能进实体表（第三方真人名不还原：R1 授权，R5 起直接删项，不再留合成占位）；昵称非身份（RT-05）',
  }],
])

/** 该文件允许出现哪些显示名（null = 整文件不许出现任何真实昵称） */
function allowedNameHashes(rel) {
  const e = RUNTIME_NICKNAME_ALLOWLIST.get(rel)
  return e ? new Set(e.names.map((i) => DISPLAY_NAME_SHA256[i])) : null
}

/** 白名单条目指向的文件必须真的在扫描面里（否则这条豁免永不自检 = 永久后门） */
const missingAllowlistEntries = (map, present) => [...map.keys()].filter((rel) => !present.has(rel))

/* ── 真源推导（默认读生产真源；路径可被 env 覆盖，方便端到端造「源不可读」）────── */

const PROFILE_YML = process.env.DY_DESENSITIZE_PROFILE ?? '/root/.dsh/profiles/web/cordis.patch.yml'
const SESSIONS_DIR = process.env.DY_DESENSITIZE_SESSIONS ?? '/root/.dsh/sessions'
const CHANNELS_DIR = process.env.DY_DESENSITIZE_CHANNELS ?? '/sdcard/DSHA/渠道'
const ALLOW_MISSING_ENV = 'DY_DESENSITIZE_ALLOW_MISSING_TRUTH'
const allowMissingTruth = () => process.env[ALLOW_MISSING_ENV] === '1'

const NUM_TOKEN_RE = /(?<!\d)\d{9,12}(?!\d)/g
const EMAIL_TOKEN_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g
const UUID_TOKEN_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi

/** 从一段文本里抽「可能是身份」的 token（数字 / 邮箱 / uuid 裸形 + `self:` 形）。 */
function tokensOf(text) {
  const s = String(text)
  const out = new Set()
  for (const m of s.matchAll(new RegExp(NUM_TOKEN_RE.source, 'g'))) out.add(m[0])
  for (const m of s.matchAll(new RegExp(EMAIL_TOKEN_RE.source, 'g'))) out.add(m[0])
  for (const m of s.matchAll(new RegExp(UUID_TOKEN_RE.source, 'gi'))) {
    const u = m[0].toLowerCase()
    out.add(u)
    out.add(`self:${u}`)
  }
  return out
}

/**
 * 真源推导：把「机器上确实存在的身份」变成 token 集合。
 * 只取**身份形态**的值：profile 里带引号的字符串值（真值在 yaml 里都写成带引号的字符串）
 * + 全文件邮箱 + uuid；sessions / 渠道目录名里的 9–12 位数字；不做任何字面量白名单。
 */
function deriveTruth() {
  const missing = []
  const tokens = new Set()
  const add = (set) => { for (const t of set) tokens.add(t) }

  try {
    const yml = readFileSync(PROFILE_YML, 'utf8')
    // ① 带引号的字符串值（覆盖 owner.identities.* / ownerAllowlist / qqIds / selfId 等）
    for (const m of yml.matchAll(/"[^"\n]*"/g)) add(tokensOf(m[0]))
    // ② 无引号的邮箱 / uuid（yaml 允许裸值）
    for (const t of tokensOf(yml)) if (t.includes('@') || t.length > 20) tokens.add(t)
  } catch (e) {
    missing.push({ klass: 'profile', from: PROFILE_YML, reason: e.code ?? e.message })
  }

  try {
    for (const name of readdirSync(SESSIONS_DIR)) add(tokensOf(name))
  } catch (e) {
    missing.push({ klass: 'env.sessions', from: SESSIONS_DIR, reason: e.code ?? e.message })
  }

  try {
    for (const name of readdirSync(CHANNELS_DIR)) add(tokensOf(name))
    for (const sub of readdirSync(CHANNELS_DIR)) {
      let kids = []
      try { kids = readdirSync(join(CHANNELS_DIR, sub)) } catch { continue }
      for (const name of kids) add(tokensOf(name))
    }
  } catch (e) {
    missing.push({ klass: 'env.channels', from: CHANNELS_DIR, reason: e.code ?? e.message })
  }

  return { tokens, missing }
}

/**
 * 真源缺失的决定口（fail-closed 的唯一判据点）：默认 fail；只有显式 env 才 skip。
 * 抽成纯函数是为了能被装置自检和端到端用例直接钉住。
 */
function decideMissingTruth({ missing, allow = allowMissingTruth() }) {
  if (!missing.length) return { mode: 'none', message: '' }
  const detail = missing.map((m) => `  · ${m.klass} ← ${m.from}（${m.reason}）`).join('\n')
  const message = [
    '[脱敏] 真源不可读，无法断言「黑名单 ⊇ 真源」——默认必须红（fail-closed）：',
    detail,
    `确实要跑请显式设 ${ALLOW_MISSING_ENV}=1（会先打印上面这段原因再跳过该真源）；`,
    '不许把「推导为空」当成通过：那等于闸门变装饰。',
  ].join('\n')
  return { mode: allow ? 'skip' : 'fail', message }
}

const DERIVED = deriveTruth()

/** 抽候选：≥9 位数字串的全长与其 9~12 位子串 + uuid（bare / self: 两种形态） */
function* candidates(text) {
  const s = String(text)
  for (const m of s.matchAll(/\d{9,}/g)) {
    const run = m[0]
    for (let len = 9; len <= Math.min(run.length, 12); len += 1) {
      for (let i = 0; i + len <= run.length; i += 1) yield { token: run.slice(i, i + len), index: m.index + i }
    }
  }
  for (const m of s.matchAll(/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g)) {
    const bare = m[0].toLowerCase()
    yield { token: bare, index: m.index }
    yield { token: `self:${bare}`, index: m.index }
  }
}

/**
 * 分片重建（E9 r3）：相邻数字片段（间隔 ≤200 字符）做「相拼 / 数值相加」，再算 sha256 比对。
 * 红队 `fragment-scan.mjs` 抓到的 4 处泄漏全是这种形态。
 * 窗口 200 字符：覆盖「同一行相邻」「相邻两行」「隔着几个标识符」的拆法
 * （RC 实测：只取紧邻一对时，把两段写到相邻两行就能绕过 ⇒ 这里改成窗口内所有对）。
 * 配对只与黑名单里的少量 sha256 比较，误报面≈0；用 MAX_PAIRS 兜住极端文件。
 */
function* fragments(text) {
  const s = String(text)
  const runs = [...s.matchAll(/\d{1,12}/g)].map((m) => ({ digits: m[0], start: m.index, end: m.index + m[0].length }))
  const MAX_PAIRS = 20000
  let pairs = 0
  for (let i = 0; i < runs.length; i += 1) {
    for (let j = i + 1; j < runs.length; j += 1) {
      const a = runs[i]
      const b = runs[j]
      if (b.start - a.end > 200) break
      if (++pairs > MAX_PAIRS) return
      const concat = a.digits + b.digits
      if (concat.length >= 9 && concat.length <= 12) yield { token: concat, index: a.start }
      const sum = String(Number(a.digits) + Number(b.digits))
      if (sum.length >= 9 && sum.length <= 12) yield { token: sum, index: a.start }
    }
  }
}

/** 命中返回「行号 + hash 前 12 位 + 脱敏行」（不打印真值，理由同上） */
function scanText(text, banned) {
  const s = String(text)
  const lines = s.split('\n')
  const hits = []
  const seen = new Set()
  for (const { token, index } of [...candidates(s), ...fragments(s)]) {
    const h = sha(token)
    if (!banned.has(h)) continue
    const lineNo = s.slice(0, index).split('\n').length
    if (seen.has(`${lineNo}:${h}`)) continue
    seen.add(`${lineNo}:${h}`)
    hits.push({
      lineNo,
      hashHead: h.slice(0, 12),
      maskedLine: String(lines[lineNo - 1] ?? '')
        .replace(/[0-9a-fA-F]{6,}/g, (m) => '#'.repeat(m.length))
        .replace(/\d/g, '#')
        .trim()
        .slice(0, 160),
    })
  }
  return hits.sort((x, y) => x.lineNo - y.lineNo)
}

/**
 * CJK 分片重建：相邻两个中文段（间隔 ≤200 字符）拼起来，跨边界的那几个 2–6 字子串也参与比对。
 * 专治「把昵称拆成两段再拼」的写法（两个字符串字面量相加 / 模板字符串）—— 只扫单段会漏。
 */
function* nameFragmentWindows(text) {
  const s = String(text)
  const runs = [...s.matchAll(new RegExp(CJK_RUN_RE.source, 'g'))].map((m) => ({ t: m[0], a: m.index, b: m.index + m[0].length }))
  for (let i = 0; i + 1 < runs.length; i += 1) {
    const L = runs[i]
    const R = runs[i + 1]
    if (R.a - L.b > 200) continue
    yield { joined: L.t + R.t, boundary: L.t.length, at: L.a }
  }
}

/**
 * 中文显示名扫描：把文本里每个 CJK 连续段切成 2–6 字子串，逐个算 sha256 比对。
 * **返回里不含命中词**（错误信息里也不含），只给行号 + 哈希前 12 位。
 */
const CJK_RUN_RE = /[\u4e00-\u9fff]+/g
function scanNames(text, banned = DISPLAY_NAME_BLACKLIST) {
  const s = String(text)
  const hits = []
  const seen = new Set()
  for (const m of s.matchAll(new RegExp(CJK_RUN_RE.source, 'g'))) {
    const run = m[0]
    for (let len = 2; len <= Math.min(6, run.length); len += 1) {
      for (let i = 0; i + len <= run.length; i += 1) {
        const h = sha(run.slice(i, i + len))
        if (!banned.has(h)) continue
        const at = m.index + i
        if (seen.has(`${at}:${h}`)) continue
        seen.add(`${at}:${h}`)
        hits.push({ lineNo: s.slice(0, at).split('\n').length, hash: h, hashHead: h.slice(0, 12) })
      }
    }
  }
  // 分片重建：跨「相邻两段中文」边界的子串
  for (const { joined, boundary, at } of nameFragmentWindows(s)) {
    for (let len = 2; len <= 6; len += 1) {
      for (let st = Math.max(0, boundary - len + 1); st < boundary && st + len <= joined.length; st += 1) {
        const h = sha(joined.slice(st, st + len))
        if (!banned.has(h)) continue
        const pos = at + st
        if (seen.has(`${pos}:${h}`)) continue
        seen.add(`${pos}:${h}`)
        hits.push({ lineNo: s.slice(0, pos).split('\n').length, hash: h, hashHead: h.slice(0, 12) })
      }
    }
  }
  return hits.sort((x, y) => x.lineNo - y.lineNo)
}

// `base` 是另一条测试在运行期用 `git archive` 解出来的 HEAD 副本（临时物），
// 扫它只会让结果随运行顺序抖动 ⇒ 跳过。
const SKIP_DIRS = new Set(['node_modules', 'ort', 'logs', 'raw', '.git', '.cache', 'tmp', 'base'])
// `.bak-20261106-154205` 这类备份是**带扩展名**的（`home.js.bak-…`），只写 `\.bak\.\d+$` 会漏扫
// ⇒ 连同 `-` 分隔的备份一起扫（R4 已把构建树里那个 77 KB 的 `lib/run/home.js.bak-*` 删掉，
//   **扫描规则故意保留**：公开仓不该有备份，但闸门要能抓「将来又混进来一个」）。
const SCAN_EXT = /\.(mjs|js|json|md|yml|yaml|py|sh|txt)$/

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue
    const p = join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) walk(p, out)
    else if (SCAN_EXT.test(name) || /\.bak[-.]\d[\d-]*$/.test(name)) out.push(p)
  }
  return out
}

const files = walk(ROOT)
assert.ok(files.length > 20, `扫描文件太少，可能路径不对：${files.length}`)
const relPath = (f) => f.replace(ROOT + '/', '')

// ── 真源缺失 ⇒ 默认红（fail-closed）───────────────────────────────────────────
{
  const d = decideMissingTruth({ missing: DERIVED.missing })
  if (d.mode === 'fail') assert.fail(d.message)
  if (d.mode === 'skip') console.warn(d.message)
  assert.ok(DERIVED.tokens.size > 0, '[脱敏] 真源推导出 0 个 token —— 说明解析写错了（不许当通过）')
}

const BANNED = new Set([...HISTORICAL_SHA256.map(([h]) => h), ...[...DERIVED.tokens].map(sha)])

// ── 白名单条目自检（先于扫描：不存在的路径必须先红，别让它变成永久豁免）──────────
{
  const present = new Set(files.map(relPath))
  assert.deepEqual(
    missingAllowlistEntries(RUNTIME_NICKNAME_ALLOWLIST, present),
    [],
    `[脱敏] 运行期昵称白名单里有**不存在**的文件路径（白名单会变成永久后门）：\n${missingAllowlistEntries(RUNTIME_NICKNAME_ALLOWLIST, present).join('\n')}`,
  )
  // 预算锁：条目数不许悄悄变多（多放行一个文件必须动闸门并写理由）
  assert.equal(
    RUNTIME_NICKNAME_ALLOWLIST.size,
    5,
    `[脱敏] 运行期昵称白名单条目数变了（期望 5）：${RUNTIME_NICKNAME_ALLOWLIST.size}`,
  )
  for (const [rel, e] of RUNTIME_NICKNAME_ALLOWLIST) {
    assert.ok(String(e.why ?? '').length >= 10, `[脱敏] 白名单条目必须带理由：${rel}`)
    assert.ok(Array.isArray(e.names) && e.names.length >= 1, `[脱敏] 白名单条目必须限定放行哪几个昵称：${rel}`)
  }
}

/**
 * 一个文件的显示名判定：白名单**按路径**放行，且只放行该文件声明的那几个昵称。
 * 返回 `{ red, allowed }`：`red` 进断言，`allowed` 只计数（供「白名单不是装饰」的自检）。
 */
function nameHitsFor(rel, text) {
  const allow = allowedNameHashes(rel)
  const red = []
  const allowed = []
  for (const h of scanNames(text)) {
    const line = `${rel}:${h.lineNo}  sha256=${h.hashHead}…`
    if (allow && allow.has(h.hash)) allowed.push(line)
    else red.push(line)
  }
  return { red, allowed }
}

// ── 全仓扫描：真实标识 + 中文显示名（白名单只对 5 个运行时清单文件生效）────────────
{
  const tokenHits = []
  const nameHits = []
  const allowedNameHits = []
  const allowedByRel = new Map()
  for (const f of files) {
    const text = readFileSync(f, 'utf8')
    for (const h of scanText(text, BANNED)) {
      tokenHits.push(`${relPath(f)}:${h.lineNo}  sha256=${h.hashHead}…  ${h.maskedLine}`)
    }
    const { red, allowed } = nameHitsFor(relPath(f), text)
    nameHits.push(...red)
    allowedNameHits.push(...allowed)
    if (allowed.length) allowedByRel.set(relPath(f), allowed.length)
  }
  assert.deepEqual(
    tokenHits,
    [],
    `[脱敏] 源码/测试/README/配置里不得出现真实标识（数字 / 邮箱 / uuid；已脱敏输出，按行号去原文看）：\n${tokenHits.join('\n')}`,
  )
  assert.deepEqual(
    nameHits,
    [],
    `[脱敏] 不得出现真实中文显示名（只给 file:line + 哈希前 12 位，不回显命中词）：\n${nameHits.join('\n')}`,
  )
  // 白名单必须是「真用上了」，而且要一处不少：每个文件的放行命中数对不上 ⇒ 红
  assert.ok(
    allowedNameHits.length > 0,
    '[脱敏] 运行期昵称白名单一条都没命中 —— 说明运行时清单又被换成合成名了（那是功能退化），白名单也不该留着',
  )
  for (const [rel, e] of RUNTIME_NICKNAME_ALLOWLIST) {
    const got = allowedByRel.get(rel) ?? 0
    assert.equal(
      got,
      e.hits,
      `[脱敏] ${rel} 里被放行的运行时昵称命中 ${got} 处，期望 ${e.hits} 处`
        + '（清单里那处昵称被删/被换成合成名 = 真实功能退化；确需改动必须同轮改这里并写理由）',
    )
  }
  console.log(
    `[e9] memory：扫描 ${files.length} 个文件，黑名单 ${BANNED.size} 条（固定 ${HISTORICAL_SHA256.length} + 真源推导 ${DERIVED.tokens.size}）`
      + ` + 显示名 ${DISPLAY_NAME_BLACKLIST.size} 条，命中 0`
      + `；运行期昵称白名单 ${RUNTIME_NICKNAME_ALLOWLIST.size} 个文件共放行 ${allowedNameHits.length} 处（其余文件一律照旧红）`,
  )
}

// ── 装置自检：喂「假真值」必须判红；正常号必须判绿（匹配器写错时闸门会永远绿）──
{
  const FAKE = ['999', '888', '777'].join('')
  const FAKE_NAME = '甲乙' + '丙丁' // 自造，非任何真人昵称
  const fakeBanned = new Set([sha(FAKE), sha(FAKE_NAME), sha('甲乙丙丁戊')])
  for (const src of [
    `const qq = '${FAKE}'`,
    `const dir = '/sdcard/DSHA/渠道/qq-群/${FAKE}'`,
    `person: person:contact:qq:group:${FAKE}`,
  ]) {
    assert.ok(scanText(src, fakeBanned).length >= 1, `[脱敏] 假真值必须被判红：${src.replace(/\d/g, '#')}`)
  }
  // 分片重建：假真值拆两段写，r3 的分片扫描必须抓到
  for (const src of [`const x = '999' + '888777'`, `const y = '999'+'888777'`, `const z = [999, 888777]`]) {
    assert.ok(scanText(src, fakeBanned).length >= 1, `[脱敏] 分片拼接必须被判红：${src.replace(/\d/g, '#')}`)
  }
  // 显示名：假名判红（整词 / 句中 / 跨行拆开都要抓）
  for (const src of [`// 昵称是 ${FAKE_NAME}`, `const a = '前缀${FAKE_NAME}后缀'`, `${FAKE_NAME}\n${FAKE_NAME}`]) {
    assert.ok(scanNames(src, fakeBanned).length >= 1, `[脱敏] 假显示名必须被判红：${src.replace(/[\u4e00-\u9fff]/g, '◻')}`)
  }
  // 分片重建自检：把假名拆成两段再拼，跨边界的子串必须被抓（只扫单段会漏这种形态）
  for (const src of [`const a = '甲乙' + '丙丁'`, 'const b = `甲乙${x}丙丁戊`', "const c = ['甲乙','丙丁']"]) {
    assert.ok(scanNames(src, fakeBanned).length >= 1, `[脱敏] 假显示名拆两段也必须判红：${src.replace(/[\u4e00-\u9fff]/g, '◻')}`)
  }
  // 常见内容不许误伤
  const CLEAN = [
    "const qq = '10000000101'",
    'const at = 1795826993359',
    'const u = 00000000-0000-4000-8000-000000000000',
    "const ok = '123' + '456789'",
    '主人',
    '汐',
    '大傻鱼',
    '豆包',
    '千问',
    '通义',
    '样例主号',
    '样例小号',
    '样例人名',
    '看海的事',
    '以后要带去看海的',
    '窗口前一句',
  ]
  for (const src of CLEAN) {
    assert.deepEqual(scanText(src, fakeBanned), [], `[脱敏] 正常内容被误伤：${src}`)
    assert.deepEqual(scanNames(src, fakeBanned), [], `[脱敏] 正常中文被误伤：${src}`)
  }
  for (const h of [...HISTORICAL_SHA256.map(([x]) => x), ...DISPLAY_NAME_SHA256]) {
    assert.match(h, /^[0-9a-f]{64}$/, `[脱敏] 黑名单条目必须是 sha256：${h}`)
  }
  assert.equal(new Set(HISTORICAL_SHA256.map(([h]) => h)).size, HISTORICAL_SHA256.length, '[脱敏] 固定黑名单不许有重复条目')
  assert.equal(new Set(DISPLAY_NAME_SHA256).size, DISPLAY_NAME_SHA256.length, '[脱敏] 显示名黑名单不许有重复条目')
  for (const synth of ['样例主号', '样例小号', '样例人名']) {
    assert.equal(DISPLAY_NAME_BLACKLIST.has(sha(synth)), false, '[脱敏] 合成昵称不得进显示名黑名单（那是反向的）')
  }

  // fail-closed 决定口自检：默认红、只有 env=1 才 skip、'0' 不算放行、无缺失不干预
  const missing = [{ klass: 'profile', from: '/nonexistent/cordis.patch.yml', reason: 'ENOENT' }]
  const def = decideMissingTruth({ missing, allow: false })
  assert.equal(def.mode, 'fail', '[脱敏] 真源不可读默认必须红')
  assert.match(def.message, /ENOENT/, '[脱敏] 报错必须带实际原因')
  assert.match(def.message, /\/nonexistent\/cordis\.patch\.yml/, '[脱敏] 报错必须写清真源路径')
  assert.match(def.message, new RegExp(ALLOW_MISSING_ENV), '[脱敏] 报错必须写清唯一逃生口')
  assert.equal(decideMissingTruth({ missing, allow: true }).mode, 'skip', '[脱敏] 显式放行才 skip')
  assert.equal(decideMissingTruth({ missing: [], allow: false }).mode, 'none', '[脱敏] 无缺失不干预')
  const saved = process.env[ALLOW_MISSING_ENV]
  try {
    delete process.env[ALLOW_MISSING_ENV]
    assert.equal(decideMissingTruth({ missing }).mode, 'fail', '[脱敏] env 未设时默认必须红')
    process.env[ALLOW_MISSING_ENV] = '1'
    assert.equal(decideMissingTruth({ missing }).mode, 'skip', '[脱敏] env=1 才允许 skip')
    process.env[ALLOW_MISSING_ENV] = '0'
    assert.equal(decideMissingTruth({ missing }).mode, 'fail', '[脱敏] env=0 不算显式放行')
  } finally {
    if (saved === undefined) delete process.env[ALLOW_MISSING_ENV]
    else process.env[ALLOW_MISSING_ENV] = saved
  }

  console.log(
    `[e9] memory 装置自检：3 个假真值 + 3 个分片形态判红、3 条假显示名判红、`
      + `${CLEAN.length} 条正常内容零误伤、fail-closed 决定口 6 条断言全过、黑名单 ${HISTORICAL_SHA256.length + DISPLAY_NAME_SHA256.length} 条全 64 位 ✔`,
  )
}

// ── R3 装置自检：白名单放行的是「路径」不是「内容」；路径不存在必须红 ────────────────
{
  // ① 把白名单文件复制到**别的路径**：同样的字节必须判红（否则等于把昵称整体解禁）
  const srcRel = 'lib/store/graph.js'
  const tmp = mkdtempSync(join(tmpdir(), 'dy-desens-allow-'))
  try {
    const copy = join(tmp, 'graph-copy.js')
    const srcText = readFileSync(join(ROOT, srcRel), 'utf8')
    writeFileSync(copy, srcText)
    assert.equal(readFileSync(copy, 'utf8'), srcText, '[脱敏] 白名单自检：复制件必须与原件逐字节相同')
    const atSrc = nameHitsFor(srcRel, srcText)
    const atCopy = nameHitsFor(copy, srcText)
    console.log(
      `[e9] 白名单自检①：原件 ${srcRel} 放行 ${atSrc.allowed.length} 处 / 越界 ${atSrc.red.length} 处；`
        + `同一份字节复制到临时路径后 放行 ${atCopy.allowed.length} 处 / 判红 ${atCopy.red.length} 处`,
    )
    assert.ok(atSrc.allowed.length > 0, `[脱敏] 白名单自检①：${srcRel} 里必须有被放行的昵称命中（否则白名单是装饰）`)
    assert.equal(atSrc.red.length, 0, `[脱敏] 白名单自检①：${srcRel} 里不该有越界命中：\n${atSrc.red.join('\n')}`)
    assert.equal(atCopy.allowed.length, 0, '[脱敏] 白名单自检①：复制到别的路径后不得再放行任何昵称')
    assert.ok(atCopy.red.length >= atSrc.allowed.length, '[脱敏] 白名单自检①：复制到别的路径后必须判红')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }

  // ② 白名单里塞一个**不存在的路径** ⇒ 必须红（否则白名单就是永久后门）
  const present = new Set(files.map(relPath))
  const fakeMap = new Map([...RUNTIME_NICKNAME_ALLOWLIST])
  assert.deepEqual(missingAllowlistEntries(fakeMap, present), [], '[脱敏] 白名单自检②：真实白名单必须全部存在')
  fakeMap.set('lib/ingest/不存在的清单.js', { names: [NICK.owner], why: '装置自检专用（故意的）' })
  const missing2 = missingAllowlistEntries(fakeMap, present)
  console.log(`[e9] 白名单自检②：塞入不存在的路径后 missing=${JSON.stringify(missing2)}`)
  assert.deepEqual(missing2, ['lib/ingest/不存在的清单.js'], '[脱敏] 白名单自检②：不存在的路径必须被判红')
}

/* ── R6（红队 RT-76 的唯一发布前条件）：selfId **前缀形态** ──────────────────────
 * 病灶：真 selfId 形如 `<8位hex>-xxxx-…`。最容易被复制扩散的恰恰是这 8 位前缀，而它可以写成
 *   `self:<8位>-…`（省略号截断）/ `<8位>-0000-4000-8000-000000000000`（前缀 + 合成尾）/ 裸 `<8位>`
 * —— **都不构成 uuid 全形**，于是上面的三类 token（uuid 全形 / 9–12 位数字 / 邮箱）**全看不见它**。
 *   （RT-76 实测：R6.1 之前 `persona/README.md` 就有 2 处这样漏过全部旧判据。）
 * 判据：真前 8 位 hex（小写）的 **sha256** 单独成表（**只存哈希**，明文不落仓库）；
 *   扫描面内所有 8~36 位 hex 片段（`[0-9a-fA-F]{8,}`）逐个算 sha256 比对 —— 全形会被正则天然切成
 *   「首段 8 位」这个片段，所以全形 / `self:` 形 / `…` 截断形 / 「前缀+合成尾」四种一次覆盖。
 * 报错只给 `file:line + 哈希前 12 位`，**不回显前缀明文**（同全仓扫描的纪律）。
 */
const SELF_PREFIX_SHA256 = [
  // 真·selfId 的**前 8 位 hex**（小写；裸形 / `self:` 形 / `…` 截断形 / 「前缀 + 合成尾」共用这一条）
  '58a02d9b2ae03ea895b74a15e4719a0c186b5fb9b4e05bef575117088d41e139',
]
const SELF_PREFIX_BANNED = new Set(SELF_PREFIX_SHA256.map((h) => String(h).toLowerCase()))
const HEX_FRAGMENT_RE = /[0-9a-fA-F]{8,36}/g // 8~36 位 hex 片段（与 RT-76 的口径逐字一致）

/** 纯函数：返回 selfId 前缀命中（行号 + 哈希前 12 位），**不含命中词**。 */
function scanSelfPrefix(text, banned = SELF_PREFIX_BANNED) {
  const s = String(text)
  const hits = []
  const seen = new Set()
  for (const m of s.matchAll(new RegExp(HEX_FRAGMENT_RE.source, 'g'))) {
    const h = sha(m[0])
    if (!banned.has(h)) continue
    const lineNo = s.slice(0, m.index).split('\n').length
    if (seen.has(`${lineNo}:${h}`)) continue
    seen.add(`${lineNo}:${h}`)
    hits.push({ lineNo, hashHead: h.slice(0, 12) })
  }
  return hits.sort((x, y) => x.lineNo - y.lineNo)
}

/** 从 profile 读真 selfId 的前 8 位（只在内存里造探针；不回显、不落盘） */
function realSelfPrefix(path = PROFILE_YML) {
  try {
    const m = readFileSync(path, 'utf8').match(/selfId:\s*"?self:([0-9a-fA-F]{8})-/i)
    return m ? m[1].toLowerCase() : ''
  } catch {
    return ''
  }
}

{
  /** 本仓统一使用的**全合成** uuid：**必须拼出来**（5 段 join），源码里不写 uuid 全形 ——
   * 免得它反过来撞本仓别的 uuid 判据（persona ④ 就正是干这个的）。 */
  const SYNTH_UUID = ['11111111', '2222', '4333', '8444', '555555555555'].join('-')

  // ① 全仓 0 命中
  assert.ok(SELF_PREFIX_SHA256.length >= 1, '[脱敏] selfId 前缀黑名单不许为空（空表 = 闸门变装饰）')
  for (const h of SELF_PREFIX_SHA256) assert.match(h, /^[0-9a-f]{64}$/, `[脱敏] 前缀黑名单必须是 sha256：${h}`)
  const prefixHits = []
  for (const f of files) {
    for (const h of scanSelfPrefix(readFileSync(f, 'utf8'))) prefixHits.push(`${relPath(f)}:${h.lineNo}  sha256=${h.hashHead}…`)
  }
  assert.deepEqual(
    prefixHits,
    [],
    '[脱敏] 出现 selfId 前 8 位 hex 的片段（全形 / `self:` 形 / `…` 截断形 / 「前缀+合成尾」都算；'
      + `只给 file:line + 哈希前 12 位，明文不回显）。全合成 uuid 用 ${SYNTH_UUID}：\n`
      + prefixHits.join('\n'),
  )

  // ② 装置自检：匹配器（不依赖 profile）—— 合成前缀的每种写法都必须判红
  const SYNTH_PREFIX = 'f'.repeat(8)
  const fakePrefixBanned = new Set([sha(SYNTH_PREFIX)])
  for (const src of [
    `${SYNTH_PREFIX}-0000-4000-8000-000000000000`,
    `self:${SYNTH_PREFIX}-…`,
    `"self:${SYNTH_PREFIX}-…"`,
    SYNTH_PREFIX,
  ]) {
    assert.equal(scanSelfPrefix(src, fakePrefixBanned).length, 1, `[脱敏] 前缀写法必须判红：${src.replace(/[0-9a-f]/gi, '#')}`)
  }

  // ③ 装置自检：**真前缀 + 合成尾**（RT-76 的那个病灶形态）—— 探针只在内存里拼，不落盘、不打印
  const REAL_PREFIX = realSelfPrefix()
  if (!REAL_PREFIX) {
    const why = `[脱敏] 读不到 ${PROFILE_YML} 里的 selfId 前 8 位 ⇒ 「表里的哈希就是真值」没法自证（默认必须红）；`
      + `确实要跑请显式设 ${ALLOW_MISSING_ENV}=1（会先打印这段再跳过这条断言）`
    if (allowMissingTruth()) console.warn(why)
    else assert.fail(why)
  } else {
    assert.equal(
      sha(REAL_PREFIX),
      SELF_PREFIX_SHA256[0],
      '[脱敏] 前缀黑名单里的哈希必须就是 profile 真 selfId 的前 8 位（否则这是一条编的哈希）',
    )
    for (const src of [
      `${REAL_PREFIX}-0000-4000-8000-000000000000`,
      `self:${REAL_PREFIX}-…`,
      `"self:${REAL_PREFIX}-…"`,
      `${REAL_PREFIX}-xxxx-xxxx-xxxx-xxxxxxxxxxxx`,
      REAL_PREFIX,
    ]) {
      assert.equal(scanSelfPrefix(src).length, 1, `[脱敏] 真前缀写法必须判红（探针只在内存）：${src.replace(/[0-9a-f]/gi, '#')}`)
    }
  }

  // ④ 零误伤：全合成 uuid / `self:` 形 / 普通 sha256 常量 / 本表自己的哈希
  for (const src of [SYNTH_UUID, `self:${SYNTH_UUID}`, sha(SYNTH_UUID), 'a'.repeat(64), ...SELF_PREFIX_SHA256]) {
    assert.deepEqual(scanSelfPrefix(src), [], `[脱敏] 正常 hex 被误伤：${src.replace(/[0-9a-f]/gi, '#')}`)
  }

  console.log(
    `[e9] memory selfId 前缀闸门：扫描 ${files.length} 个文件，黑名单 ${SELF_PREFIX_SHA256.length} 条（sha256），命中 0；`
      + '装置自检 = 合成前缀 4 种写法 + 真前缀 5 种写法（含「真前缀+合成尾」）全判红、全合成 uuid 与 sha256 常量零误伤 ✔',
  )
}
// ── resolveOwner ────────────────────────────────────────────────
const { resolveOwner, DEFAULTS } = await import('../lib/config.js')
const a = resolveOwner({ chatlogDir: DEFAULTS.chatlogDir, ownerPrivateDir: '/root/qq-agent/QQ会话/私聊_1000000001' })
assert.equal(a.ok, true)
assert.equal(a.ownerQQ, '1000000001', '应从私聊目录解析出 QQ')
assert.equal(a.ownerPrivateDir, '/root/qq-agent/QQ会话/私聊_1000000001')

const b = resolveOwner({ chatlogDir: DEFAULTS.chatlogDir, ownerQQ: '1000000001' })
assert.equal(b.ok, true)
assert.equal(b.ownerPrivateDir, '/root/qq-agent/QQ会话/私聊_1000000001', '应由 QQ 拼出私聊目录')

const c = resolveOwner({ chatlogDir: DEFAULTS.chatlogDir })
assert.equal(c.ok, false, '两者都没有时应 ok:false')

// ownerPrivateDir 优先于 ownerQQ
const d = resolveOwner({ chatlogDir: DEFAULTS.chatlogDir, ownerQQ: '1999999999', ownerPrivateDir: '/root/qq-agent/QQ会话/私聊_1000000001' })
assert.equal(d.ownerQQ, '1000000001', '目录优先：目录里的号覆盖 ownerQQ')

// ── 缺配置时插件不崩、不注入、不写 ──────────────────────────────
const handlers = {}
const registered = {}
const ctx = {
  get(n) {
    if (n === 'tools') return { register: (def) => { registered[def.name] = def } }
    if (n === 'systemPrompt') return { context: () => () => {} }
    if (n === 'agents') return { list: () => [] }
    return undefined
  },
  provide() { return () => {} },
  on(evt, fn) { handlers[evt] = fn },
  logger: { info() {}, warn() {} },
}

const mod = await import('../lib/index.js')
mod.apply(ctx, {}) // 故意不配 owner

const fakeOwnerDir = '/root/qq-agent/QQ会话/私聊_1000000001'
assert.ok(registered.dy_memory_add, '工具仍应注册，插件不能因缺配置挂掉')

const exec = { agent: { session: { header: { cwd: fakeOwnerDir, id: 's1' } } } }
const addRes = await registered.dy_memory_add.execute({ text: '缺配置时不该写' }, exec)
assert.equal(JSON.parse(addRes.detail).ok, false, '缺配置时写记忆必须拒绝')

// 即使 cwd 看起来像主人私聊，也不能注入（OWNER_DIR 为空）
const agent = { session: { header: { cwd: fakeOwnerDir, id: 's1' } } }
const messages = [{ source: { kind: 'user' }, content: [{ type: 'text', text: '我喜欢看海' }] }]
const decision = await handlers['agent/pre-step']({ agent, messages, step: 1, turn: 1 }, async () => ({ kind: 'enter', messages }))
assert.equal(decision.messages.length, 1, '缺配置时不得注入任何块')

console.log(JSON.stringify({
  ok: true,
  test: 'desensitize',
  scanned: files.length,
  ownerParsedFromDir: a.ownerQQ,
  ownerMissing: c.ok,
  wrote: JSON.parse(addRes.detail).ok,
  injected: decision.messages.length - 1,
}))
process.exit(0)
