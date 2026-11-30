import assert from 'node:assert'
import { mkdirSync, rmSync } from 'node:fs'
const DIR='/tmp/dy-hb-'+process.pid; process.env.DY_MEMORY_DIR=DIR; rmSync(DIR,{recursive:true,force:true}); mkdirSync(DIR,{recursive:true})
const {openDb}=await import('../lib/store/db.js'); const {ensureProjectSchema,upsertProject,addDecision,resolveProject}=await import('../lib/project/index.js')
const {insertMemory}=await import('../lib/store/memories.js'); const {handoffBrief}=await import('../lib/handoff/brief.js')
const {addPin}=await import('../lib/pins.js')
const out={ok:true,test:'handoff-brief'}
const {db}=openDb(DIR); ensureProjectSchema(db)
const WS='/sdcard/DSHA/工作区'
const rp=resolveProject(WS+'/项目A')
const pj=upsertProject(db,{root:rp.root,name:rp.name}).project
addDecision(db,{project:pj.id,title:'用 SQLite',choice:'文件库',reason:'轻量'})
await insertMemory(db,{kind:'todo',text:'补测试',scopeType:'owner',layer:'manual'})
try { db.prepare('update memories set project_id=? where id=(select max(id) from memories)').run(pj.id) } catch {}
await insertMemory(db,{kind:'relation',text:'主人把汐叫作「大傻鱼」，汐叫主人「样例主号」',scopeType:'owner',layer:'manual',importance:0.8})
addPin(db,'self','还有一条话头没接上',Date.now())
const owner=handoffBrief(db,{cwd:WS+'/项目A',isOwner:true,recent:[{role:'user',text:'这个问题怎么修'}]})
// S6-4（2026-11-26）：owner 只留话头 / 最近话题 / 关系一句；项目、决策、待办、标签都不再进房间
assert.ok(owner.text.startsWith('【交接简报】'),'保留简报外壳（autonomy/bridge 按此剥壳）')
assert.ok(owner.text.includes('【话头】'),'话头要带')
assert.ok(owner.text.includes('最近话题'),'最近话题要带')
assert.ok(owner.text.includes('最后没回'),'最后没回要带')
assert.ok(owner.text.includes('我们之间：')&&owner.text.includes('大傻鱼'),'关系一句要带')
assert.ok(!owner.text.includes(rp.name),'owner 不再带项目名')
assert.ok(!owner.text.includes('SQLite'),'owner 不再带决策')
assert.ok(!owner.text.includes('补测试'),'owner 不再带待办')
assert.ok(!owner.text.includes('标签：'),'owner 不再带标签摘要')
assert.equal(owner.sections.project,'')
assert.deepEqual(owner.sections.decisions,[])
assert.deepEqual(owner.sections.todos,[])
// 群：不泄漏项目/决策/待办，也不带主人关系
const grp=handoffBrief(db,{cwd:'/sdcard/DSHA/渠道/qq-群',isOwner:false,recent:[{role:'user',text:'群里问一句'}]})
assert.ok(!grp.text.includes(rp.name)&&!grp.text.includes('SQLite')&&!grp.text.includes('补测试'),'群不泄漏')
assert.ok(!grp.text.includes('大傻鱼'),'群不带主人关系')
assert.ok(grp.text.includes('最后没回'))
// 陌生人
const ext=handoffBrief(db,{cwd:'/root/qq-agent/QQ会话/私聊_123',isOwner:false,recent:[{role:'user',text:'你好'},{role:'assistant',text:'你好呀'}]})
assert.ok(!ext.text.includes('项目')&&!ext.text.includes('SQLite'))
assert.ok(!ext.text.includes('我们之间：')&&!ext.text.includes('大傻鱼'))
assert.ok(!ext.text.includes('最后没回'),'已回不算')
// 空 recent 的 owner：只剩话头/关系，不再有项目名
assert.equal(handoffBrief(db,{cwd:WS+'/项目A',isOwner:true,recent:[]}).text.includes(rp.name),false)
// 完全没可带的内容 → 空
const noHeader=handoffBrief(db,{cwd:'/unknown',recent:[]}); assert.equal(noHeader.text,'')
const long=handoffBrief(db,{cwd:WS+'/项目A',isOwner:true,recent:Array.from({length:50},(_,i)=>({role:'user',text:'很长的一句话'.repeat(20)+i})),maxChars:200})
assert.ok(long.text.length<=200,'截断')
console.log(JSON.stringify(out))
