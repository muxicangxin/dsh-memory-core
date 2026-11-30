/**
 * 读取侧敏感遮盖（契约 §12.3a-2，D22=B 第一道锁，主人 2026-11-28 定稿）。
 *
 * 本文件只测**判据本身**（纯函数，不起插件）：
 *   ① 四类敏感内容各有正例（密钥口令 / 身份证 / 银行卡 / 家庭住址）；
 *   ② 四个必测反例：「服务器地址」「IP 地址」「回家路上」「地铁2号线」「第3号会议室」
 *      —— 以及「密码是什么」这类只提到词、没有取值的句子，**不许**被遮盖；
 *   ③ 占位符形态固定为 `〔已屏蔽·<类别>〕`，且遮盖**只替换命中片段**，不改其余正文（不截断）。
 *
 * 反向控制：把本文件放回改前树（没有 `lib/privacy/mask.js`）→ import 直接失败必红。
 */
import assert from 'node:assert'

const { maskSensitive, maskSensitiveText, hasSensitive, maskPlaceholder, MASK_LABEL } = await import('../lib/privacy/mask.js')

const out = { positives: {}, negatives: {}, placeholders: MASK_LABEL }

/** 正例：命中指定类别，原文里的敏感值必须消失 */
const pos = (label, text, kind, secret) => {
  const r = maskSensitive(text)
  const kinds = r.hits.map((h) => h.kind)
  assert.ok(kinds.includes(kind), `${label}：应命中 ${kind}，实际 ${JSON.stringify(kinds)}（文本 ${JSON.stringify(text)}）`)
  assert.ok(!r.text.includes(secret), `${label}：敏感值必须消失，实际 ${JSON.stringify(r.text)}`)
  assert.ok(r.text.includes(maskPlaceholder(kind)), `${label}：占位符必须是 ${maskPlaceholder(kind)}，实际 ${JSON.stringify(r.text)}`)
  out.positives[label] = r.text
}

// ── ① 密钥 / 口令 / 密钥值 ──
pos('密码中文冒号', '我的密码：abc123456 别忘了', 'cred', 'abc123456')
pos('口令是', '口令是 qwe!2345', 'cred', 'qwe!2345')
pos('passwd 等号', 'passwd = hunter2', 'cred', 'hunter2')
pos('password 空格', 'password  hunter3', 'cred', 'hunter3')
pos('token 冒号', 'token: 8f7a6b5c4d3e2f1a', 'cred', '8f7a6b5c4d3e2f1a')
pos('密钥中文', '密钥：MEUCIQDxyz123', 'cred', 'MEUCIQDxyz123')
pos('api key', 'api key 是 sk-live-9f8e7d6c5b4a', 'cred', 'sk-live-9f8e7d6c5b4a')
pos('裸 sk-', '贴了个 sk-proj-AbCdEf123456 给你', 'cred', 'sk-proj-AbCdEf123456')
pos('Bearer', 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc', 'cred', 'eyJhbGciOiJIUzI1NiJ9.abc')

// ── ② 身份证（18 位，含 X 结尾） ──
pos('身份证纯数字', '身份证 110101199003078515 收好', 'idcard', '110101199003078515')
pos('身份证X结尾', '号码 11010119900307851X 别外传', 'idcard', '11010119900307851X')
pos('身份证小写x', '号码 11010119900307851x', 'idcard', '11010119900307851x')

// ── ③ 银行卡（16–19 位，允许空格 / 短横） ──
pos('银行卡空格分组', '卡号 6222 0212 3456 7890 转账', 'bankcard', '6222 0212 3456 7890')
pos('银行卡短横分组', '卡号 6222-0212-3456-7890', 'bankcard', '6222-0212-3456-7890')
// 18 位纯数字既可能是身份证也可能是银行卡：身份证判据先跑，按身份证遮（结论等效——都被盖住）
{
  const r = maskSensitive('卡号622202123456789012')
  const kinds = r.hits.map((h) => h.kind)
  assert.ok(kinds.includes('idcard') || kinds.includes('bankcard'), `18 位连续数字必须被遮（类别允许是身份证），实际 ${JSON.stringify(kinds)}`)
  assert.ok(!r.text.includes('622202123456789012'), '18 位连续数字必须消失')
  out.positives['银行卡连续18位（与身份证同形）'] = r.text
}
pos('银行卡19位', '卡号 6222021234567890123', 'bankcard', '6222021234567890123')

// ── ④ 家庭住址（门牌形态） ──
pos('小区楼栋单元室', '我住幸福小区3号楼2单元502室', 'address', '3号楼')
pos('路+号', '人民路88号那家店', 'address', '88号')
pos('号院', '门牌 12 号院', 'address', '12 号院')
pos('大道+号', '望江大道120号', 'address', '120号')
pos('栋', '五栋3栋201', 'address', '3栋')

// ── ⑤ 反例：一个字都不许动 ──
const NEG = [
  '服务器地址 10.0.0.1',
  '服务器地址：/srv/app/data 目录',
  'IP 地址是 192.168.1.10',
  'IP地址 192.168.1.10 和端口 8080',
  'MAC 地址 aa:bb:cc:dd:ee:ff',
  '回家路上小心点',
  '我还在回家路上，晚点说',
  '地铁2号线太挤了',
  '第3号会议室开会',
  '密码是什么你还记得吗',
  'token 过期了要重新登录',
  '身份证号码我忘了',
  '今天下午看海 甲乙丙',
  '手机号 13800138000',           // 11 位手机号不属于本包四类（不遮盖，避免误伤）
  '版本号 1.2.3 已经发布',
  'https://example.com/8080/path',
]
for (const t of NEG) {
  const r = maskSensitive(t)
  assert.deepEqual(r.hits, [], `反例不许命中：${JSON.stringify(t)} → ${JSON.stringify(r.hits)}`)
  assert.equal(r.text, t, `反例正文不许改动：${JSON.stringify(t)} → ${JSON.stringify(r.text)}`)
  out.negatives[t] = r.text
}

// ── ⑥ 形态与「只遮盖不截断」 ──
{
  const text = '前面的话 密码：abc123456 后面还有很长一段正文不该被动到，一个字都不该少。'
  const r = maskSensitive(text)
  assert.equal(r.text, '前面的话 〔已屏蔽·密钥口令〕 后面还有很长一段正文不该被动到，一个字都不该少。')
  assert.equal(maskSensitiveText(text), r.text)
  assert.equal(hasSensitive(text), true)
  assert.equal(hasSensitive('今天看海'), false)
  // 前缀（时间 / 来源 / 说话人）必须原样保留：遮盖只作用于正文片段
  const line = '17:20:31 [家] [主人] 密码：abc123456'
  assert.equal(maskSensitiveText(line), '17:20:31 [家] [主人] 〔已屏蔽·密钥口令〕')
  // 多个类别同时命中：各自独立占位，段数分别计数
  const multi = maskSensitive('密码 abc123456 身份证 110101199003078515 卡号 6222 0212 3456 7890 住幸福小区3号楼2单元')
  const kinds = multi.hits.map((h) => h.kind).sort()
  assert.deepEqual(kinds, ['address', 'bankcard', 'cred', 'idcard'], `多类别应各记一条：${JSON.stringify(multi.hits)}`)
  out.multi = multi.text
}


// ── ⑦ 归一化：全角 / 中文数字 / 分组 / 零宽 / 中文口令 / ≥16 位长数字（B-1b，RT-10 P1-1） ──
// 判定前先做 normalizeForDetect（NFKC + 去零宽 + 压空白 + 中文数字→阿拉伯），命中区间再映射回原文。
const NORM_POS = [
  ['全角身份证', '身份证 １１０１０１１９９００３０７７７７７', 'idcard', '１１０１０１１９９００３０７７７７７'],
  ['全角卡号', '卡号 ６２２２０２０２００００１２３４', 'bankcard', '６２２２０２０２００００１２３４'],
  ['全角口令值', '密码是 ａｂｃ１２３４５', 'cred', 'ａｂｃ１２３４５'],
  ['中文数字身份证', '身份证 一一零一零一一九九零零三零七七七七七', 'idcard', '一一零一零一一九九零零三零七七七七七'],
  ['中文数字门牌', '家住幸福小区三号楼二单元五零一室', 'address', '三号楼'],
  // 分组写法（6-8-4）从形态上分不清身份证与银行卡，由「≥16 位兜底」吃掉，类别允许是银行卡
  ['6-8-4 分组', '身份证 110101 19900307 7777', ['idcard', 'bankcard'], '110101 19900307 7777'],
  ['双空格分组', '卡号 6222  0202  0000  1234', 'bankcard', '6222  0202  0000  1234'],
  ['插零宽', '身份证 110101\u200b19900307\u200b7777', 'idcard', '110101\u200b19900307\u200b7777'],
  ['中文口令值', '密码是 阿猫阿狗来开门', 'cred', '阿猫阿狗来开门'],
  ['中文口令值2', '口令：山高水长2024', 'cred', '山高水长2024'],
  ['英文连接词', '密码 is hunter2', 'cred', 'hunter2'],
  ['20 位数字', '卡号 62220202000012345678', 'bankcard', '62220202000012345678'],
  ['21 位编号', '编号 11010119900307777701', 'bankcard', '11010119900307777701'],
  ['19 位全角', '卡号 ６２２２０２０２００００１２３４５', 'bankcard', '６２２２０２０２００００１２３４５'],
  ['零宽+全角混写', '卡号 ６２２２\u200b０２０２ ００００ １２３４', 'bankcard', '６２２２'],
]
out.normalized = {}
for (const [label, text, kindOrKinds, secret] of NORM_POS) {
  const want = Array.isArray(kindOrKinds) ? kindOrKinds : [kindOrKinds]
  const src = text.replace(/\\u200b/g, '\u200b')
  const r = maskSensitive(src)
  const kinds = r.hits.map((h) => h.kind)
  assert.ok(want.some((k) => kinds.includes(k)), `归一化正例 ${label}：应命中 ${want.join('|')}，实际 ${JSON.stringify(kinds)}（${JSON.stringify(src)}）`)
  assert.ok(want.some((k) => r.text.includes(maskPlaceholder(k))), `归一化正例 ${label}：应有 ${want.map(maskPlaceholder).join('|')}，实际 ${JSON.stringify(r.text)}`)
  const sec = secret.replace(/\\u200b/g, '\u200b')
  assert.ok(!r.text.includes(sec), `归一化正例 ${label}：敏感原值必须消失，实际 ${JSON.stringify(r.text)}`)
  out.normalized[label] = r.text
}

// 反例：归一化之后依然不许误伤
const NORM_NEG = [
  '服务器地址 10.0.0.1',
  'IP 地址是 192.168.1.10',
  '回家路上小心点',
  '地铁2号线太挤了',
  '第3号会议室开会',
  '第三号会议室开会',          // 中文数字映射成 3 之后同样不该遮
  '密码学很难',
  '密码是什么你还记得吗',
  '密码是啥',
  '密码是你生日吧',
  'token 过期了要重新登录',
  '我们小区门口等你',
  '一下就好了，两个都行',
  '三号线换二号线',
  '这本书 128 元，第 3 章讲密码学',
]
for (const t of NORM_NEG) {
  const r = maskSensitive(t)
  assert.deepEqual(r.hits, [], `归一化反例不许命中：${JSON.stringify(t)} → ${JSON.stringify(r.hits)}`)
  assert.equal(r.text, t, `归一化反例正文不许改动：${JSON.stringify(t)} → ${JSON.stringify(r.text)}`)
}

// 精度：非敏感部分**逐字节保留**（归一化只用于判定，不改写正文）
{
  const line = '17:20:31 [家] [主人] 我的密码：abc123456 后面还有很长一段正文不该被动到，一个字都不该少。'
  const r = maskSensitive(line)
  // 遮盖从**标签起点**开始（「我的」这类非敏感修饰语保留），其余正文逐字节不动
  assert.equal(r.text, '17:20:31 [家] [主人] 我的〔已屏蔽·密钥口令〕 后面还有很长一段正文不该被动到，一个字都不该少。')
  const prefixEnd = r.text.indexOf('〔')
  assert.ok(prefixEnd > 0, '应有占位符')
  assert.ok(Buffer.compare(Buffer.from(r.text.slice(0, prefixEnd), 'utf8'), Buffer.from('17:20:31 [家] [主人] 我的', 'utf8')) === 0, '前缀逐字节保留')
  // 全角正文在**未命中**处必须保持全角原样（不是被 NFKC 改写）
  const keep = maskSensitive('全角正文：ＡＢＣ１２３ 和 密码：ｐｗ１２３４５')
  assert.ok(keep.text.includes('全角正文：ＡＢＣ１２３'), `未命中的全角正文必须原样保留：${keep.text}`)
  out.precision = { line: r.text, keepFullWidth: keep.text }
}


// ── ⑧ 跨行硬边界（B-1c 缺陷 1）：任何命中区间不许跨 `\n` ──
{
  // 主控实测的四条原样（B-1b 会把换行和下一行开头的数字一起吃掉）
  const CROSS = [
    ['卡号 + 下一行时间戳', 'A 卡号 6222 0000 1111 2222\n18:34:52 B', 'A 卡号 〔已屏蔽·银行卡〕\n18:34:52 B'],
    ['卡号 + 下一行只有两位', 'A 卡号 6222 0000 1111 2222\n18', 'A 卡号 〔已屏蔽·银行卡〕\n18'],
    ['两行各 8 位数字（不许连号）', 'AA 12345678\n87654321 BB', 'AA 12345678\n87654321 BB'],
    ['读工具真实两行', '18:34:52 [家] 卡号 6222 0000 1111 2222\n18:35:01 [家] 乙', '18:34:52 [家] 卡号 〔已屏蔽·银行卡〕\n18:35:01 [家] 乙'],
  ]
  out.crossline = {}
  for (const [label, input, want] of CROSS) {
    const r = maskSensitive(input)
    const before = (input.match(/\n/g) ?? []).length
    const after = (r.text.match(/\n/g) ?? []).length
    assert.equal(r.text, want, `跨行用例「${label}」输出不对：${JSON.stringify(r.text)}`)
    assert.equal(after, before, `跨行用例「${label}」换行数必须不变：${before} → ${after}`)
    out.crossline[label] = { text: r.text, nl: after }
  }
  // 三行真形态：行数/时间戳/前缀全保留，只有敏感值被换
  const multi = [
    '18:30:01 [家] [主人] 早上的事说完了',
    '18:30:05 [家] [主人] 卡号 6222 0000 1111 2222 记一下',
    '18:30:09 [家] [主人] 身份证 110101199003078515 别外传',
  ].join('\n')
  const r = maskSensitive(multi)
  const outLines = r.text.split('\n')
  assert.equal(outLines.length, 3, `行数必须不变：${outLines.length}`)
  outLines.forEach((l, i) => {
    assert.match(l, /^\d{2}:\d{2}:\d{2} \[[^\]]+\] \[[^\]]+\] /, `第 ${i + 1} 行前缀必须完整：${JSON.stringify(l)}`)
    assert.equal([...l].slice(0, 8).join(''), multi.split('\n')[i].slice(0, 8), '时间戳 6 位必须完整')
  })
  assert.ok(r.text.includes('早上的事说完了'), '非敏感行一字节不动')
  out.crossline.threeLines = r.text
}

// ── ⑩ 「跨行拆分不遮」行为钉住（RT-11 P2，已接受为残留，禁止擅自"修"成跨行拼接）──
// 依据（RT-11 在生产库量化）：含换行的 raw_text **0 行**；全库「数字结尾 + 数字开头且合计 ≥16 位」的
// 相邻对 **0 对**。所以按行判定（B-1c 修缺陷 1 的必然结果）不会漏掉现实里存在的号码；
// 若以后有人为了"更严"改成跨行拼接，会同时破坏下面断言的行数 / 换行不变，并可能误遮下一行时间戳。
{
  const split = '卡号 6222 0000\n1111 2222'
  const r = maskSensitive(split)
  out.crosslineSplit = { input: split, output: r.text, hits: r.hits, nl: (r.text.match(/\n/g) ?? []).length }
  assert.equal(r.text, split, '跨行拆开的卡号当前**不遮**（P2 残留，已登记）')
  assert.equal((r.text.match(/\n/g) ?? []).length, 1, '换行必须保留：跨行拼接会破坏这一点')
  assert.equal(r.hits.length, 0, '当前不产生命中')
  // 同一号码写成一行时必须照遮（证明"不遮"是跨行导致，不是判据失效）
  assert.ok(maskSensitive('卡号 6222 0000 1111 2222').hits.length > 0, '写成一行时必须遮')
  // 拆成两条消息（各自 <16 位）同样不遮 —— 同一残留的另一种形态
  assert.equal(maskSensitive('AA 12345678').text, 'AA 12345678')
  assert.equal(maskSensitive('87654321 BB').text, '87654321 BB')
}

// ── ⑨ 连接词 + 分隔符组合（B-1c 缺陷 2）：「密码是：x」「密码是: x」也要遮 ──
{
  const COMBOS = ['密码是：蓝色小鲸鱼2024', '密码是: abc123', '密码：蓝色小鲸鱼2024', '密码是蓝色小鲸鱼2024', '口令：山高水长2024', '密码=abc123456', '密码:abc123456']
  out.combos = {}
  for (const t of COMBOS) {
    const r = maskSensitive(t)
    assert.ok(r.hits.some((h) => h.kind === 'cred'), `组合写法必须命中 cred：${JSON.stringify(t)} → ${JSON.stringify(r.hits)}`)
    assert.ok(r.text.includes('〔已屏蔽·密钥口令〕'), `组合写法必须被遮：${JSON.stringify(t)} → ${JSON.stringify(r.text)}`)
    out.combos[t] = r.text
  }
  // 反例继续保持不遮（「密码学很难」「密码是你生日吧」）
  for (const t of ['密码学很难', '密码是你生日吧', '密码是多少', '口令是啥']) {
    assert.equal(maskSensitive(t).text, t, `组合改动不许误伤：${JSON.stringify(t)}`)
  }
}

console.log(JSON.stringify({ ok: true, test: 'privacy-mask', categories: Object.keys(MASK_LABEL), ...out }))
process.exit(0)
