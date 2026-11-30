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

// 7. volatile 语义：config.projectGrants 是 { get() } 引用，外部改动即时可见。
{
  const listeners = []
  const commands = new Map()
  let stored = []
  const config = {
    projectGrants: { get: () => stored },
    showTaskGrant: { get: () => true },
    showProjectGrant: { get: () => true },
  }
  const ctx = {
    effect(fn) { const off = fn(); void off },
    on(_event, handler) { listeners.push(handler); return () => {} },
    commands: { register(def) { commands.set(def.name, def); return () => {} } },
    workingDirectory: { get: () => ROOT },
    fiber: { entry: 'entry-volatile' },
    get(key) {
      if (key !== 'configEditor') return undefined
      return { edit: async (_entry, change) => { stored = change({}, {}).projectGrants } }
    },
  }
  apply(ctx, config)
  const here = makeAgent('session-v')

  assert.equal((await run(commands, here, 'grants project exec')).kind, 'success')
  assert.equal(stored.length, 1, 'volatile write landed')
  assert.equal(await ask(listeners, here, 'exec'), 'allowed-once', 'volatile grant auto-answers')

  // 外部（用户在 cordis.patch.yml 里手改）写入的条目，不需要重新 apply 就能被读到。
  stored = [...stored, { root: ROOT, toolName: 'search', createdAt: '' }]
  assert.equal(await ask(listeners, here, 'search'), 'allowed-once', 'live volatile read')
}

// 8. 写锁超时：先退避重试，重试成功就不报错。
{
  const { ctx, listeners, commands, config } = makeVolatileCtx()
  apply(ctx, config)
  const here = makeAgent('session-retry')
  ctx.__fail = 1
  assert.equal((await run(commands, here, 'grants project pwsh')).kind, 'success', 'lock timeout retried')
  assert.equal(await ask(listeners, here, 'pwsh'), 'allowed-once', 'retried grant landed')
}

// 9. 写锁一直超时：必须如实报错，并且至少在当前会话内记下授权。
{
  const { ctx, listeners, commands, config } = makeVolatileCtx()
  apply(ctx, config)
  const here = makeAgent('session-fail')
  ctx.__fail = Infinity
  const result = await run(commands, here, 'grants project write')
  assert.equal(result.kind, 'error', 'persistent lock failure is reported, not hidden')
  assert.match(result.text, /Grant failed/)
  assert.match(result.text, /当前会话内临时记下/, 'fallback records a task grant')
  assert.equal(config.projectGrants.get().length, 0, 'nothing was persisted')
  assert.equal(await ask(listeners, here, 'write'), 'allowed-once', 'fallback grant works in this session')
  assert.equal(await ask(listeners, makeAgent('other-session'), 'write'), 'delegated', 'fallback stays session-scoped')
}

/** 带 volatile config 与可注入写锁失败的假 ctx。 */
function makeVolatileCtx() {
  const listeners = []
  const commands = new Map()
  const config = {
    projectGrants: { get: () => stored },
    showTaskGrant: { get: () => true },
    showProjectGrant: { get: () => true },
  }
  let stored = []
  const ctx = {
    __fail: 0,
    effect(fn) { const off = fn(); void off },
    on(_event, handler) { listeners.push(handler); return () => {} },
    commands: { register(def) { commands.set(def.name, def); return () => {} } },
    workingDirectory: { get: () => ROOT },
    fiber: { entry: 'entry-lock' },
    get(key) {
      if (key !== 'configEditor') return undefined
      return {
        edit: async (_entry, change) => {
          if (ctx.__fail > 0) {
            ctx.__fail -= 1
            throw new Error('atomic-write: timed out waiting for the writer lock at package.json.lock')
          }
          stored = change({}, {}).projectGrants
        },
      }
    },
  }
  return { ctx, listeners, commands, config }
}

// 10. 回归：记一条新授权绝不能冲掉已持久化的其它授权，即使 volatile 现读是空的。
{
  const existing = [
    { root: ROOT, toolName: 'write', createdAt: '' },
    { root: ROOT, toolName: 'plugin_manager', createdAt: '' },
  ]
  let stored = existing
  const config = {
    projectGrants: { get: () => [] },   // 故意模拟滞空的 volatile 引用
    showTaskGrant: { get: () => true },
    showProjectGrant: { get: () => true },
  }
  const listeners = []
  const commands = new Map()
  // entry.options.config 跟着持久层走，这才是真实的 entry 行为。
  const entry = { options: { get config() { return { projectGrants: stored } } } }
  const ctx = {
    effect(fn) { const off = fn(); void off },
    on(_event, handler) { listeners.push(handler); return () => {} },
    commands: { register(def) { commands.set(def.name, def); return () => {} } },
    workingDirectory: { get: () => ROOT },
    fiber: { entry },
    get(key) {
      if (key !== 'configEditor') return undefined
      return {
        // configEditor 在锁内把这一行真正生效的 config 交给 change(current, inherited)。
        edit: async (_entry, change) => { stored = change({ projectGrants: stored }, {}).projectGrants },
      }
    },
  }
  apply(ctx, config)
  const here = makeAgent('session-merge')

  assert.equal((await run(commands, here, 'grants project exec')).kind, 'success')
  assert.equal(stored.length, 3, 'existing persisted grants survive a new grant')
  assert.deepEqual(stored.map(item => item.toolName), ['write', 'plugin_manager', 'exec'])

  // 撤销也只该拿掉那一条，其余保持原样。
  assert.equal((await run(commands, here, 'grants revoke project plugin_manager')).kind, 'success')
  assert.deepEqual(stored.map(item => item.toolName), ['write', 'exec'], 'revoke removes exactly one')

  // 现读滞空时，监听器要能退回 entry 的原始 config 层，否则刚记下的授权不认。
  assert.equal(await ask(listeners, here, 'exec'), 'allowed-once', 'fallback read keeps grants live')
  assert.equal(await ask(listeners, here, 'plugin_manager'), 'delegated', 'revoked grant stops auto-answering')
}

console.log('smoke OK')
