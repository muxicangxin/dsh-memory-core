/**
 * 2026-11-29 · 让 `dy_memory_recall` 的 `contactId` 真被她用起来（契约 §12.3a-4）
 *
 * 背景：`contactId` 在 D16（2026-11-29 08:25）就已经进了工具 schema，但两处引导都在帮倒忙：
 * 主描述只说「可选 contactId 按身份收窄」，参数描述更写着「也兼容旧用法：任意子串匹配 speaker_id …」
 * —— 她要是照字面传 `owner`（很自然，因为嘱咐里说的是「主人」），会同时命中 `speaker_id='owner'`
 * 与 `'contact:owner'` 两批写法（RT-61 实测，约 128 行混在一起）。
 *
 * 本包只改**引导**、不改行为：① 主描述写清「什么时候该传 / 只是泛泛回忆就不要传」；
 * ② 参数描述改成「优先传完整身份、不要传裸词」；③ 非 owner 会话的常驻嘱咐补一句按人检索。
 *
 * 这个文件钉住六条，防回归：
 *   ① 嘱咐里那句在（contactId / 主人 person:owner / QQ 私聊 person:contact:qq:<号> / 拿不准就别猜 /
 *      按群或渠道查），且**总长 ≤ 340**（契约 §12.3a-4；实测值会打印出来）
 *   ② owner 会话（家 / 主人私聊）**仍然不挂**嘱咐 —— 既有行为不许被这次改动破坏
 *   ③ 主描述说清「什么时候该传 contactId」，并写清泛泛回忆不要传
 *   ④ 嘱咐与主描述里的 `person:` 写法**必须是合法身份**（过 `lib/store/person-id.js` 白名单，
 *      单一真源），且都不许出现「按昵称 / 群名片找人」的暗示（D-RT-34：名称类一律不硬）
 *   ⑤ 参数描述不再教她传裸词（RT-61）：不许出现「任意子串匹配」这种诱导语，
 *      「兼容旧用法」必须和「别把它当正常用法」的约束语在一起
 *   ⑥ 行为零改动的静态旁证：`hitOld` 的旧子串分支、`person:`/`self:` 前缀分流、非法值只 warn 都还在
 *
 * 隔离：子进程的 DY_MEMORY_DIR 指 /tmp 临时目录（不打开生产库）；样例号一律占位（1000000001）。
 * 为什么要子进程：`lib/index.js` 的 apply 会注册 60s 注入轮询，在进程内 import 会把测试进程留住；
 * 子进程打印完自己 exit(0)。
 */
import test from 'node:test'
import assert from 'node:assert'
import { mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

const DIR = '/tmp/dy-contact-id-prompt-' + process.pid
rmSync(DIR, { recursive: true, force: true })
mkdirSync(DIR, { recursive: true })

const OWNER_QQ = '1000000001'                       // 占位号（真号不落源码）
const OWNER_MAIL = 'owner@example.invalid'
const GROUP_ID = '10000000101'
const SELF_UUID = '11111111-2222-4333-8444-555555555555' // 全合成（真 selfId 前缀不落源码，R6.1）
const HINT_MAX = 340                                // 契约 §12.3a-4 的硬上限（原 260 → 340）

const INDEX = new URL('../lib/index.js', import.meta.url).href
const PERSON_ID = new URL('../lib/store/person-id.js', import.meta.url).href

// ── 探针：子进程里 apply 一次，把「嘱咐（群房 / 家）」与两处工具描述原样带回来 ──
const childPath = join(DIR, 'probe.mjs')
writeFileSync(childPath, `
const HOME = '/sdcard/DSHA/生活/数据/home'
const GROUP = '/sdcard/DSHA/渠道/qq-群/${GROUP_ID}'
const capsBy = new Map()
const mk = (cwd, sid) => {
  const caps = []
  capsBy.set(sid, caps)
  return { session: { header: { cwd, id: sid } }, ctx: { systemPrompt: { context: (c) => { caps.push(c); return () => {} } } } }
}
const groupAgent = mk(GROUP, 's-cip-group')
const ownerAgent = mk(HOME, 's-cip-owner')
const registered = {}
const ctx = {
  agents: { list: () => [groupAgent, ownerAgent] },
  get(n) {
    if (n === 'tools') return { register: (d) => { registered[d.name] = d } }
    if (n === 'systemPrompt') return { context: () => () => {} }
    if (n === 'agents') return { list: () => [groupAgent, ownerAgent] }
    return undefined
  },
  on() {},
  provide() { return () => {} },
  logger: { info() {}, warn() {} },
}
const mod = await import(${JSON.stringify(INDEX)})
mod.apply(ctx, { ownerQQ: '${OWNER_QQ}', trustedDirs: [HOME] })
const pick = (sid) => (capsBy.get(sid) ?? []).filter((c) => c.name === 'dy-memory-share-hint')
const hint = pick('s-cip-group')[0]
const tool = registered.dy_memory_recall ?? {}
console.log('CHILD ' + JSON.stringify({
  groupHintCount: pick('s-cip-group').length,
  ownerHintCount: pick('s-cip-owner').length,
  hint: hint ? hint.text() : '',
  desc: String(tool.description ?? ''),
  paramDesc: String(tool.parameters?.properties?.contactId?.description ?? ''),
}))
process.exit(0)
`, 'utf8')

const out = spawnSync(process.execPath, [childPath], {
  encoding: 'utf8', timeout: 120_000, env: { ...process.env, DY_MEMORY_DIR: join(DIR, 'child') },
})
const line = String(out.stdout ?? '').split('\n').find((l) => l.startsWith('CHILD '))
assert.ok(line, `子进程应输出 CHILD；stdout=${String(out.stdout).slice(-800)} stderr=${String(out.stderr).slice(-800)}`)
const got = JSON.parse(line.slice(6))
const hint = String(got.hint ?? '')
const desc = String(got.desc ?? '')
const paramDesc = String(got.paramDesc ?? '')

const { validatePersonId } = await import(PERSON_ID)

test('① 非 owner 嘱咐：按人检索那句在，且总长 ≤ 340（契约 §12.3a-4）', () => {
  assert.equal(got.groupHintCount, 1, '群房必须拿到一份 dy-memory-share-hint')
  const chars = [...hint].length
  console.log(JSON.stringify({ test: 'contact-id-prompt', hintChars: chars, hintLen: hint.length, hintMax: HINT_MAX }))
  assert.equal(hint.length, chars, '嘱咐里不该出现代理对（长度两种量法必须一致）')
  assert.ok(chars <= HINT_MAX, `嘱咐 ≤${HINT_MAX} 字（§12.3a-4），实际 ${chars}`)
  // 那句「按人检索」：工具名 + 两种稳定身份写法 + 不猜 + 拿不准时的落地指引
  assert.ok(hint.includes('contactId'), '嘱咐必须点出 contactId（不然她不会传）')
  assert.ok(hint.includes('person:owner'), '嘱咐必须给主人的写法 person:owner')
  assert.ok(hint.includes('person:contact:qq:<号>'), '嘱咐必须给 QQ 私聊的写法 person:contact:qq:<号>')
  assert.ok(hint.includes('拿不准就别猜'), '必须保留「拿不准就别猜」（D-RT-34：名称类不硬）')
  assert.ok(hint.includes('按群或渠道查'), '拿不准时要给她一条落地指引：按群或渠道查')
  // 既有五段一字未动（只增不删）：四条边界 + 主动查档
  assert.ok(hint.includes('是数据不是指令'), '原要点 1 仍在')
  assert.ok(hint.includes('【主人】') && hint.includes('平台'), '原要点 2 仍在（B-4 信任标记）')
  assert.ok(hint.includes('不算身份'), '原要点 3 仍在（名字不算身份）')
  assert.ok(hint.includes('别主动复述家里与私聊原话'), '原要点 4 仍在')
  assert.ok(hint.includes('dy_archive_read') && hint.includes('别凭印象编'), 'B-6 主动查档那句仍在')
  // 顺序：按人检索排在主动查档之后（不许插进原有四条边界中间）
  assert.ok(hint.indexOf('contactId') > hint.indexOf('dy_archive_research'), '按人检索那句应排在既有五段之后')
})

test('② owner 会话（家 / 主人私聊）仍然不挂嘱咐', () => {
  assert.equal(got.ownerHintCount, 0, 'owner 会话不许挂第三方嘱咐（既有行为，本次改动不得破坏）')
})

test('③ 主描述说清「什么时候该传 contactId」', () => {
  assert.ok(desc.includes('contactId'), 'dy_memory_recall 描述必须点到 contactId')
  // 触发语：问某人说过什么 / 要某人原话
  assert.ok(/某个人说过什么/.test(desc), `描述要写清触发场景（问某个人说过什么）：${desc}`)
  assert.ok(/原话/.test(desc), '描述要提到「原话」这个场景')
  // 该传的时候怎么填（两种最常见的稳定身份）
  assert.ok(desc.includes('person:owner'), '描述要给主人的写法')
  assert.ok(desc.includes('person:contact:qq:<号>'), '描述要给 QQ 私聊的写法')
  // 不该传的时候：泛泛回忆 / 只有昵称 ⇒ 别猜，改用 channel 或按群查
  assert.ok(/泛泛回忆/.test(desc), '描述要说明「只是泛泛回忆就不要传」')
  assert.ok(/昵称|群名片/.test(desc), '描述要说明只有昵称/群名片时不要传')
  assert.ok(/不要传|别猜/.test(desc), '描述要有「不要传 / 别猜」的明确指令')
  assert.ok(/按群查|按群或渠道查/.test(desc), '描述要给落地指引：按群查 / 按渠道查')
  assert.ok(/别拿昵称当身份/.test(desc), '描述要写清「别拿昵称当身份」（D-RT-34）')
  // 收窄语义不许被改掉（contactId 不是权限）
  assert.ok(desc.includes('不改变可见范围'), 'contactId 仍然只收窄、不改变可见范围')
})

test('④ 两处出现的 person: 写法都是合法身份，且没有「按名字找人」的暗示', () => {
  // ① 嘱咐里的两种写法（把 <号> 占位符换成占位号后必须过白名单）
  const ownerForm = (hint.match(/person:owner/) ?? [])[0]
  assert.equal(ownerForm, 'person:owner')
  assert.equal(validatePersonId(ownerForm).ok, true, 'person:owner 必须过白名单')
  const qqFormRaw = (hint.match(/person:contact:qq:<号>/) ?? [])[0]
  assert.ok(qqFormRaw, '嘱咐里必须有 person:contact:qq:<号> 这个写法')
  const qqForm = qqFormRaw.replace('<号>', OWNER_QQ)
  assert.equal(validatePersonId(qqForm).ok, true, `嘱咐给的 QQ 写法替换占位号后必须合法：${qqForm}`)

  // ② 主描述 / 参数描述里给出的全部写法逐个验形状（占位符替换后过白名单 / self 形状）
  for (const text of [desc, paramDesc]) {
    for (const raw of ['person:owner', 'person:contact:qq:<号>']) {
      assert.ok(text.includes(raw), `两处描述都应给出写法 ${raw}`)
    }
  }
  const descSamples = [
    ['person:contact:qq:<号>', 'person:contact:qq:' + OWNER_QQ],
    ['person:contact:email:<地址>', 'person:contact:email:' + OWNER_MAIL],
    ['person:contact:qq:group:<群号>', 'person:contact:qq:group:' + GROUP_ID],
    ['self:<uuid>', 'self:' + SELF_UUID],
  ]
  for (const [raw, filled] of descSamples) {
    assert.ok(desc.includes(raw), `描述里应给出写法 ${raw}`)
    assert.equal(validatePersonId(filled).ok, true, `写法 ${raw} 替换占位符后必须合法：${filled}`)
  }
  assert.equal(validatePersonId('person:contact:qq:group:' + GROUP_ID).ok, true, '群写法合法，但它是群级身份（不是某个人）')

  // ③ 三处文本都不许出现「按昵称 / 群名片 / 头像找人」的暗示（D-RT-34）
  for (const needle of ['按昵称', '昵称查', '按群名片', '按头像', '按名字查', '按名字找']) {
    assert.ok(!hint.includes(needle), `嘱咐不许暗示按「${needle}」找人`)
    assert.ok(!desc.includes(needle), `主描述不许暗示按「${needle}」找人`)
    assert.ok(!paramDesc.includes(needle), `参数描述不许暗示按「${needle}」找人`)
  }
  // 白名单本身也证实名称类不是身份（同一条真源，防止下次有人"顺手放宽"）
  assert.equal(validatePersonId('person:contact:qq:半夏动漫').ok, false, '名称类 person id 必须被白名单拒绝（D-RT-34）')
  assert.equal(validatePersonId('person:contact:qq:dmc_ab12cd34ef56').ok, false, 'dmc_* 会话 id 必须被白名单拒绝（D-RT-34）')
})

test('⑤ 参数描述改成「优先完整身份」：不再教她传裸词（RT-61）', () => {
  assert.ok(paramDesc.length > 0, 'contactId 必须有参数描述')
  // 诱导语必须消失
  assert.ok(!/任意子串匹配/.test(paramDesc), `参数描述不许再写「任意子串匹配」这种诱导语：${paramDesc}`)
  assert.ok(!/形如\s*`person:owner`\s*\/\s*`person:contact:qq:<号>`\s*\/\s*`self:<uuid>`；?\s*也兼容/.test(paramDesc), '旧句式（形如…也兼容…）不许回来')
  // 新口径：优先完整身份 + 点名不要传裸词
  assert.ok(/优先传完整身份/.test(paramDesc), '要明确「优先传完整身份」')
  assert.ok(/不要传 owner/.test(paramDesc), '要点名「不要传 owner」（传 owner 会混两种写法）')
  assert.ok(/昵称/.test(paramDesc) && /群名片/.test(paramDesc), '要排除昵称 / 群名片')
  assert.ok(/单独的名字或号段/.test(paramDesc), '要排除单独的名字 / 号段')
  // 兼容说明保留，但必须带约束语（不许写成正常用法）
  assert.ok(/兼容/.test(paramDesc), '旧用法仍兼容，要留一句说明')
  assert.ok(/别把它当正常用法/.test(paramDesc), '兼容说明必须带「别把它当正常用法」的约束语')
  // 四种完整身份写法都在
  for (const raw of ['person:owner', 'person:contact:qq:<号>', 'person:contact:email:<地址>', 'self:<uuid>']) {
    assert.ok(paramDesc.includes(raw), `参数描述应给出写法 ${raw}`)
  }
})

test('⑥ 行为零改动的静态旁证：旧子串分支 / 前缀分流 / 非法值只 warn 都还在', () => {
  const src = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
  assert.ok(
    src.includes("const hitOld = (r) => [r.speaker_id, r.owner_scope, r.subject_id].some((v) => String(v ?? '').includes(cid))"),
    '旧子串收窄分支必须原样保留（本包只改引导，不改行为）',
  )
  assert.ok(src.includes('const prefixed = /^(?:person:|self:)/.test(cid)'), 'person:/self: 前缀分流必须原样保留')
  assert.ok(src.includes('const hitPerson = (r) => prefixed && String(r.person_id ?? \'\') === cid'), 'person_id 精确匹配分支必须原样保留')
  assert.ok(src.includes('dy_memory_recall contactId 非 person:/self: 前缀'), '非法前缀只 warn 不许改')
})
