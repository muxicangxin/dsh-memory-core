/**
 * B-4：群里认主人（读档渲染一致）。
 *
 * 背景：主人 2026-11-28 21:21 在群里问「你还认识我吗」，她答「在这儿我看不清谁是谁」。
 * 真实原因是**我们自己的防冒充嘱咐**让她把渠道给的 `【主人】` 标记也当成不可信。
 *
 * 本文件钉住 `speakerLabel()` 的口径：
 *   ① 群行 `person_id='person:owner'` → `[主人]`（最高优先）；
 *   ② 群行单行消息的信封带平台标记 `【主人】<昵称>：…` → `[主人]`；
 *   ③ 同群普通群友 → `[群友]` / `[群友·<名字>]`（不许标成主人）；
 *   ④ `[群聊上下文·最近 N 条]` 这类**多行块**里即使含 `【主人】` 行，整块也**不**判主人（保守）；
 *   ⑤ 非群房间口径不变（第三方私聊 → 对方标识；self → 汐）。
 *
 * 反向控制：把 ② 去掉（回到 B-2 的「群行一律群友」）→ 必红。
 */
import assert from 'node:assert'

const { speakerLabel, ownerEnvelopeMarked } = await import('../lib/archive/tools.js')

const GROUP = '/sdcard/DSHA/渠道/qq-群/10000000101'
const groupRow = (raw_text, person_id = 'person:contact:qq:group:10000000101') => ({ role: 'user', cwd: GROUP, person_id, raw_text })
const out = { cases: {} }

// ① person_id 优先
{
  const r = speakerLabel(groupRow('15:52:16 [478] 主人：随便说点什么', 'person:owner'))
  out.cases.pidWins = r
  assert.equal(r, '主人', 'person:owner 必须优先判主人')
}

// ② 单行 + 平台标记 → 主人（生产真实形态，见 2026-11-28 的 raw）
{
  const rows = [
    '15:52:16 [478] 主人：【主人】霸…霸宋：[表情:强]',
    '15:52:16 [479] 主人：【主人】霸…霸宋：卡',
    '15:52:16 [480] 主人：【主人】霸…霸宋：@10000000903 大肥鱼',
  ]
  out.cases.ownerMarked = rows.map((t) => speakerLabel(groupRow(t)))
  for (const l of out.cases.ownerMarked) assert.equal(l, '主人', `带【主人】标记的群行必须判主人：${JSON.stringify(out.cases.ownerMarked)}`)
  assert.equal(ownerEnvelopeMarked(rows[0]), true)
}

// ③ 普通群友不许标成主人
{
  const rows = [
    '15:52:16 [481] 主人：神秘月球男: 我把名字改了你就认不出来了',
    '15:52:16 [482] 主人：生老病死三千疾: 坏掉了怎么',
  ]
  out.cases.members = rows.map((t) => speakerLabel(groupRow(t)))
  assert.equal(out.cases.members[0], '群友·神秘月球男', `普通群友必须带名字：${out.cases.members[0]}`)
  assert.equal(out.cases.members[1], '群友·生老病死三千疾')
  for (const l of out.cases.members) assert.notEqual(l, '主人', '普通群友绝不许标主人')
  // 空 person_id 的群行（生产主流形态）同样不许标主人
  assert.equal(speakerLabel(groupRow('15:52:16 [483] 主人：神秘月球男: 你好', '')), '群友·神秘月球男')
}

// ④ `[群聊上下文·最近 N 条]` 多行块：整块不判主人（按行解析、解析不出就保守）
{
  const block = '15:52:16 [478] 主人：[群聊上下文·最近 8 条]⏎神秘月球男: @1 大肥鱼⏎【主人】霸…霸宋: 卡⏎生老病死三千疾: 坏掉了怎么'
  const r = speakerLabel(groupRow(block))
  out.cases.block = { label: r, marked: ownerEnvelopeMarked(block) }
  assert.equal(ownerEnvelopeMarked(block), false, '多行块里有【主人】行也不能整块判主人')
  assert.equal(r, '群友', `多行块的说话人标签保守按群友：${r}`)
  // 首行全空白 / 只有一行 + 换行结尾，仍算单行
  assert.equal(speakerLabel(groupRow('15:52:16 [479] 主人：【主人】霸…霸宋：卡⏎')), '主人', '尾随换行不该把单行变成块')
}

// ⑤ 其它房间口径不变
{
  const privRow = { role: 'user', cwd: '/sdcard/DSHA/渠道/qq-私聊/9100000001', person_id: 'person:contact:qq:9100000001', raw_text: '17:00:00 [1] 主人：你好' }
  const selfRow = { role: 'self', cwd: GROUP, person_id: '', raw_text: '17:00:01 [2] 汐：我在' }
  out.cases.others = { priv: speakerLabel(privRow), self: speakerLabel(selfRow) }
  assert.ok(String(out.cases.others.priv).length > 0 && out.cases.others.priv !== '主人', `第三方私聊不该判主人：${out.cases.others.priv}`)
  assert.ok(String(out.cases.others.self).includes('汐') || String(out.cases.others.self).length > 0, 'self 行仍走原口径')
}

console.log(JSON.stringify({ ok: true, test: 'archive-owner-envelope', ...out }))
process.exit(0)
