/**
 * memories.source_session_id 的写入轻校验（单点）
 *
 * 为什么有这一层：这一列的值来自宿主会话 header 的 `id`，插件拿到的只是「会话自己声称的
 * 身份」——宿主没有给插件任何可验签/可信的会话 API，所以调用方把什么字符串塞进来都可能
 * 原样入库。2026-11-28 之前这里只做 `trim() || null`：`../../etc/passwd`、200 字符的垃圾、
 * `self:spoofed` 这种冒充主人的串都能落库（红队实测）。这一列的任何读者只要把它当
 * 「授权依据」，就会被一条可构造的字符串骗过去（跨会话披露）。口径已定：**只溯源、永不授权**，
 * 见 docs/process/contracts/events.md；本文件只做「写入侧轻校验」。
 *
 * 轻校验能做什么、不能做什么（必须写清，避免读者误信）：
 *   - 能做：拦住手滑与明显的垃圾值（路径片段、超长串、控制字符、未知前缀冒充），
 *     让列里的值至少落在「已知形态」里，读者的调试与统计不会被垃圾值污染。
 *   - 不能做：**不能防伪造**。合法形态（uuid）同样是可构造的；轻校验只缩小噪音面，
 *     不构成任何身份担保、不构成授权。任何鉴权判断都不许读这一列。
 *
 * 处理口径（不阻断整条记忆写入）：非法值**丢弃、写 NULL**，并记一条 warn 留下痕迹；
 * 记忆正文本身有价值，不因为来源 id 难看就不要这条记忆。空/纯空白视为「拿不到会话 id」，
 * 静默写 NULL（既有语义，不刷告警）。
 */

/**
 * 长度上限：128。
 *
 * 依据（仓库里实际出现过的形态，见 docs/process/contracts/events.md 与 tests/）：
 *   - 宿主会话 id 是 uuid v4：36 字符（最长的已知真实形态）；
 *   - 旧档案目录形态 `session-<uuid>`：44 字符；
 *   - 通道形态 `bridge:private:<QQ号>`：最长约 26 字符（15 + 10 位号 + 余量）；
 *   - 群形态 `bridge:group:<群号>`、`qq:<群号>`：更短。
 * 真实最长 44 vs 上限 128 ≈ 3 倍余量，既不会误杀现有形态，也能挡住「200 字符垃圾」
 * 这类灌入（列宽不再被无用串撑大，日志/档案文件名 `s-<前8位>.md` 也不会被拉长）。
 */
export const SOURCE_SESSION_ID_MAX = 128

/** uuid v4（宿主原样给的会话 id） */
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/
/** 旧档案目录形态：磁盘上真实存在 `session-<uuid>` 一类目录名 */
const SESSION_UUID_RE = /^session-[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/
/** 通道桥的会话标签：`bridge:group:<群号>` / `bridge:private:<QQ号>`（号是纯数字） */
const BRIDGE_RE = /^bridge:(?:group|private):\d{1,20}$/
/** 群房的 groupId 形态：`qq:<群号或 qq-群>`（只收 ASCII 片段，非 ASCII 一律拒） */
const QQ_RE = /^qq:[A-Za-z0-9_-]{1,64}$/
/**
 * 通用不透明 token：字母数字开头，其后只允许 `[A-Za-z0-9._-]`。
 *
 * 为什么要收这一档：插件生态里已经有调用方/夹具用短 token 当会话 id（`s-insert-1` 一类），
 * 真实形态未来也可能变成「不带冒号的短标识」；只认 uuid 会大面积误杀。
 * 为什么这一档安全：字符集里**没有** `/`、`\`、`:`、空格、引号与任何控制字符，
 * 所以路径片段（`../../etc/passwd`）与「未知前缀冒充」（`self:spoofed`）都被挡在门外；
 * 冒号只允许出现在上面三条**具名前缀**里——前缀必须精确命中，不能自己发明。
 */
const TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
/** C0/C1 控制字符（含 \n \r \t 与 DEL） */
const CTRL_RE = /[\u0000-\u001f\u007f-\u009f]/
/** 任意空白（trim 之后还剩下的只能是内部空白，会话 id 不该有） */
const SPACE_RE = /\s/

const SHAPES = [
  [UUID_RE, 'uuid'],
  [SESSION_UUID_RE, 'session-uuid'],
  [BRIDGE_RE, 'bridge'],
  [QQ_RE, 'qq'],
  [TOKEN_RE, 'token'],
]

/** 拒绝原因 → 人话（写进 warn，供人排查「为什么这条记忆没有来源会话」） */
const REASON_TEXT = {
  'not-string': '不是字符串',
  'too-long': `超过 ${SOURCE_SESSION_ID_MAX} 字符上限`,
  'control-char': '含控制字符',
  'inner-space': '含空白',
  'dotdot': '含 .. 片段（路径片段）',
  'unknown-shape': '不在已知形态白名单内（uuid / session-uuid / bridge:* / qq:* / 短 token）',
}

const preview = (s) => JSON.stringify(String(s).slice(0, 64))

/**
 * 校验并归一一个来源会话 id。**纯函数**：不写库、不打日志。
 *
 * @param {unknown} raw 调用方声称的会话 id
 * @returns {{value: string|null, rejected: string, reason: string, length: number, preview: string}}
 *   `value` = 可落库的值（NULL 时是 null）；`rejected` = 空串表示没被拒（含「本来就没给」）
 */
export function normalizeSourceSessionId(raw) {
  const empty = { value: null, rejected: '', reason: '', length: 0, preview: '' }
  if (raw === null || raw === undefined) return empty
  if (typeof raw !== 'string') return { value: null, rejected: 'not-string', reason: REASON_TEXT['not-string'], length: 0, preview: preview(raw) }
  const s = raw.trim()
  // 空串 / 纯空白 = 拿不到会话 id（既有语义：归一成 NULL，不刷告警）
  if (s === '') return empty
  const base = { value: null, length: s.length, preview: preview(s) }
  const reject = (code) => ({ ...base, rejected: code, reason: REASON_TEXT[code] ?? code })
  if (s.length > SOURCE_SESSION_ID_MAX) return reject('too-long')
  if (CTRL_RE.test(s)) return reject('control-char')
  if (SPACE_RE.test(s)) return reject('inner-space')
  // `..` 在 token 档里字符合法但语义可疑（档案文件名就是 `s-<id前8位>.md`，不留路径片段）
  if (s.includes('..')) return reject('dotdot')
  if (!SHAPES.some(([re]) => re.test(s))) return reject('unknown-shape')
  return { value: s, rejected: '', reason: '', length: s.length, preview: preview(s) }
}

/**
 * 告警出口：store 层不带 logger（历史上由 index.js 的 makeLog 统一写盘），
 * 这里留一个可注入的 sink，由挂在 ctx 上的插件入口注入一次；默认空实现。
 * 测试可以设置自己的 sink 来抓「有没有记 warn」。
 */
let warnSink = () => {}

export function setSourceSessionIdWarnSink(fn) {
  warnSink = typeof fn === 'function' ? fn : () => {}
}

/** 记一条 warn（**吞掉 sink 自己的异常**：告警失败不能反过来阻断记忆写入） */
export function warnSourceSessionIdRejected(result) {
  try {
    // 形如：source_session_id 丢弃写 NULL：[unknown-shape] 不在已知形态白名单内（值 "self:spoofed"，长度 12）
    // 带机器可 grep 的原因码，便于运维按原因统计「谁在灌垃圾」
    warnSink(`source_session_id 丢弃写 NULL：[${result.rejected}] ${result.reason}（值 ${result.preview}，长度 ${result.length}）`)
  } catch {
    /* 告警通道坏了也不能影响入库 */
  }
}
