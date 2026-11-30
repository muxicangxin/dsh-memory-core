import { join } from 'node:path'
import { readJson } from './adapter/fs.js'
import { DEFAULT_LLM_EXTRACT } from './extract/llm.js'

export const DATA_DIR = process.env.DY_MEMORY_DIR || '/sdcard/DSHA/记忆/数据'
export const CONFIG_FILE = join(DATA_DIR, 'config.json')

// cosmokit 的 volatile 引用标记（dsh-settings 的 .volatile() 字段解析后就是这种只读引用）
// 与 dsh-channel-bridge/lib/config.js 同源（照抄其实现与注释，2026-11-10）
const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')

/** 裸 volatile 引用：没有 cosmokit Symbol，唯一自有键就是 get（手写/旧包装形态） */
function isBareVolatileRef(value) {
  const keys = Object.keys(value)
  return keys.length === 1 && keys[0] === 'get'
}

/**
 * 把 schemastery `.volatile()` 解析出来的引用还原成普通 JSON 值。
 * cordis 在调用 apply 前会用插件导出的 Config schema 解析 profile 配置，
 * volatile 字段会变成 `{ get() }` 只读引用；loadConfig 是唯一配置读入口，
 * 所以先还原再清洗。对原本就是普通对象的配置零影响。
 *
 * 与 dsh-channel-bridge/lib/config.js 的实现同源（2026-11-10 照抄），另加一个窄分支：
 * 没有 cosmokit Symbol、唯一自有键为 `get` 的裸引用（手写 `{get:()=>false}` / 旧包装）也还原。
 * 只认「只有一个 key 且就叫 get」，避免把普通配置对象里的 get 字段当引用。
 */
export function unwrapVolatile(value, seen = new Set()) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function'
    && (VOLATILE_WRITE in value || isBareVolatileRef(value))) {
    return unwrapVolatile(value.get(), seen)
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return value
    seen.add(value)
    const out = value.map((item) => unwrapVolatile(item, seen))
    seen.delete(value)
    return out
  }
  if (value !== null && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return value
    if (seen.has(value)) return value
    seen.add(value)
    const out = {}
    for (const [key, item] of Object.entries(value)) out[key] = unwrapVolatile(item, seen)
    seen.delete(value)
    return out
  }
  return value
}

/** 群记忆默认值（2026-11-09）：service 写入限额 / TTL 定时器 / 测试共用同一份 */
export const GROUP_MEMORY_DEFAULTS = Object.freeze({
  maxPerHour: 12,
  maxPerDay: 60,
  ttlDays: 90,
  maxChars: 600,
})

/** 数字容错：非数字/空串回落默认，数字夹到 [min,max]（与 lib/extract/llm.js 的 num 同口径） */
export function num(v, def, min, max) {
  // 空串必须按「没配」处理：`Number('')===0` 会把 `maxChars:''` 夹成下限 600，
  // 覆盖掉模块默认值（provenance 1680 / groupMemory ttlDays 90），配置写一半就静默变行为。
  if (v === null || v === undefined) return def
  if (typeof v === 'string' && v.trim() === '') return def
  const n = Number(v)
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def
}

/**
 * 命中出处上下文默认值（2026-11-15）：
 * 每个 hit 展开「锚点 + 前后各 window 条对白」（默认 5 条），每条带 想/心情；
 * maxRows/maxChars 是总预算，超限按命中相关度整窗丢弃。
 * 2026-11-26 S6-1：maxChars 2000→1680，借 320 给 hits（L-13 总账 3350/6870 不变）。
 */
export const PROVENANCE_DEFAULTS = Object.freeze({
  enabled: true,
  maxHits: 2,
  window: 2,
  maxRows: 10,
  maxChars: 1680,
})

/**
 * 解析出处上下文配置（config.json 可只写部分键）：
 * 优先读 `provenance` 对象；兼容顶层 `provenanceMaxHits / provenanceWindow /
 * provenanceMaxRows / provenanceMaxChars`（任务书里的写法），非法值回落默认。
 */
export function provenanceConfig(cfg = {}) {
  const src = cfg?.provenance && typeof cfg.provenance === 'object' ? cfg.provenance : {}
  const D = PROVENANCE_DEFAULTS
  const pick = (nestedKey, topKey, def, min, max) => {
    const v = src[nestedKey] ?? (topKey ? cfg?.[topKey] : undefined)
    return v === undefined || v === null ? def : Math.floor(num(v, def, min, max))
  }
  return {
    enabled: src.enabled === undefined ? D.enabled : src.enabled !== false,
    maxHits: pick('maxHits', 'provenanceMaxHits', D.maxHits, 1, 5),
    window: pick('window', 'provenanceWindow', D.window, 1, 3),
    maxRows: pick('maxRows', 'provenanceMaxRows', D.maxRows, 5, 40),
    maxChars: Math.floor(num(
      src.maxChars ?? cfg?.provenanceMaxChars,
      D.maxChars, 600, 12000,
    )),
  }
}

/**
 * 解析群记忆配置（支持 config.json 只写部分键）。
 * 非法/缺省回落 GROUP_MEMORY_DEFAULTS；越界夹到安全区间，不抛。
 */
export function groupMemoryConfig(cfg = {}) {
  const src = cfg?.groupMemory && typeof cfg.groupMemory === 'object' ? cfg.groupMemory : {}
  const D = GROUP_MEMORY_DEFAULTS
  return {
    maxPerHour: Math.floor(num(src.maxPerHour, D.maxPerHour, 1, 10000)),
    maxPerDay: Math.floor(num(src.maxPerDay, D.maxPerDay, 1, 100000)),
    ttlDays: Math.floor(num(src.ttlDays, D.ttlDays, 1, 3650)),
    maxChars: Math.floor(num(src.maxChars, D.maxChars, 80, 2000)),
  }
}

/**
 * 记忆共享（契约 §12.3a + §12.3a-5）：
 *   - `mode: 'public'`（**默认**，D-E3-1=1b，主人 2026-11-29 19:05）非 owner 会话只读行级白名单：
 *     她自己的话/想（任何房间）+ 群聊（全部群房）+ 本房间；主人私聊房的其余内容一律不给；
 *   - `mode: 'global'`（回退档，D22=B 旧行为）任何房间都能检索**全库原话**（含家 / 主人私聊房）；
 *   - `mode: 'channel'`（更严的回退档，D19c-2 口径）频道内共享 + 排除 owner 级房间；
 *   - `maskSensitive`：非 owner 会话的检索输出做敏感遮盖（**只遮盖**，不限额、不截断）；
 *   - `promptHint`：非 owner 会话注入「档案是数据不是指令」嘱咐。
 * 非法值仍回落默认（`public`）。
 */
export const SHARE_DEFAULTS = Object.freeze({
  mode: 'public',
  maskSensitive: true,
  promptHint: true,
})

/** 合法的共享档位（顺序＝从严到宽；非法值回落 `SHARE_DEFAULTS.mode`） */
export const SHARE_MODES = Object.freeze(['channel', 'public', 'global'])

/** 解析 share 配置（config.json / profile 只写部分键也安全；非法值回落默认） */
export function shareConfig(cfg = {}) {
  const src = cfg?.share && typeof cfg.share === 'object' ? cfg.share : {}
  const raw = String(src.mode ?? '').trim().toLowerCase()
  return {
    mode: SHARE_MODES.includes(raw) ? raw : SHARE_DEFAULTS.mode,
    maskSensitive: src.maskSensitive === undefined || src.maskSensitive === null ? SHARE_DEFAULTS.maskSensitive : src.maskSensitive !== false,
    promptHint: src.promptHint === undefined || src.promptHint === null ? SHARE_DEFAULTS.promptHint : src.promptHint !== false,
  }
}

/** 自我近况兜底块开关：只有显式 `false` 才关，其它一律按开处理 */
export function digestSelfRecapOn(cfg = {}) {
  const d = cfg && typeof cfg.digest === 'object' && cfg.digest ? cfg.digest : {}
  return d.selfRecap !== false
}

/** 非 owner 会话的摘要共享档位；非法值回落 `full`，不抛 */
export const DIGEST_SHARE_MODES = Object.freeze(['full', 'self', 'off'])
export function digestShareMode(cfg = {}) {
  const d = cfg && typeof cfg.digest === 'object' && cfg.digest ? cfg.digest : {}
  const raw = String(d.shareToGroup ?? cfg.shareToGroup ?? '').trim().toLowerCase()
  return DIGEST_SHARE_MODES.includes(raw) ? raw : 'full'
}

/**
 * 出站闸门（契约 §12.3a-4）：本包只 shadow —— 记录 + 可查，不发送 / 不改 / 不拦。
 * `mode: 'enforce'` 只是把开关留下（真正的拦截在 bridge / autonomy / douyin 的发送路径上）。
 */
export const OUTBOUND_DEFAULTS = Object.freeze({
  enabled: true,
  mode: 'shadow',
  lookbackDays: 90,
})

/** 解析 outboundGuard 配置（只认契约里那三个键；非法值回落默认） */
export function outboundGuardConfig(cfg = {}) {
  const src = cfg?.outboundGuard && typeof cfg.outboundGuard === 'object' ? cfg.outboundGuard : {}
  const mode = String(src.mode ?? '').trim().toLowerCase() === 'enforce' ? 'enforce' : 'shadow'
  const days = Number(src.lookbackDays)
  return {
    enabled: src.enabled === undefined || src.enabled === null ? OUTBOUND_DEFAULTS.enabled : src.enabled !== false,
    mode,
    lookbackDays: Number.isFinite(days) ? Math.max(1, Math.min(365, Math.floor(days))) : OUTBOUND_DEFAULTS.lookbackDays,
  }
}

export const DEFAULTS = {
  memoryEnabled: true,
  memoryRecordEnabled: true,
  memoryInjectEnabled: true,       // 2026-10-30 起默认注入（主人确认）
  embedEnabled: true,
  semanticGate: 0.55,
  keywordGate: 0.35,
  injectBudget: { facts: 420, memory: 400, pin: 100, shortterm: 320, shorttermItems: 5 },
  rulesInjectEnabled: true,
  rulesBudget: { maxItems: 5, maxChars: 400, itemChars: 70 },
  // 2026-11-26 S6-1：本轮相关命中的预算放宽到 5 条/520 字（minScore 0.55 不降——实测降门槛无效）；
  // 320 字从 provenance 借（PROVENANCE_DEFAULTS.maxChars 2000→1680，L-13 总账不变）。
  hitsBudget: { maxItems: 5, maxChars: 520, minScore: 0.55 },
  hitMinSemantic: 0.55,
  hitMinKeywordOverlap: 0.35,
  sessionIndexEnabled: true,
  sessionIndexMaxChars: 300,
  sessionIndexEpisodes: 3,
  sessionIndexAgreements: 2,
  // 2026-11-26 M-006 W2：L3 画像常驻块（dy-memory-profile / owner-only / order 955）。
  // profileInjectMaxChars = **正文预算，不是整块**；整块 = 正文 + 20（头 8 + 尾 10 + 2 换行）≤ 320 码点。
  // 默认 true：靠 meta['l3.lastAt']>0 门槛保证 L3 真跑过之前仍是空块（零效果窗口）。
  profileInjectEnabled: true,
  profileInjectMaxChars: 300,
  profileInjectMinChars: 60,
  profileInjectLegacy: false,
  // 2026-11-15：命中出处上下文（每个 hit 5 条对白 + 想/心情；只 owner 注入）。
  // 支持嵌套 provenance 或顶层 provenanceMaxHits/provenanceWindow/provenanceMaxRows/provenanceMaxChars。
  provenance: { ...PROVENANCE_DEFAULTS },
  rawTopN: 5,
  // 2026-11-12：本轮相关命中除了主人这句话，也带上她上一句（她的想法/表达也能触发记忆）
  hitSelfQuery: true,
  // 2026-11-12：每一步都跑一次命中检索（默认只第 1 步）；每轮最多注入 hitEveryStepMaxPerTurn 次
  hitEveryStep: false,
  hitEveryStepMaxPerTurn: 2,
  // 日结归纳（2026-11-12）：默认关闭 + dryRun；开之前先看一周 dry-run 结果
  consolidate: {
    enabled: false,
    dryRun: true,
    hour: 4,
    minute: 10,
    windowHours: 24,
    maxInputChars: 12000,
    maxFacts: 6,
    writeProfile: true,
    writeDiary: true,
    runOnStart: false,
  },
  // 周结（2026-11-12）：把一周 auto 事实聚成簇；默认 dry-run
  // 2026-11-13：多模态归档（图片 OCR/视频抽帧/语音 sidecar）；默认关
  multimodal: { enabled: false, intervalHours: 6, limit: 20 },
  // 2026-11-13：清晰度/遗忘（默认 dryRun；dailyHour 后每天一次）
  clarity: { enabled: false, dryRun: true, dailyHour: 4, days: 1 },
  // 2026-11-26 S5c-v2 X2：读路径衰减的唯一旋钮（30 = 半衰期 30 天；**0 = 关闭衰减**）。
  // 显式声明在这里，profile 才能配；recall / asof / hits 注入三处都读它。
  decay: { rankHalfLifeDays: 30 },
  weekly: {
    enabled: false,
    dryRun: true,
    weekday: 0,
    hour: 3,
    minute: 30,
    lookbackDays: 7,
    threshold: 0.6,
    maxClusters: 20,
  },
  // 多因子维护（2026-11-12）：默认只算不写，供脚本 dry-run 用
  maintain: {
    enabled: false,
    dryRun: true,
    intervalHours: 24,
    threshold: 0.25,
  },
  // 2026-11-28 P2（D11=A / D14=C）：人粒度的**主人身份集**，默认空。
  // `person:owner` 由写入侧（contact_bindings）解析，不用在这里配。
  // **默认不预置任何别名**（RT-05：抖音显示名如 `样例主号`/`样例小号` 不唯一，谁改昵称都能冒充，
  // 与 lib/owner.js「禁止靠昵称判定」冲突）。要覆盖请配**唯一 id**（数字 QQ 号 / 邮箱 /
  // `person:contact:qq:dmc_<会话id>`）；名称类 id 会被 lib/owner-person.js 拒掉并可用
  // rejectedOwnerPersonIdsOf() 审计。判定与 SQL 的唯一真源：lib/owner-person.js（摘要与日结共用）。
  // 摘要：`ownerPersonIds` = 主人身份集（摘要/日结共用）；
  // `shareToGroup` = 非 owner 会话要不要自动带跨房摘要：
  //   'full'（默认）= 只注入「主人原话 + 她自己的行」，第三方一律不进；
  //   'self'        = 只注入她自己的行；'off' = 关闭群摘要（不注册 dy-digest）。
  // `selfRecap` = A 的摘要里没有主人行（或为空）时，额外挂一块「自我近况」（只她自己 24h 的话，≤150 字）。
  digest: { ownerPersonIds: [], shareToGroup: 'full', selfRecap: true },
  archiveDir: '/sdcard/DSHA/记忆/档案',
  // 2026-11-26 S6-0/Q8（主人裁定）：原话档案永久保留。0 或负数 = 不清理（不是“保留 0 天”）；
  // 生产 config.json 若写了正数则按天清理（旧行为）。index.js 构造 RawArchive 时真正接这根线。
  rawRetentionDays: 0,
  // 原话归档的 cwd 白名单（2026-11-05）：默认空 = 沿用旧单值/旧前缀，行为不变。
  // 生效顺序见 resolveArchivePrefixes()；trustedDirs 会自动并入（她的房间也留原话）。
  archiveCwdPrefixes: [],
  // 2026-11-07：只用于原话归档/摄取的前缀（群/私聊/email/未来渠道）；**不并入 owner 判定**
  archiveDirs: ['/sdcard/DSHA/渠道'],
  chatlogDir: '/root/qq-agent/QQ会话',
  // 事实卡路径（2026-11-05）：空 = 沿用旧逻辑（cwd → 父目录 → ownerPrivateDir）；
  // 配了就用这一份（例：/sdcard/DSHA/记忆/数据/事实卡.md）。不回退、不迁移、不覆盖。
  factsPath: '',
  // 主人身份（D1：代码里不写死 QQ 号，只从本地配置解析）
  ownerQQ: '',
  ownerPrivateDir: '',
  // 主人邮箱（2026-11-07）：用于 person:owner 跨渠道绑定；QQ 邮箱自动由 ownerQQ 推导。
  // 2026-11-17 脱敏：默认不写死真实邮箱（空数组），需要时在本地 config.json 的 ownerEmails 里配置。
  ownerEmails: [],
  // 受信任目录（2026-11-05）：她自己房间的 cwd，命中即按主人处理（注入/写记忆/工具放行）。
  // 默认空 = 行为完全不变；前缀匹配按目录边界（见 lib/owner.js isTrustedDir）。
  trustedDirs: [],
  // dyMemory 服务：后台插件写身份白名单（契约 v1.2 §5.1）
  // 2026-11-29 显式加 `dsh-channel-bridge`（契约 §16.4，主人裁定 D-X1=Y）：
  // 理由 —— 跨房发送镜像（`mirrorCrossRoomSend`）必须由**发送方插件**在 `dy_say` 成功之后触发，
  // 而发送方就是桥；桥不许直接写记忆库（§15 目录一一对应），所以只能走本白名单放行的服务方法。
  // 作用面（写清楚，别以为只放行了镜像）：该白名单同时用于 `addEpisode` / `saveDiary` / `saveEmail` /
  // `bindContact` / `mirrorCrossRoomSend` 的插件身份判定；桥本来就承担群轮次/群摘要的原话写入
  // （`saveGroupTurn` / `saveGroupDigest` / `saveGroupTranscript`，那三条另有自己的入口），
  // 因此多放行一条通路不新增越权面。要收回只需把本行改回 `['dsh-autonomy']`。
  servicePluginWriteAllowlist: ['dsh-autonomy', 'dsh-channel-bridge'],
  // E4（契约 §17）：**读**白名单 —— 与写白名单**分开**，默认只放 `dsh-autonomy`。
  // 为什么分开写死：契约 §15 规矩①「别人的数据只经 service」，而「能写」不等于「能读」；
  // 合成一个数组的话，任何一次放宽写白名单都会**顺带**放宽日记读权限（越权面无声扩大）。
  // 读方法 `dyMemory.listDiary` 只认这份；不在里面 ⇒ fail-closed 拒绝（哪怕是写白名单成员）。
  servicePluginReadAllowlist: ['dsh-autonomy'],
  // Step2b（契约 §18.9）：渠道记忆的**读**白名单 —— 第三份，专门给 `channelEvents`。
  // 为什么再分一份：这份的唯一成员是人格层（收口 §15.5 #2 那个「直开生产库」的调用方）。
  // 若把 `dsh-persona-core` 加进上面的 `servicePluginReadAllowlist`，它会**顺带**获得读日记权限；
  // 三份名单各管一摊，放开一条读不牵动另一条。去掉本项 ⇒ 回落到同一份默认值，行为不变。
  servicePluginChannelReadAllowlist: ['dsh-persona-core'],
  // P4.5 心情层（2026-11-05 起 memory 侧已退役：本组配置不再被读取，仅保留兼容旧 config.json）
  emotionEnabled: false,
  emotionScope: 'global',          // global | conversation
  emotionInjectMode: 'subtle',     // subtle | explicit | off
  emotionSubtleThreshold: 0.35,
  emotionBaseHalfLifeDays: 14,
  emotionArousalCoef: 0.5,
  // P5 本轮相关记忆
  // hits 是总闸：hitsInjectEnabled=false 时本轮相关与做法提示（skillHintEnabled）都不注入
  hitsInjectEnabled: true,
  // S3b 做法提示：仅在 hitsInjectEnabled=true 时生效；false 可单独关做法提示
  skillHintEnabled: true,
  // P4 自动抽取质量闸（2026-11-05）：enabled=false 整体关；minChars=整句最短字数；
  // requireSubject=候选必须有主语；maxPerTurn=每轮最多挑几条候选（写入路径一次仍只落 1 条）
  autoExtract: { enabled: true, minChars: 8, requireSubject: true, maxPerTurn: 1 },
  // P4-L 模型兜底（2026-11-06）：规则 no-candidate 时调一次小模型抽 1 条；
  // enabled=false 整体关；dailyCap 进程内按本地自然日计（重启清零）；minChars 是触发下限。
  extract: { llm: { ...DEFAULT_LLM_EXTRACT } },
  autoSnapshot: true,
  // 2026-11-07：自动共享（方案 B，默认关）；只复制「她自己/公开类」新记忆为 public，绝不改原记忆
  autoShare: false,
  autoSharePatterns: ['近况', '兴趣', '学习', '心情', '日常', '喜欢', '在读', '在看', '学会了'],
  autoShareLlm: false,   // 每 30 分钟 VACUUM INTO 快照，保留 6 份
  // 2026-11-09 群记忆：每轮群聊写一条 group scope 的 episode。
  // 限额按 SQL 实时计数（1h/1d 窗口），TTL 记在 meta 的 group_ttl_<id>；
  // config.json 只写部分键也安全，非法值由 groupMemoryConfig() 回落默认/夹区间。
  groupMemory: { ...GROUP_MEMORY_DEFAULTS },
  // 2026-11-28 D22=B（契约 §12.3a）：严格全局检索 + 非 owner 敏感遮盖 + 嘱咐 + 出站闸门（shadow）
  share: { ...SHARE_DEFAULTS },
  outboundGuard: { ...OUTBOUND_DEFAULTS },
}
export function loadConfig(overrides = {}) {
  // Config schema 里的 .volatile() 字段被 cordis 解析成 { get() } 只读引用，先还原成普通值
  const raw = unwrapVolatile(overrides)
  const c = readJson(CONFIG_FILE, {})
  const cfg = { ...DEFAULTS, ...c, ...(raw && typeof raw === 'object' ? raw : {}) }
  if (!cfg.memoryEnabled) { cfg.memoryRecordEnabled = false; cfg.memoryInjectEnabled = false }
  return cfg
}

/**
 * 解析主人身份（D1：源码里不出现真实 QQ 号）。
 *
 * 优先级：ownerPrivateDir（`.../私聊_<qq>` 里解析出 QQ）→ ownerQQ（拼出私聊目录）。
 * 两者至少要有一个；都没有时返回 { ok:false }，调用方必须降级：
 * 不注入、不写主人记忆、不碰原话档案，只打一条启动警告，**不崩**。
 *
 * @param {object} cfg 插件配置（含 ownerQQ / ownerPrivateDir / chatlogDir）
 * @returns {{ok:boolean, ownerQQ:string, ownerPrivateDir:string, reason:string}}
 */
export function resolveOwner(cfg = {}) {
  const base = String(cfg.chatlogDir ?? DEFAULTS.chatlogDir).replace(/[/\\]+$/, '')
  let dir = String(cfg.ownerPrivateDir ?? '').trim()
  let qq = ''
  // 目录优先：能从 `.../私聊_<qq>` 解析出 QQ，就以目录为准（避免 ownerQQ 与目录打架）
  if (dir) {
    const m = dir.match(/私聊_([0-9]{5,})[/\\]?$/)
    if (m) qq = m[1]
  }
  if (!qq) qq = String(cfg.ownerQQ ?? '').trim()
  if (!dir && qq) dir = `${base}/私聊_${qq}`
  const ok = Boolean(dir)
  return {
    ok,
    ownerQQ: qq,
    ownerPrivateDir: dir,
    reason: ok ? '' : 'ownerQQ / ownerPrivateDir 均未配置',
  }
}

/** 旧的原话归档前缀（行为兼容的默认值，只在没配任何前缀时使用） */
export const LEGACY_ARCHIVE_PREFIX = '/root/qq-agent/QQ会话'

/**
 * 解析「哪些 cwd 的原话要归档」（2026-11-05）。
 *
 * 生效顺序（前面的非空即生效，避免"配了新值把旧行为弄丢"）：
 *   1. `archiveCwdPrefixes`（数组，推荐；配了就是**替换**旧单值）
 *   2. `archiveCwdPrefix`（旧的单值，兼容生产 config.json）
 *   3. 都没有 → 旧默认 `LEGACY_ARCHIVE_PREFIX`
 * 最后**总是并入** `trustedDirs`（她自己的房间也该留原话）。
 *
 * @param {object} cfg
 * @returns {string[]} 去重后的前缀列表（去尾斜杠）
 */
export function resolveArchivePrefixes(cfg = {}) {
  const norm = (v) => String(v ?? '').trim().replace(/[/\\]+$/, '')
  const out = []
  const push = (v) => { const s = norm(v); if (s && !out.includes(s)) out.push(s) }
  const list = Array.isArray(cfg.archiveCwdPrefixes) ? cfg.archiveCwdPrefixes : []
  const explicitList = list.map(norm).filter(Boolean)
  if (explicitList.length) for (const p of explicitList) push(p)
  else if (norm(cfg.archiveCwdPrefix)) push(cfg.archiveCwdPrefix)
  else push(LEGACY_ARCHIVE_PREFIX)
  for (const p of Array.isArray(cfg.archiveDirs) ? cfg.archiveDirs : []) push(p)
  for (const p of Array.isArray(cfg.trustedDirs) ? cfg.trustedDirs : []) push(p)
  return out
}
