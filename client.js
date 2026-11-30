/**
 * dsh-approval-grants — Client 半区（浏览器）。
 *
 * 两块界面：
 *
 * 1. 审批卡片。内置审批面板（dsh-client-ui-approval）只给共享卡片传 onReject / onAllow，
 *    所以用户只看到「拒绝 / 允许 1 次」。这里用 priority 更小的 `conversation.composer`
 *    接管抢在它（priority 1）前面，**内联渲染一张自己的卡片**（markup、CSS 变量与键盘行为
 *    照宿主卡片复刻，类名全部 `dshag-` 前缀），四个答案排在同一个动作行：
 *
 *      拒绝 ｜ 允许 1 次 ｜ 本任务允许 ｜ 本项目允许
 *
 *    后两个按钮受 Settings → 审批授权 的两个开关控制，关掉就不渲染。
 *
 * 2. Settings → 审批授权 分区。两个开关直接读写本插件 Host 行的 volatile Config 字段，
 *    走 `ctx.configForms` 的共享镜像（带 revision 乐观锁与 Host 校验），不自己实现传输。
 *    分区只在 Host 真的提供这个 namespace 时注册（`configForms.whileServed`）。
 *
 * 为什么不复用宿主卡片 Factory：`registerFactory` 只接受属于 `SlotFactoryMap` 的公开名字，
 * 自定义名字注册/渲染会抛错；而共享卡片只留了一个 `onAlways`（三个动作上限），装不下四个答案。
 * 代价是不再渲染 `conversation.approval.detail` 子槽（工具命令详情）；审批理由本身仍在卡片正文里。
 *
 * 词表约束：审批 outcome 只有 allowed-once / rejected。两个新按钮的做法是
 * 「先按 allowed-once 放行本次调用，再请 Host 记下授权」——下一次审批由 Host 侧监听器自动回答。
 * 记录走 `/grants` 会话命令（user-actions.md 的「一个操作、两个调用方」路径）。
 *
 * 兜底原则：我们抢占了内置面板的位置，所以卡片组件一旦抛错，用户就看不到任何审批 UI，
 * 审批会 fail-closed。因此 hooks 一律在可能抛错的代码之前调用；`configForms` 取不到时
 * 退回到「两个按钮都显示」，设置分区则干脆不注册。
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-approval-grants',
  factory(require) {
    const React = require('react')
    const { useEffect, useRef, useState } = React
    const h = React.createElement

    const NS = 'approval-grants'

    const COPY = {
      en: {
        waiting: 'Waiting for approval',
        'detail.aria': 'Approval detail',
        escalation: 'Approve {toolName}?',
        reject: 'Reject',
        allowOnce: 'Allow once',
        grantTask: 'Allow for this task',
        grantProject: 'Allow for this project',
        scopeHint: 'The two lasting answers approve this call first, then remember it.',
        granted: 'Grant saved. Revoke with /grants revoke <task|project> <toolName>.',
        grantFailed: 'This call was allowed, but the grant was not saved: ',
        nav: 'Approval grants',
        pageTitle: 'Approval grants',
        pageDescription: 'Choose which lasting answers the approval card offers. Existing grants keep working; manage them with /grants.',
        showTaskGrant: 'Show “Allow for this task”',
        showTaskGrantHelp: 'Remembers the choice for the current session only, and forgets it when the session ends.',
        showProjectGrant: 'Show “Allow for this project”',
        showProjectGrantHelp: 'Remembers the choice for every session sharing this working directory. Saved in the plugin configuration.',
        saved: 'Saved.',
        saveFailed: 'The Host did not accept this change.',
        loading: 'Reading the Host configuration…',
        unavailable: 'This plugin is not loaded, so its settings cannot be edited here.',
        readOnly: 'This deployment stores settings read-only.',
      },
      zh: {
        waiting: '等待审批',
        'detail.aria': '审批详情',
        escalation: '批准 {toolName}？',
        reject: '拒绝',
        allowOnce: '允许 1 次',
        grantTask: '本任务允许',
        grantProject: '本项目允许',
        scopeHint: '后两个答案会先放行本次调用，再把授权记下来。',
        granted: '已记录授权。可用 /grants revoke <task|project> <工具名> 撤销。',
        grantFailed: '本次已放行，但授权未能保存：',
        nav: '审批授权',
        pageTitle: '审批授权',
        pageDescription: '决定审批卡片提供哪两个长期答案。已有授权继续生效，管理它们请用 /grants。',
        showTaskGrant: '显示「本任务允许」',
        showTaskGrantHelp: '只在当前会话内记住，会话结束即失效。',
        showProjectGrant: '显示「本项目允许」',
        showProjectGrantHelp: '对同一工作目录下的所有会话生效，写进插件配置。',
        saved: '已保存。',
        saveFailed: 'Host 未接受这次修改。',
        loading: '正在读取 Host 配置…',
        unavailable: '本插件未加载，无法在这里修改设置。',
        readOnly: '当前部署的设置为只读。',
      },
    }

    /** 宿主审批卡片与设置页的 markup/CSS 复刻；类名用自己的前缀，只引用主题变量并带兜底值。 */
    const STYLE = `
.dshag-root { display: flex; flex-direction: column; align-items: center; padding: 8px calc(var(--dsh-composer-side-clearance, 0px) + 16px) 12px; }
.dshag-card {
  overflow: hidden; width: 100%; max-width: var(--dsh-chat-content-width, 760px);
  border: 1px solid var(--dsw-alias-state-warn-secondary, rgba(200,150,60,.5));
  border-radius: var(--dsw-radius-xl, 12px);
  background: var(--dsw-specific-input-major, rgba(128,128,128,.08));
  box-shadow: var(--dsw-shadow-lv2, 0 6px 24px rgba(0,0,0,.18));
}
.dshag-strip {
  display: flex; align-items: center; gap: 8px; padding: 10px 16px;
  background: var(--dsw-alias-state-warn-tertiary, rgba(200,150,60,.14));
  color: var(--dsw-alias-state-warn-primary, #b8860b);
  font-size: 13px; line-height: 18px;
}
.dshag-dot { width: 8px; height: 8px; flex-shrink: 0; border-radius: 50%; background: currentColor; }
.dshag-body {
  display: flex; flex-direction: column; gap: 6px; box-sizing: border-box;
  max-height: var(--dsh-composer-text-max-height, 260px); overflow-y: auto; padding: 12px 16px 0;
}
.dshag-headline { color: var(--dsw-alias-label-primary, inherit); font-size: 15px; font-weight: 500; line-height: 24px; }
.dshag-hint { color: var(--dsw-alias-label-tertiary, rgba(128,128,128,.9)); font-size: 12px; line-height: 18px; }
.dshag-note { color: var(--dsw-alias-label-secondary, rgba(128,128,128,.9)); font-size: 13px; line-height: 20px; }
.dshag-actionRow { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; padding: 14px 16px; }
.dshag-btn {
  font: inherit; font-size: 13px; line-height: 20px; padding: 6px 14px;
  border-radius: var(--dsw-radius-m, 8px);
  border: 1px solid var(--dsw-alias-border-l3, rgba(128,128,128,.35));
  background: transparent; color: var(--dsw-alias-label-primary, inherit); cursor: pointer;
}
.dshag-btn:disabled { opacity: .5; cursor: default; }
@media (hover: hover) {
  .dshag-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.1)); }
  .dshag-reject:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover-danger, rgba(236,19,19,.08));
    color: var(--dsw-alias-state-error-primary, #d33);
    border-color: transparent;
  }
}
.dshag-primary {
  border-color: transparent;
  background: var(--dsw-alias-button-primary-fill, #247bbf);
  color: var(--dsw-alias-label-primary-foreground, #fff);
}
@media (hover: hover) {
  .dshag-primary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover, #1a5f96); }
}
.dshag-page { display: flex; flex-direction: column; gap: 14px; padding: 4px 2px 18px; }
.dshag-pageTitle { color: var(--dsw-alias-label-primary, inherit); font-size: 17px; font-weight: 600; line-height: 24px; }
.dshag-pageDesc { color: var(--dsw-alias-label-secondary, rgba(128,128,128,.9)); font-size: 13px; line-height: 20px; margin: 0; }
.dshag-field {
  display: flex; align-items: flex-start; gap: 12px; padding: 12px 14px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.25));
  border-radius: var(--dsw-radius-l, 10px);
  background: var(--dsw-specific-input-major, rgba(128,128,128,.06));
}
.dshag-fieldText { display: flex; flex-direction: column; gap: 4px; flex: 1 1 auto; }
.dshag-fieldLabel { color: var(--dsw-alias-label-primary, inherit); font-size: 14px; line-height: 20px; }
.dshag-fieldHelp { color: var(--dsw-alias-label-tertiary, rgba(128,128,128,.9)); font-size: 12px; line-height: 18px; }
.dshag-check { width: 18px; height: 18px; margin: 2px 0 0; accent-color: var(--dsw-alias-button-primary-fill, #247bbf); cursor: pointer; }
.dshag-check:disabled { cursor: default; opacity: .5; }
`

    /**
     * @param ctx - Client root context.
     */
    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, COPY), 'approval-grants: dictionaries')
      const t = ctx.locale.bind(NS)

      // `configForms` 是可选服务：取不到就退回「两个按钮都显示、不注册设置分区」，
      // 绝不因为设置面板而让整个客户端插件失活。
      let configForms
      try {
        configForms = typeof ctx.get === 'function' ? ctx.get('configForms') : undefined
      } catch {
        configForms = undefined
      }
      const form = configForms && typeof configForms.get === 'function'
        ? safeCall(() => configForms.get(NS))
        : undefined

      function safeCall(run) {
        try { return run() } catch { return undefined }
      }

      function snapshot() {
        return form === undefined ? undefined : safeCall(() => form.getSnapshot())
      }

      /** 订阅同一个 Host 镜像：卡片和设置页看到的永远是同一份值。 */
      function useFlags() {
        const [snap, setSnap] = useState(() => snapshot())
        useEffect(() => {
          if (form === undefined || typeof form.subscribe !== 'function') return undefined
          const off = safeCall(() => form.subscribe(() => { setSnap(snapshot()) }))
          return () => { if (typeof off === 'function') off() }
        }, [])
        const value = snap !== undefined && snap.status === 'ready' ? snap.value : undefined
        return {
          snap,
          task: value === undefined || value.showTaskGrant !== false,
          project: value === undefined || value.showProjectGrant !== false,
        }
      }

      /** 通过会话命令请 Host 记下授权；命令自己负责语法与持久化。 */
      async function runGrantCommand(sessionId, line) {
        const result = await ctx.sessions.using(sessionId, { source: NS }, (reference) =>
          reference.binding.session.command(line))
        if (!result.ok) return { ok: false, text: 'command transport failed' }
        if (result.value && result.value.matched === false) return { ok: false, text: 'unknown command' }
        return { ok: true }
      }

      /**
       * 审批卡片：四个答案，后两个受设置开关控制。
       * @param props - composer 取提供的 `matched`（PendingApproval）与标准 Slot props。
       */
      function GrantPanel(props) {
        const approval = props.matched
        // hooks 必须在任何可能抛错的代码之前，保证降级时 hook 顺序稳定。
        const [answered, setAnswered] = useState(false)
        const [note, setNote] = useState('')
        const flags = useFlags()
        const waiting = useRef(false)
        const active = useRef(true)
        const composing = useRef(false)
        const compositionEnded = useRef(false)
        useEffect(() => {
          active.current = true
          return () => { active.current = false }
        }, [])

        const canAnswer = () => {
          try { return approval.answerable } catch { return false }
        }

        const answer = (send) => {
          if (waiting.current || !canAnswer()) return
          waiting.current = true
          setAnswered(true)
          Promise.resolve()
            .then(send)
            .catch((error) => {
              setNote(`${t('grantFailed')}${error instanceof Error ? error.message : String(error)}`)
              if (!active.current || !canAnswer()) return
              waiting.current = false
              setAnswered(false)
            })
        }

        const grant = (scope) => answer(async () => {
          await approval.answer('allowed-once')
          const result = await runGrantCommand(approval.sessionId, `/grants ${scope} ${approval.toolName}`)
          if (!result.ok) throw new Error(result.text)
          setNote(t('granted'))
        })

        // 键盘行为照宿主卡片：Enter = 允许 1 次，Esc = 拒绝，含输入法与修饰键守卫。
        const keydown = (event) => {
          const element = event.target
          if (event.defaultPrevented || !event.currentTarget.contains(document.activeElement)
            || element.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]') !== null) return
          if (event.key !== 'Enter' && event.key !== 'Escape') return
          if (event.key === 'Enter' && element.closest('button, a[href], [role="button"]') !== null) return
          if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
          event.preventDefault()
          event.stopPropagation()
          if (event.repeat || composing.current || compositionEnded.current
            || (event.nativeEvent && event.nativeEvent.isComposing) || event.keyCode === 229) return
          answer(() => approval.answer(event.key === 'Enter' ? 'allowed-once' : 'rejected'))
        }

        let title = t('escalation', { toolName: approval.toolName })
        try {
          const reason = approval.displayReason !== undefined
            ? ctx.locale.resolveText(approval.displayReason)
            : approval.reason
          if (typeof reason === 'string' && reason.length > 0) title = reason
        } catch { /* 理由解析失败就用兜底标题 */ }

        const disabled = answered || !canAnswer()
        const lasting = flags.task || flags.project

        return h('div', {
          className: 'dshag-root',
          'data-approval-key': approval.key,
          'aria-busy': String(answered),
          onKeyDown: keydown,
          onKeyUpCapture: () => { compositionEnded.current = false },
          onCompositionStartCapture: () => { composing.current = true },
          onCompositionEndCapture: () => { composing.current = false; compositionEnded.current = true },
        },
          h('style', { dangerouslySetInnerHTML: { __html: STYLE } }),
          h('div', { className: 'dshag-card' },
            h('div', { className: 'dshag-strip' }, h('span', { className: 'dshag-dot' }), t('waiting')),
            h('div', {
              className: 'dshag-body',
              'data-approval-scroll': '',
              tabIndex: 0,
              role: 'group',
              'aria-label': t('detail.aria'),
            },
              h('div', { className: 'dshag-headline' }, title),
              lasting ? h('div', { className: 'dshag-hint' }, t('scopeHint')) : null,
              note.length > 0 ? h('p', { className: 'dshag-note' }, note) : null),
            h('div', { className: 'dshag-actionRow' },
              h('button', {
                type: 'button', className: 'dshag-btn dshag-reject', disabled,
                onClick: () => { answer(() => approval.answer('rejected')) },
              }, t('reject')),
              h('button', {
                type: 'button', className: 'dshag-btn', disabled,
                onClick: () => { answer(() => approval.answer('allowed-once')) },
              }, t('allowOnce')),
              flags.task ? h('button', {
                type: 'button', className: 'dshag-btn', disabled,
                onClick: () => { grant('task') },
              }, t('grantTask')) : null,
              flags.project ? h('button', {
                type: 'button', className: 'dshag-btn dshag-primary', disabled,
                onClick: () => { grant('project') },
              }, t('grantProject')) : null)))
      }

      /** Settings → 审批授权 分区：两个开关直接写 Host 的 volatile Config。 */
      function SettingsSection() {
        const flags = useFlags()
        const [note, setNote] = useState('')
        const [busyField, setBusyField] = useState('')
        const snap = flags.snap
        const status = snap === undefined ? 'loading' : snap.status
        const writable = status === 'ready' && snap.writable === true

        const write = (field, next) => {
          if (form === undefined || typeof form.set !== 'function') return
          setBusyField(field)
          setNote('')
          Promise.resolve()
            .then(() => form.set(field, next))
            .then((ok) => { setNote(ok === true ? t('saved') : t('saveFailed')) })
            .catch(() => { setNote(t('saveFailed') + ' (transport)') })
            .finally(() => { setBusyField('') })
        }

        const field = (key, helpKey, checked) => h('div', { className: 'dshag-field' },
          h('input', {
            className: 'dshag-check',
            type: 'checkbox',
            checked,
            disabled: !writable || busyField === key,
            onChange: (event) => { write(key, event.target.checked === true) },
          }),
          h('div', { className: 'dshag-fieldText' },
            h('label', { className: 'dshag-fieldLabel' }, t(key)),
            h('div', { className: 'dshag-fieldHelp' }, t(helpKey))))

        return h('div', { className: 'dshag-page' },
          h('style', { dangerouslySetInnerHTML: { __html: STYLE } }),
          h('div', { className: 'dshag-pageTitle' }, t('pageTitle')),
          h('p', { className: 'dshag-pageDesc' }, t('pageDescription')),
          field('showTaskGrant', 'showTaskGrantHelp', flags.task),
          field('showProjectGrant', 'showProjectGrantHelp', flags.project),
          status === 'loading' ? h('p', { className: 'dshag-note' }, t('loading')) : null,
          status === 'unavailable' ? h('p', { className: 'dshag-note' }, t('unavailable')) : null,
          status === 'ready' && !writable ? h('p', { className: 'dshag-note' }, t('readOnly')) : null,
          note.length > 0 ? h('p', { className: 'dshag-note' }, note) : null)
      }

      // 内置面板用 priority 1；链按 priority 升序、再按注册顺序，第一个非空 selector 胜出。
      ctx.effect(() => {
        const off = ctx.slots.inject('conversation.composer', () => ctx.slots.register({
          name: 'conversation.composer',
          priority: 0,
          locale: NS,
          select: ({ pendingInteraction }) =>
            pendingInteraction !== null && pendingInteraction !== undefined && pendingInteraction.kind === 'approval'
              ? pendingInteraction
              : null,
        }, GrantPanel))
        return () => { if (typeof off === 'function') off() }
      }, 'approval-grants: composer takeover')

      // 设置分区只在 Host 真的提供这个 namespace 时存在；configForms 不可用则完全不注册。
      if (form !== undefined && configForms !== undefined && typeof configForms.whileServed === 'function') {
        ctx.effect(() => safeCall(() => configForms.whileServed([NS], () => {
          const off = ctx.slots.inject('settings.section', () => ctx.slots.register({
            name: 'settings.section',
            id: NS,
            order: 30,
            label: () => t('nav'),
            locale: NS,
          }, SettingsSection))
          return () => { if (typeof off === 'function') off() }
        })), 'approval-grants: settings section')
      }
    }

    return { inject: ['sessions', 'slots', 'locale', 'uiSession'], apply }
  },
})
