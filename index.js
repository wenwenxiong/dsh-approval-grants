/**
 * dsh-approval-grants — Host 半区。
 *
 * 目标：内置权限审批只有「拒绝 / 允许 1 次」两个答案。本插件补上两个更长期的答案：
 *   - 本任务允许：当前会话内，同名工具的后续审批自动放行（内存态，会话结束即失效）。
 *   - 本项目允许：同一工作目录（项目）下、跨会话持久生效，写进本插件自己的 config。
 *
 * 机制（全部来自已安装的 dsh 包源码与 docs/subsystems/approval.md）：
 *   1. `approval/request` 是 waterfall 事件。监听器返回一个 outcome 即认领这次审批，
 *      调用 `next()` 则交给后续监听器（内置的浏览器 answerer 就在后面）。
 *   2. `ApprovalOutcome` 是封闭词表：`allowed-once | rejected | cancelled | unavailable`。
 *      没有 `allow-always`，也没有内置的授权存储。所以「更长期」只能由插件自己记账：
 *      本次仍回答 `allowed-once`，同时记下授权，让**下一次**审批被自动回答。
 *   3. 审批请求不携带工具参数（只有 toolName / callId / reason），所以 v1 的匹配键
 *      就是工具名本身；参数级规则见 README 的 v2 路线。
 *
 * @module dsh-approval-grants
 */

import z from '@deepseek-ai/schemastery'

/** 缺少任一服务时，本插件在整个 profile 中保持不激活，而不是抛错。 */
export const inject = ['approval', 'commands', 'workingDirectory']

/**
 * 可编辑的设置字段（Settings → 审批授权 面板就是这两条开关）。
 *
 * `.volatile()` 让改动即时生效：Host 走 volatile HMR，不会重启本插件，
 * 也不会打断正在进行的审批。`projectGrants` 也声明成 volatile——这不是为了进表单
 * （普通字段才进表单，volatile 数组不会出现在配置页），而是为了**写它不重启插件**：
 * 重启会清空内存里的「本任务允许」记录，也会把 profile 的写入锁按住更久。
 */
export const Config = z.object({
  showTaskGrant: z.boolean().default(true).volatile(),
  showProjectGrant: z.boolean().default(true).volatile(),
  projectGrants: z.array(z.object({
    root: z.string().min(1),
    toolName: z.string().min(1),
    createdAt: z.string().default(''),
  })).default([]).volatile(),
})

/** 持久授权写进本插件自己的 config 字段；用户在 cordis.patch.yml 里可直接查看和编辑。 */
const GRANT_FIELD = 'projectGrants'

/** 归一化项目根：去掉尾部分隔符。Windows 下路径大小写不敏感，比较时统一小写。 */
function normalizeRoot(value) {
  if (typeof value !== 'string' || value.length === 0) return undefined
  const trimmed = value.replace(/[\\/]+$/, '')
  return trimmed.length === 0 ? undefined : trimmed
}

function sameRoot(left, right) {
  if (left === undefined || right === undefined) return false
  return left.toLowerCase() === right.toLowerCase()
}

/** 读取持久授权：volatile 字段走 `.get()`，并容忍畸形条目而不是让插件启动失败。 */
function readProjectGrants(config) {
  let raw = config && config[GRANT_FIELD]
  if (raw !== null && typeof raw === 'object' && typeof raw.get === 'function') raw = raw.get()
  if (!Array.isArray(raw)) return []
  const grants = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue
    const root = normalizeRoot(item.root)
    const toolName = typeof item.toolName === 'string' ? item.toolName.trim() : ''
    if (root === undefined || toolName.length === 0) continue
    grants.push({ root, toolName, createdAt: typeof item.createdAt === 'string' ? item.createdAt : '' })
  }
  return grants
}

/**
 * 注册一次「本任务允许」。作用域是发起这次审批的那个 Agent 的 Session。
 * 注意：子 Agent 有自己的 Session，因此它需要自己的授权——这是有意的边界。
 */
function addTaskGrant(taskGrants, sessionId, toolName) {
  let tools = taskGrants.get(sessionId)
  if (tools === undefined) {
    tools = new Set()
    taskGrants.set(sessionId, tools)
  }
  tools.add(toolName)
}

const USAGE = 'Usage: /grants [list] | /grants <task|project> <toolName> | /grants revoke <task|project> <toolName> | /grants clear'

const SCOPES = new Set(['task', 'project'])

/**
 * 解析 `/grants` 的命令行。命令自己拥有语法：
 *   /grants
 *   /grants list
 *   /grants clear
 *   /grants <task|project> <toolName>
 *   /grants grant <task|project> <toolName>
 *   /grants revoke <task|project> <toolName>
 */
function parseArgs(rawInput) {
  const tokens = String(rawInput ?? '').trim().split(/\s+/).filter(token => token.length > 0)
  const first = (tokens[0] ?? 'list').toLowerCase()
  if (first === 'list' || first === 'clear') return { action: first, scope: '', toolName: '', usage: USAGE }
  if (first === 'revoke' || first === 'grant') {
    return { action: first, scope: (tokens[1] ?? '').toLowerCase(), toolName: (tokens[2] ?? '').trim(), usage: USAGE }
  }
  if (SCOPES.has(first)) {
    return { action: 'grant', scope: first, toolName: (tokens[1] ?? '').trim(), usage: USAGE }
  }
  return { action: 'unknown', scope: '', toolName: '', usage: USAGE }
}

/**
 * @param ctx - Host context.
 * @param config - 本插件行的 config。
 */
export function apply(ctx, config) {
  /** 会话级授权：sessionId -> Set<toolName>。 */
  const taskGrants = new Map()

  /**
   * 每次都现读：`projectGrants` 是 volatile 字段，改动即时可见。
   * volatile 引用偶尔滞后（例如刚写完、快照尚未发布）时，退回读这一行真正生效的原始 config 层，
   * 避免「刚记下的授权下一秒就不认」。
   */
  const projectGrants = () => {
    const live = readProjectGrants(config)
    if (live.length > 0) return live
    const entry = ctx.fiber.entry
    return readProjectGrants(entry && entry.options && entry.options.config)
  }

  // ---- 1. 自动应答：命中已有授权就不再打扰用户 ------------------------------
  // prepend 保证我们在内置浏览器 answerer 之前拿到这次审批。
  ctx.effect(() => {
    const off = ctx.on('approval/request', function (request, next) {
      const toolName = typeof request.toolName === 'string' ? request.toolName.trim() : ''
      if (toolName.length === 0) return next()

      const session = request.agent && request.agent.session
      const sessionId = session === undefined || session === null ? undefined : session.id

      if (sessionId !== undefined) {
        const tools = taskGrants.get(sessionId)
        if (tools !== undefined && tools.has(toolName)) return 'allowed-once'
      }

      const grants = projectGrants()
      if (grants.length > 0 && session !== undefined && session !== null) {
        let root
        try {
          root = normalizeRoot(ctx.workingDirectory.get(session))
        } catch {
          root = undefined
        }
        for (const grant of grants) {
          if (grant.toolName === toolName && sameRoot(grant.root, root)) return 'allowed-once'
        }
      }

      return next()
    }, { prepend: true })
    return () => { if (typeof off === 'function') off() }
  }, 'approval-grants: answerer')

  // ---- 2. 持久化：写自己的 config 行，绝不改用户的 cordis.patch.yml ---------
  // configEditor 在 profile 的 package.json 锁内还要跑一次全 profile reconcile，
  // 而 atomic-write 的默认等待只有 2 秒；并发写（连点、别的插件也在写 profile）会超时。
  // 所以这里：本插件自己的写一律排队，超时再退避重试。
  let writeChain = Promise.resolve()

  function serialize(task) {
    const next = writeChain.then(task, task)
    writeChain = next.then(() => undefined, () => undefined)
    return next
  }

  function isLockTimeout(error) {
    const message = error instanceof Error ? error.message : String(error)
    return message.includes('timed out waiting for the writer lock')
  }

  function sleep(ms) {
    return new Promise((resolve) => { setTimeout(resolve, ms) })
  }

  /** 从若干候选层里挑出第一个非空的授权列表，作为读-改-写的基准。 */
  function pickGrants(...candidates) {
    for (const candidate of candidates) {
      const grants = readProjectGrants({ [GRANT_FIELD]: candidate })
      if (grants.length > 0) return grants
    }
    return []
  }

  /**
   * 读-改-写：基准取自 `configEditor` 在锁内给出的 `current`（这一行真正生效的 config 层），
   * 而不是先在外面现读、再整条覆盖。后者在现读为空的那一刻会把已保存的授权全部冲掉——
   * 这是 v0.5 的一个真实 bug：记一条新授权会顺手删掉同项目下已有的其它授权。
   * @param mutate - 由已持久化的授权列表推导下一份完整列表。
   * @returns 实际写入的列表。
   */
  async function persistProjectGrants(mutate) {
    const editor = ctx.get('configEditor')
    if (editor === undefined) {
      throw new Error('当前 profile 不支持保存插件配置，无法持久「本项目允许」。')
    }
    let lastError
    for (let attempt = 0; attempt < 4; attempt += 1) {
      let written
      try {
        // 每次重试都重新取 entry：reconcile 期间行对象可能被替换。
        const entry = ctx.fiber.entry
        if (entry === undefined) throw new Error('Configuration entry is no longer available')
        await serialize(() => editor.edit(entry, (current, inherited) => {
          const base = pickGrants(current && current[GRANT_FIELD], inherited && inherited[GRANT_FIELD])
          written = mutate(base)
          return { ...current, [GRANT_FIELD]: written }
        }))
        return written
      } catch (error) {
        lastError = error
        if (!isLockTimeout(error) && !String(error instanceof Error ? error.message : error).includes('no longer available')) break
        await sleep(500 * (attempt + 1))
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError))
  }

  // ---- 3. 命令：/grants 的语法与结果文本 ------------------------------------
  async function handleGrants(invocation) {
    const { action, scope, toolName, usage } = parseArgs(invocation.rawInput)
    const session = invocation.agent.session
    const sessionId = session.id

    if (action === 'unknown') return { kind: 'error', text: usage }

    if (action === 'list') {
      const root = safeRoot(ctx, session)
      const projectLines = projectGrants()
        .filter(grant => sameRoot(grant.root, root))
        .map(grant => `project  ${grant.toolName}  (${grant.root})`)
      const taskLines = [...(taskGrants.get(sessionId) ?? [])].map(name => `task     ${name}`)
      const body = [...projectLines, ...taskLines]
      return {
        kind: 'success',
        text: body.length === 0 ? `No approval grants. ${usage}` : `Grants for this session:\n${body.join('\n')}`,
      }
    }

    if (action === 'clear') {
      taskGrants.delete(sessionId)
      return { kind: 'success', text: 'Task-scoped grants cleared for this session.' }
    }

    if (!SCOPES.has(scope) || toolName.length === 0) return { kind: 'error', text: usage }

    if (action === 'revoke') {
      if (scope === 'task') {
        const tools = taskGrants.get(sessionId)
        if (tools === undefined || !tools.delete(toolName)) return { kind: 'error', text: `No task grant for "${toolName}".` }
        return { kind: 'success', text: `Revoked the task grant for "${toolName}".` }
      }
      const root = safeRoot(ctx, session)
      if (root === undefined) return { kind: 'error', text: 'Cannot resolve this session working directory.' }
      const grants = projectGrants()
      const index = grants.findIndex(grant => grant.toolName === toolName && sameRoot(grant.root, root))
      if (index < 0) return { kind: 'error', text: `No project grant for "${toolName}".` }
      let removed = 0
      try {
        await persistProjectGrants((base) => {
          const next = base.filter(grant => !(grant.toolName === toolName && sameRoot(grant.root, root)))
          removed = base.length - next.length
          return next
        })
      } catch (error) {
        return { kind: 'error', text: `Revoke failed: ${error instanceof Error ? error.message : String(error)}` }
      }
      if (removed === 0) return { kind: 'error', text: `No project grant for "${toolName}".` }
      return { kind: 'success', text: `Revoked the project grant for "${toolName}" in ${root}.` }
    }

    // action === 'grant'：`/grants task <tool>`、`/grants project <tool>`、`/grants grant <scope> <tool>` 都走到这里。
    if (scope === 'task') {
      addTaskGrant(taskGrants, sessionId, toolName)
      return { kind: 'success', text: `Allowed: "${toolName}" approvals in this session will be answered automatically.` }
    }

    const root = safeRoot(ctx, session)
    if (root === undefined) return { kind: 'error', text: 'Cannot resolve this session working directory.' }
    const matches = (list) => list.some(item => item.toolName === toolName && sameRoot(item.root, root))
    if (matches(projectGrants())) {
      return { kind: 'success', text: `Already granted: "${toolName}" in ${root}.` }
    }
    const grant = { root, toolName, createdAt: new Date().toISOString() }
    try {
      const written = await persistProjectGrants((base) => matches(base) ? base : [...base, grant])
      // 写完了却读不到，说明这一层被更高的配置层盖住了；如实报，不要假装成功。
      if (!matches(written)) throw new Error('写入后这一行没有带上这条授权（可能被更高的配置层覆盖）')
    } catch (error) {
      // 兜底：点了按钮却什么都没记下是最糟的体验。至少在当前会话内生效，并如实说明。
      addTaskGrant(taskGrants, sessionId, toolName)
      return {
        kind: 'error',
        text: `Grant failed: ${error instanceof Error ? error.message : String(error)}. `
          + `已在当前会话内临时记下 "${toolName}"（插件重启后失效），未写入项目级持久授权。`,
      }
    }
    return { kind: 'success', text: `Allowed: "${toolName}" approvals in ${root} will be answered automatically.` }
  }

  ctx.effect(() => {
    const off = ctx.commands.register({
      name: 'grants',
      description: 'List or change approval grants for this task or project',
      input: { hint: '<task|project> <toolName>' },
      handler: handleGrants,
    })
    return () => { if (typeof off === 'function') off() }
  }, 'approval-grants: /grants command')
}

/** 读取会话当前工作目录，失败时返回 undefined（调用方按「无授权」处理）。 */
function safeRoot(ctx, session) {
  try {
    return normalizeRoot(ctx.workingDirectory.get(session))
  } catch {
    return undefined
  }
}
