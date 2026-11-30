/**
 * 工具入参校验单点
 *
 * 为什么要有这一层：宿主把模型给的参数原样交给工具的 execute，各工具体内
 * 自己拼的判空 / 类型判断既重复又容易漏；漏掉一处，异常就会冒到宿主，
 * 让整轮对话失败，或者带着半截参数进到写库逻辑里。
 *
 * 这里只放「与具体工具语义无关」的通用判定：
 *   1) 参数对象本身必须存在且是对象（不是 null / 数组 / 字符串）
 *   2) parameters.required 声明的键必须给值
 *   3) parameters.properties 声明过的键，类型要对得上
 *   4) 声明了 enum 的键，取值必须在枚举内
 *   5) 必填字符串去掉空白后不能为空（空白入参等于没给）
 *
 * 刻意不在这里做的事：
 *   - 不校验未声明的键：有几个工具在读宿主会传、但 schema 未声明可选的键
 *     （检索的 channel / contactId 等），在这里统一拒绝会打断它们。
 *   - 不做业务语义校验：日期能不能解析、「至少要给一个」这类判断留在工具体内，
 *     顺序是先用本层拒绝，再进工具体。
 *
 * 约定：通过返回 null；不通过返回 { ok:false, code:'BAD_ARG', message }。
 */

/** 语义上是「第几条 / 最多几条」的数值入参：必须是正整数（1 起算） */
const POSITIVE_INT_KEYS = new Set(['id', 'limit'])
/** supersedes_id 的 0 表示「不替代任何一条」，所以只要求非负整数 */
const NON_NEGATIVE_INT_KEYS = new Set(['supersedes_id'])
/**
 * 允许为空白的选填字符串：这些键的「空值」是工具已经实现的语义
 * （project 空=按当前 cwd 推、groupId/personId 空=不过滤、status/query 空=不过滤…），
 * 一律拒绝会改坏合法调用；其余选填字符串给空白仍然按「等于没给」拒绝。
 */
const BLANK_ALLOWED = new Set([
  'project', 'status', 'query', 'context', 'source', 'source_quote', 'speaker', 'reason',
  'groupId', 'personId', 'channel', 'contactId',
])
/** 声明为 string、但实现里明确支持数字（epoch ms）的键 */
const TYPE_ALSO = { date: 'number' }

const bad = (message) => ({ ok: false, code: 'BAD_ARG', message })

function describe(v) {
  if (v === null) return 'null'
  if (Array.isArray(v)) return 'array'
  const t = typeof v
  if (t === 'string') return `string(${JSON.stringify(v.slice(0, 24))})`
  if (t === 'number' || t === 'boolean' || t === 'bigint') return `${t}(${String(v)})`
  if (t === 'object') return 'object'
  return t
}

function typeMatches(v, types) {
  return types.some((t) => {
    if (t === 'array') return Array.isArray(v)
    if (t === 'object') return v !== null && typeof v === 'object' && !Array.isArray(v)
    if (t === 'number') return typeof v === 'number' && Number.isFinite(v)
    if (t === 'integer') return Number.isInteger(v)
    return typeof v === t
  })
}

/**
 * @param {object} parameters 工具注册时声明的 parameters（JSON Schema 子集）
 * @param {unknown} args 宿主交给 execute 的原始入参
 * @returns {null | {ok:false, code:'BAD_ARG', message:string}}
 */
export function validateArgs(parameters, args) {
  const props = (parameters && typeof parameters === 'object' && parameters.properties && typeof parameters.properties === 'object')
    ? parameters.properties : {}
  const required = Array.isArray(parameters?.required) ? parameters.required : []

  if (args === undefined || args === null) return bad('参数对象缺失：即使没有参数也要传一个对象 {}')
  if (typeof args !== 'object' || Array.isArray(args)) return bad(`参数必须是对象，收到 ${describe(args)}`)

  for (const key of required) {
    const v = args[key]
    if (v === undefined || v === null) return bad(`缺少必填参数 ${key}`)
  }

  for (const [key, spec] of Object.entries(props)) {
    if (!(key in args)) continue
    const v = args[key]
    if (v === undefined || v === null) continue // 选填键给 null 视为未提供，由工具体自己的默认值兜底
    const declared = spec?.type
    if (declared) {
      const types = [declared, ...(TYPE_ALSO[key] ? [TYPE_ALSO[key]] : [])]
      if (!typeMatches(v, types)) return bad(`参数 ${key} 类型应为 ${types.join(' 或 ')}，收到 ${describe(v)}`)
    }
    if (typeof v === 'string') {
      if (!v.trim()) {
        if (!required.includes(key) && BLANK_ALLOWED.has(key)) continue
        return bad(`参数 ${key} 不能为空或全空白`)
      }
    }
    if (declared === 'number') {
      if (POSITIVE_INT_KEYS.has(key) && !(Number.isInteger(v) && v > 0)) return bad(`参数 ${key} 必须是正整数，收到 ${describe(v)}`)
      if (NON_NEGATIVE_INT_KEYS.has(key) && !(Number.isInteger(v) && v >= 0)) return bad(`参数 ${key} 必须是非负整数，收到 ${describe(v)}`)
    }
    if (declared === 'array' && spec?.items?.type === 'number') {
      for (let i = 0; i < v.length; i += 1) {
        if (!typeMatches(v[i], ['number'])) return bad(`参数 ${key}[${i}] 类型应为 number，收到 ${describe(v[i])}`)
      }
    }
    if (Array.isArray(spec?.enum) && spec.enum.length && !spec.enum.includes(v)) {
      return bad(`参数 ${key} 只能是 ${spec.enum.join(' / ')}，收到 ${describe(v)}`)
    }
  }
  return null
}

/**
 * 把任意抛出物收敛成一行可读文本：异常兜底要把「发生了什么」告诉调用方，
 * 但堆栈属于内部实现细节，不能出现在工具返回的 detail 里。
 */
export function internalMessage(e) {
  let raw = ''
  if (e instanceof Error) raw = String(e.message || e.name || 'Error')
  else if (e === undefined || e === null) raw = '未知错误'
  else raw = String(e)
  raw = raw.replace(/(\r?\n)+\s*at\s[^\n]*/g, ' ').replace(/\s+/g, ' ').trim()
  if (!raw) raw = '未知错误'
  return raw.slice(0, 500)
}
