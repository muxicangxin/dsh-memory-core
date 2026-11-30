/**
 * AUDIT-01 A7 回归：锁文件 release 归属校验、拿不到锁不挂载、心跳。
 * 隔离 DY_MEMORY_DIR，不碰生产库。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'

const DIR = mkdtempSync(join(tmpdir(), 'dy-audit-lock-'))
process.env.DY_MEMORY_DIR = DIR

const { acquireLock } = await import('../lib/adapter/fs.js')

/** 起一个真实存活子进程当「另一个实例」，返回 { pid, stop() } */
async function liveHolder() {
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], { stdio: 'ignore' })
  child.unref()
  if (!child.pid) await new Promise((resolve) => child.once('spawn', resolve))
  return { pid: child.pid, stop: () => { try { child.kill('SIGKILL') } catch {} } }
}

test('A7 release 只删自己的锁：别人 pid 的锁不能删，自己的能删', () => {
  const d = mkdtempSync(join(tmpdir(), 'lock-own-'))
  const lock = acquireLock(d)
  assert.ok(lock, '空目录应能拿到锁')
  writeFileSync(join(d, '.lock'), JSON.stringify({ pid: 1 }))
  lock.release()
  assert.equal(existsSync(join(d, '.lock')), true, '别的进程持锁时 release 不得 unlink')
  writeFileSync(join(d, '.lock'), JSON.stringify({ pid: process.pid }))
  lock.release()
  assert.equal(existsSync(join(d, '.lock')), false, '自己的锁要删掉')
})

test('A7 拿不到锁 → 跳过挂载（不注册任何工具），别人的锁原样保留', async () => {
  // 不能写死 pid 1：容器里 /proc/1 不可见，acquireLock 会判成「持有者已死」回收（那是正确行为）。
  const holder = await liveHolder()
  try {
    writeFileSync(join(DIR, '.lock'), JSON.stringify({ pid: holder.pid, at: Date.now() }))
    assert.ok(existsSync(`/proc/${holder.pid}`), '子进程必须可见，否则测的是「陈旧锁回收」')
    const tools = {}
    const ctx = {
      get(n) {
        if (n === 'tools') return { register: (d) => { tools[d.name] = d } }
        if (n === 'systemPrompt') return { context: () => () => '' }
        if (n === 'agents') return { list: () => [] }
        return undefined
      },
      on() {}, provide() { return () => {} }, logger: { info() {}, warn() {} },
    }
    const mod = await import('../lib/index.js')
    mod.apply(ctx, { ownerQQ: '1000000001', ownerPrivateDir: '/root/qq-agent/QQ会话/私聊_1000000001' })
    assert.equal(Object.keys(tools).length, 0, `没锁不应挂载任何工具，实际 ${Object.keys(tools).join(',')}`)
    // apply 内部日志走 DATA_DIR/logs/memory.log（不是 ctx.logger）
    const logFile = join(DIR, 'logs', 'memory.log')
    assert.ok(existsSync(logFile) && readFileSync(logFile, 'utf8').includes('持锁'), '应记录跳过挂载')
    assert.equal(JSON.parse(readFileSync(join(DIR, '.lock'), 'utf8')).pid, holder.pid, '别人的锁必须原样保留')
  } finally { holder.stop() }
})

test('A7 心跳会刷新锁文件时间戳（beat 可调用且不改 pid）', () => {
  const d = mkdtempSync(join(tmpdir(), 'lock-beat-'))
  const lock = acquireLock(d)
  assert.ok(lock)
  const before = JSON.parse(readFileSync(join(d, '.lock'), 'utf8'))
  lock.beat()
  const after = JSON.parse(readFileSync(join(d, '.lock'), 'utf8'))
  assert.equal(Number(after.pid), process.pid)
  assert.ok(Number(after.at) >= Number(before.at))
})
