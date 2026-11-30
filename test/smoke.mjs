/**
 * 离线冒烟测试：用一个假 ctx 驱动 Host 半区，验证授权记账与 /grants 语法。
 * 运行：node test/smoke.mjs
 * 这不是 DSH 集成测试——它只验证本插件自己的逻辑。
 */
import assert from 'node:assert/strict'
import { apply } from '../index.js'

const ROOT = 'G:\\proj\\demo'

function makeCtx() {
  const listeners = []
  const commands = new Map()
  const config = { projectGrants: [] }
  const disposers = []
  const ctx = {
    effect(fn) { const off = fn(); if (typeof off === 'function') disposers.push(off) },
    on(_event, handler) { listeners.push(handler); return () => { listeners.splice(listeners.indexOf(handler), 1) } },
    commands: { register(def) { commands.set(def.name, def); return () => commands.delete(def.name) } },
    workingDirectory: { get: () => ROOT },
    fiber: { entry: 'approval-grants' },
    get(key) {
      if (key !== 'configEditor') return undefined
      return { edit: async (_entry, mutate) => { config.projectGrants = mutate(config).projectGrants } }
    },
  }
  return { ctx, listeners, commands, config, disposers }
}

function makeAgent(sessionId) {
  return { session: { id: sessionId } }
}

async function ask(listeners, agent, toolName) {
  let delegated = 'delegated'
  for (const listener of listeners) {
    const outcome = await listener.call({ agent }, { agent, toolName }, async () => delegated)
    if (outcome !== delegated) return outcome
  }
  return delegated
}

async function run(commands, agent, rawInput) {
  // DSH 把命令名之后的剩余部分作为 rawInput，这里模拟同样的切分。
  const raw = String(rawInput).replace(/^\/?grants\s*/, '')
  return commands.get('grants').handler({ agent, rawInput: raw })
}

const { ctx, listeners, commands, config, disposers } = makeCtx()
apply(ctx, config)

const agent = makeAgent('session-1')
const child = makeAgent('session-2')

// 1. 没有任何授权时，审批必须委托给后续 answerer（内置 UI）。
assert.equal(await ask(listeners, agent, 'pwsh'), 'delegated', 'no grant must delegate')

// 2. 任务级授权：本会话生效，别的会话不生效。
assert.equal((await run(commands, agent, 'grants task pwsh')).kind, 'success')
assert.equal(await ask(listeners, agent, 'pwsh'), 'allowed-once', 'task grant must auto-answer')
assert.equal(await ask(listeners, agent, 'read'), 'delegated', 'other tools unaffected')
assert.equal(await ask(listeners, child, 'pwsh'), 'delegated', 'child session has its own grants')

// 3. 项目级授权：持久化到 config，并对另一个会话生效。
assert.equal((await run(commands, agent, 'grants project write')).kind, 'success')
assert.equal(config.projectGrants.length, 1, 'grant persisted into plugin config')
assert.equal(config.projectGrants[0].toolName, 'write')
assert.equal(await ask(listeners, child, 'write'), 'allowed-once', 'project grant spans sessions')

// 4. 语法与错误路径。
assert.equal((await run(commands, agent, 'grants project')).kind, 'error', 'missing tool name')
assert.equal((await run(commands, agent, 'grants nope pwsh')).kind, 'error', 'unknown scope')
assert.equal((await run(commands, agent, 'grants revoke project write')).kind, 'success')
assert.equal(config.projectGrants.length, 0, 'revoke persisted')
assert.equal(await ask(listeners, child, 'write'), 'delegated', 'revoked grant stops auto-answering')
assert.equal((await run(commands, agent, 'grants revoke task pwsh')).kind, 'success')
assert.equal(await ask(listeners, agent, 'pwsh'), 'delegated', 'task revoke works')

// 5. list / clear。
await run(commands, agent, 'grants task read')
const listed = await run(commands, agent, 'grants')
assert.match(listed.text, /task     read/)
assert.equal((await run(commands, agent, 'grants clear')).kind, 'success')
assert.equal(await ask(listeners, agent, 'read'), 'delegated', 'clear removes task grants')

// 6. 卸载后不再自动应答。
for (const off of disposers) off()
assert.equal(await ask(listeners, agent, 'pwsh'), 'delegated', 'unload removes the answerer')

console.log('smoke OK')
