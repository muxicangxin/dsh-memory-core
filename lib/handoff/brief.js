/** 交接简报（2026-11-08）：换会话/换渠道时用；纯确定，不调模型，不写库 */
// 2026-11-26 S6-4：owner 分支不再产出「项目/决策/待办/标签」工作交接单，只留接着聊能用的
// 话头、最近话题、关系一句；群/陌生人分支保持原样（不泄漏 owner 内容）。
import { cleanChannelEnvelope } from '../ingest/archive.js'
import { renderPins } from '../pins.js'

const clip = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t }
const clean = (s) => cleanChannelEnvelope(String(s ?? '').replace(/⏎/g, ' ')).replace(/^\d{2}:\d{2}:\d{2} \[\d*\] [^：]+：/, '').trim()

export function handoffBrief(db, { cwd = '', recent = [], kind = '', contactId = '', maxChars = 1200, isOwner = false } = {}) {
  try {
    if (!isOwner) {
      // 群/陌生人：只给「最后没回 + 最近话题」，不碰项目/决策/todo
      const conv = conversationSection(recent)
      if (!conv) return { ok: true, text: '', sections: { project: '', decisions: [], todos: [], lastUnanswered: '', topics: [] } }
      const text = clipBlock(conv, maxChars)
      return { ok: true, text, sections: { project: '', decisions: [], todos: [], lastUnanswered: conv.lastUnanswered, topics: conv.topics } }
    }
    const parts = []
    // 2026-11-14：她自己的「话头」随轮换带走；没有就空着，不占上下文
    const pins = renderPins(db)
    if (pins) parts.push(pins)
    const conv = conversationSection(recent)
    if (conv) parts.push(conv.text)
    // 2026-11-26 S6-4：关系里最要紧的一句（可选，没有就空着）
    const rel = relationshipSection(db)
    if (rel) parts.push(rel)
    if (!parts.length) return { ok: true, text: '', sections: { project: '', decisions: [], todos: [], lastUnanswered: '', topics: [] } }
    const body = ['【交接简报】', ...parts, '【交接简报结束】'].join('\n')
    const text = body.length > maxChars ? body.slice(0, Math.max(0, maxChars - 1)) + '…' : body
    return { ok: true, text, sections: { project: '', decisions: [], todos: [], lastUnanswered: conv?.lastUnanswered ?? '', topics: conv?.topics ?? [] } }
  } catch (e) {
    return { ok: false, text: '', error: String(e?.message ?? e), sections: { project: '', decisions: [], todos: [], lastUnanswered: '', topics: [] } }
  }
}

function conversationSection(recent) {
  const msgs = (Array.isArray(recent) ? recent : []).slice(-50).map((m) => ({ role: String(m?.role ?? '').toLowerCase(), text: clean(m?.text), at: Number(m?.at ?? 0) })).filter((m) => m.text)
  if (!msgs.length) return null
  const users = msgs.filter((m) => m.role === 'user')
  const lastUserIdx = msgs.map((m) => m.role).lastIndexOf('user')
  const answered = lastUserIdx >= 0 && msgs.slice(lastUserIdx + 1).some((m) => m.role !== 'user' && m.role !== 'self-thought')
  const lastUnanswered = lastUserIdx >= 0 && !answered ? clip(users[users.length - 1]?.text ?? '', 80) : ''
  const topics = users.slice(-3).map((m) => clip(m.text, 60))
  const lines = []
  if (lastUnanswered) lines.push(`最后没回：${lastUnanswered}`)
  if (topics.length) lines.push('最近话题：\n' + topics.map((t) => `- ${t}`).join('\n'))
  if (!lines.length) return null
  return { text: lines.join('\n'), lastUnanswered, topics }
}

/**
 * 关系一句（S6-4，2026-11-26）：取主人 scope 里权重最高的一条「关系」记忆。
 * 不读 emotion_state：情绪写入已于 2026-11-05 退役（lib/index.js:32 只读展示），
 * 读它会把过期状态带进新房间；关系记忆才是「换房间不换人」要带的那一句。
 */
function relationshipSection(db) {
  try {
    const row = db.prepare("SELECT text FROM memories WHERE kind='relation' AND scope_type='owner' AND status='active' ORDER BY importance DESC, id DESC LIMIT 1").get()
    const t = clean(row?.text)
    return t ? `我们之间：${clip(t, 80)}` : ''
  } catch { return '' }
}

function clipBlock(s, maxChars) {
  const body = ['【交接简报】', s.text, '【交接简报结束】'].join('\n')
  return body.length > maxChars ? body.slice(0, Math.max(0, maxChars - 1)) + '…' : body
}
