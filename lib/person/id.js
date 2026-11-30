/**
 * person 级归档（2026-11-07）：把「房间/渠道」归到「人」
 *
 * **2026-11-29 统一**：拼法与白名单的**唯一真源已搬到 `lib/store/person-id.js`**，这里只剩薄适配层。
 * 保留三个旧导出名，调用方（`lib/ingest/archive.js` / `lib/owner-person.js`）零改动：
 *   - `normalizeChannel`  → `store/person-id.js` 的 `normalizeChannelName`（`mail`/`email` → `email`）
 *   - `resolvePersonId({channel, contactId, cwd, owner})` → 内部 `buildContactPersonId` + `isOwnerContact`
 *   - `parsePersonId`     → 直通 `store/person-id.js`
 *
 * **唯一的行为差异**（其余逐字等价）：
 *   邮箱渠道产出的 id 从 `person:contact:mail:<址>` 改成 **`person:contact:email:<址>`**。
 *   为什么可接受：① 读侧 `normalizeLegacyPersonId()` 对历史 `mail:` 值仍按 email 等价处理，
 *   老数据判定不变；② 生产实测 `raw_meta.person_id` 里 `contact:mail:*` 是 **0 行**（线上只有
 *   `contact:email:*`），所以改拼法不动任何现存数据；③ 顺带修好一个隐患：D14 的
 *   `memories.person_id` 写侧白名单只认 `contact:email:` —— 旧拼法流进去会被拒成 NULL。
 *
 * 契约见 `docs/process/contracts/events.md` §14.6（命名单一真源）。
 */
import { buildContactPersonId, isOwnerContact, normalizeChannelName, parsePersonId } from '../store/person-id.js'

export { parsePersonId }

/** 输入渠道名归一（保留旧导出名；`mail` 与 `email` 统一成 `email`） */
export const normalizeChannel = normalizeChannelName

/**
 * 房间/渠道 → person id（旧签名，语义不变）
 *
 * @param {{channel?:string, contactId?:string, cwd?:string, owner?:object}} o
 * @returns {string} `person:owner` / `person:contact:qq:<号>` / `person:contact:email:<址>` / `''`
 */
export function resolvePersonId({ channel = '', contactId = '', cwd = '', owner = {} } = {}) {
  const ch = normalizeChannelName(channel)
  const cid = String(contactId ?? '').trim()
  const ownerQQ = String(owner.ownerQQ ?? '').trim()
  // 旧签名只带一个「主人邮箱」（ownerEmail，兼容 mailTo）
  const ownerMails = [owner.ownerEmail, owner.mailTo].map((v) => String(v ?? '').trim().toLowerCase()).filter(Boolean)
  if (ch === 'qq' || (!channel && /私聊_|QQ会话/.test(String(cwd)))) {
    const qq = cid || String(cwd).match(/私聊_([0-9]{5,})/)?.[1] || ''
    if (!qq) return ''
    return isOwnerContact({ channel: 'qq', contactId: qq, ownerQQ })
      ? 'person:owner'
      : buildContactPersonId({ channel: 'qq', contactId: qq })
  }
  if (ch === 'email') {
    const addr = cid.toLowerCase()
    if (!addr) return ''
    return isOwnerContact({ channel: 'email', contactId: addr, ownerEmails: ownerMails })
      ? 'person:owner'
      : buildContactPersonId({ channel: 'email', contactId: addr })
  }
  return ''
}
