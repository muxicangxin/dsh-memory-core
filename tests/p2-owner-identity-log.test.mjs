/**
 * P2 / RT-06 修 3：启动日志打一行「生效主人身份集」（留痕用）
 *
 * 目的：给主控合入后做「persona 的 owner.identities vs memory 的 person_id」一致性核对留锚点。
 * 一行同时包含：认了几条硬身份 / 配置里有几条名称类被拒（配了但没生效，不静默）。
 *
 * 单独一个文件：这里要真跑 `apply()`（会起定时器与锁），跑完直接 `process.exit(0)`，
 * 不和别的用例共享进程状态。库在 mkdtemp 临时目录，**不碰生产库**。
 */
import test from 'node:test'
import assert from 'node:assert'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('启动日志：一行写出生效主人身份集（硬身份 N / 拒名称 M）', async () => {
  const DIR = mkdtempSync(join(tmpdir(), 'dy-p2-log-'))
  process.env.DY_MEMORY_DIR = DIR

  const mod = await import('../lib/index.js')
  const handlers = {}
  const ctx = {
    get(n) {
      if (n === 'tools') return { register: () => {} }
      if (n === 'systemPrompt') return { context: () => () => {} }
      if (n === 'agents') return { list: () => [] }
      return undefined
    },
    provide() { return () => {} },
    on(evt, fn) { handlers[evt] = fn },
    logger: { info() {}, warn() {} },
  }
  mod.apply(ctx, {
    ownerQQ: '1000000001',
    ownerPrivateDir: '/root/qq-agent/QQ会话/私聊_1000000001',
    // 1 条硬身份（数字号）+ 1 条名称类（要被拒）→ person:owner + 号 = 硬身份 2，拒名称 1
    digest: { ownerPersonIds: ['person:contact:qq:9100000001', 'person:contact:qq:样例主号'] },
  })

  const logFile = join(DIR, 'logs', 'memory.log')
  assert.ok(existsSync(logFile), '启动应写日志文件：' + logFile)
  const text = readFileSync(logFile, 'utf8')
  const line = text.split('\n').find((l) => l.includes('摘要主人身份'))
  assert.ok(line, '启动日志里应有「摘要主人身份」一行，实际日志尾部：\n' + text.slice(-600))
  assert.ok(line.includes('[memory] 摘要主人身份 2 条'), '硬身份 = person:owner + 9100000001 = 2 条：' + line)
  assert.ok(line.includes('硬身份 2 / 拒名称 1'), '名称类要被拒且可见：' + line)
  assert.ok(line.includes('person:owner') && line.includes('person:contact:qq:9100000001'), '要列出生效的身份：' + line)
  assert.ok(!line.includes('样例主号'), '被拒的名称类不进「生效」清单（只在计数里体现）：' + line)
  process.exit(0)
})
