/** 规则实体抽取 + 关联写入（P3b）。不调模型，宁可少抽也不乱抽。 */
const PLATFORM = /(抖音|QQ|B站|Chrome|GitHub|DeepSeek|DSH|SnowLuma|NapCat|微信)/g
const PERSON = /(主人|饲养员|草荧|汐|豆包|千问|通义)/g
const PLACE = /(看海|海边|大海|家里|公司|学校|医院|餐厅)/g
const PET = /(鲸鱼|大肥鱼|猫|狗)/g

/* S5-0a：高频实体不参与图臂「直接命中」。
 * 原因：`主人`/`汐` 几乎出现在每条记忆里，查询里带这两个词时图臂会把全库当 direct=1.0 白送，
 * 把真正的关键词/语义命中挤出前 N（冻结评测 R@5 0.455→0.545→0.818 的第三步）。
 * 只过滤查询侧；linkMemory 抽取侧不动（历史实体与连线保留，不做清理）。 */
const STOP_ENTITIES = new Set(['主人', '汐'])

export function extractEntities(text) {
  const s = String(text ?? '')
  const out = new Map()
  const add = (name, type) => { if (name && !out.has(name)) out.set(name, type) }
  for (const m of s.matchAll(PLATFORM)) add(m[1], 'platform')
  for (const m of s.matchAll(PERSON)) add(m[1], 'person')
  for (const m of s.matchAll(PLACE)) add(m[1], 'place')
  for (const m of s.matchAll(PET)) add(m[1], 'pet')
  for (const m of s.matchAll(/\b\d{5,12}\b/g)) add(m[0], 'number')
  return [...out.entries()].map(([name, type]) => ({ name, type }))
}

export function linkMemory(db, memoryId, text, at = Date.now()) {
  const ents = extractEntities(text)
  for (const e of ents) {
    db.prepare(`INSERT INTO entities(name,type,mention_count,first_seen,last_seen)
      VALUES(?,?,1,?,?)
      ON CONFLICT(name,type) DO UPDATE SET mention_count=mention_count+1, last_seen=excluded.last_seen`)
      .run(e.name, e.type, at, at)
    const row = db.prepare('SELECT id FROM entities WHERE name=? AND type=?').get(e.name, e.type)
    if (!row) continue
    db.prepare('INSERT OR IGNORE INTO memory_entities(memory_id,entity_id,weight) VALUES(?,?,1)').run(memoryId, row.id)
  }
  return ents.length
}

/** 查询实体直接命中的记忆 + 1 跳（与命中记忆共享实体的其他记忆，权重 0.4） */
export function graphCandidates(db, query, { limit = 30 } = {}) {
  const qEnts = extractEntities(query).map((e) => e.name).filter((n) => !STOP_ENTITIES.has(n))
  const direct = new Set()
  if (qEnts.length) {
    const ph = qEnts.map(() => '?').join(',')
    const rows = db.prepare(`SELECT DISTINCT me.memory_id id FROM memory_entities me
      JOIN entities e ON e.id=me.entity_id WHERE e.name IN (${ph})`).all(...qEnts)
    for (const r of rows) direct.add(Number(r.id))
  }
  const hop = new Map()
  const seeds = [...direct].slice(0, 10)
  if (seeds.length) {
    const ph = seeds.map(() => '?').join(',')
    const rows = db.prepare(`SELECT me2.memory_id id, count(*) c FROM memory_entities me1
      JOIN memory_entities me2 ON me2.entity_id=me1.entity_id AND me2.memory_id<>me1.memory_id
      WHERE me1.memory_id IN (${ph}) GROUP BY me2.memory_id ORDER BY c DESC LIMIT ?`).all(...seeds, limit)
    for (const r of rows) if (!direct.has(Number(r.id))) hop.set(Number(r.id), Math.min(1, Number(r.c) / 3) * 0.4)
  }
  return { direct: [...direct], hop }
}
