# dsh-approval-grants

给 DeepSeek Harness 的工具审批增加两个更长期的答案：**本任务允许**、**本项目允许**。内置审批只有「拒绝 / 允许 1 次」。

## 安装

从仓库 clone 之后先装依赖（`node_modules/` 不入库）：

```sh
npm install
```

这一步不是可选的：本插件常以「本地目录」方式装进 profile，DSH 会把链接目录 realpath 成真实路径，
裸导入只能从本目录向上解析 `node_modules`；缺 `@deepseek-ai/schemastery` 时插件不会激活。

然后在 Web/桌面端 **Plugins → Add plugin** 里填本目录的绝对路径安装；或用 CLI：

```sh
dsh plugin --profile web add "G:\gowork\src\github.com\deepseek-ai\dsh-approval-grants"
```

Host 半区无需构建、无需依赖，新 bundle 可通过 HMR 激活；**Client 半区由浏览器加载**，安装或更新后需要刷新一次页面（替换已安装包的 Host 模块则需要重启 Harness）。

## 为什么只能这样做（关键约束）

读 `@deepseek-ai/dsh-user-approval` 源码得到的三条硬事实：

1. `ApprovalOutcome` 是**封闭词表**：`allowed-once | rejected | cancelled | unavailable`。
   官方 README 明确写着 “Only one-shot grants exist — the outcome vocabulary has `allowed-once`
   but no `allow-always`, remembered rule, revocation, or grant store.”
2. 审批走 `approval/request` **waterfall**：监听器返回 outcome 即认领，调用 `next()` 即委托。
   内置浏览器 answerer（`dsh-client-ui-approval`）就是链上的一个监听器。
3. 审批请求**不携带工具参数**，只有 `toolName` / `callId?` / `reason?`。

所以「长期授权」必须由插件自己记账：本次仍回答 `allowed-once`，同时记下规则，
让**下一次**审批在 Host 侧被自动回答。共享审批卡片 `conversation.approval.card` 本身
支持可选的 `onAlways`（第三个按钮），但内置审批面板不传它——这也是用户只看到两个按钮的原因。

## 结构

| 文件 | 作用 |
|---|---|
| `cordis.patch.yml` | 插入 `approval-grants` 插件行，带 `config.projectGrants` |
| `index.js` | Host：`approval/request` 前置监听器（命中授权即自动 `allowed-once`）、`/grants` 命令、`Config` schema（两个 volatile 开关 + volatile `projectGrants`）、用 `configEditor` 持久化（串行队列 + 退避重试） |
| `client.js` | Client：以 `priority: 0` 抢占 `conversation.composer` 接管，**内联渲染自己的卡片**（markup/CSS/键盘行为照宿主卡片复刻，类名前缀 `dshag-`），四个答案同一动作行；注册 **Settings → 审批授权** 分区（两个开关）；通过 `session.command('/grants …')` 通知 Host |
| `locale/{en,zh}.json` | `meta.title` / `meta.description` / `meta.detail` |
| `icon.svg` | 原创图标 |

## 写授权的两个坑（v0.5 修复）

用户实测报回：`Grant failed: atomic-write: timed out waiting for the writer lock at …\package.json.lock`，
并且「本任务/本项目允许」有概率不生效。根因有两条，都在 `@deepseek-ai/dsh-config-editor` 与
`@deepseek-ai/dsh-atomic-write` 的语义里：

1. **写锁只有 2 秒默认等待**（`DEFAULT_LOCK_WAIT_MS = 2_000`），而 `configEditor.edit` 在
   profile 的 `package.json` 锁内还要跑一次 `reconcileProfilePatches`（整个 profile 重新解析）。
   连点、或别的插件同时写 profile，就会超时。
   → 本插件自己的写现在**排成一条队列**，并在超时后按 500/1000/1500 ms 退避重试；
   重试时重新取 `ctx.fiber.entry`，因为 reconcile 期间行对象可能被替换。
2. **写普通字段会重启插件**，而「本任务允许」记在内存里——一次「本项目允许」的写入会把当前会话
   已有的任务级授权全部清空。这正是「点了却概率性不生效」的主因。
   → `projectGrants` 现在声明成 `.volatile()`：写它不再重启插件，任务级授权活得住，
   授权值也用 `config.projectGrants.get()` 现读（外部手改 `cordis.patch.yml` 也即时可见）。

兜底：如果持久化最终仍失败，插件会**在当前会话内临时记下这条授权**并如实报错，
不会再出现「点了按钮却什么都没发生」。

## 本地自检

```sh
node test/smoke.mjs
```

`test/` 是开发用的离线冒烟测试（假 ctx 驱动 Host 半区，覆盖委托、任务级/项目级授权、跨会话生效、撤销、清空、卸载、volatile 现读、写锁超时重试、写锁一直失败时的会话内兜底），不在 `files` 里，不会被打包。

## 已核对 / 未核对

已核对（本机安装的 dsh 源码与文档）：

- `approval/request` 的签名、`ApprovalRequestEvent` 字段、`ApprovalOutcome` 词表（`dsh-user-approval/src/types.ts`）。
- 内置审批面板只传 `onAllow` / `onReject`（`dsh-client-ui-approval/src/client/ApprovalPanel.tsx`）。
- 卡片 Factory 支持可选 `onAlways` 与 `allowLabel`（同包 `contract/slots.ts`）。
- `conversation.composer` 链「priority 升序、再注册顺序，第一个非空 selector 胜出」，内置用 `priority: 1`
  （`dsh-client-ui-conversation/README.md`）。
- Client 侧会话命令：`binding.session.command(line)` → `remote.commands.execute(...)`
  （`dsh-api-session-controller/src/client/sessions/session.ts`）。
- `ctx.workingDirectory.get(session)`（`dsh-working-directory/src/index.ts`）。
- 持久化用 `ctx.fiber.entry` + `configEditor.edit`（dsh-doc `references/configuration.md`）。
- base profile 已挂载 `approval` / `commands` / `working-directory` / `storage*`（`dsh-base/cordis.patch.yml`）。

实机已验证（装在 `web` profile，用真实审批跑通）：

- `ctx.on('approval/request', fn, { prepend: true })` 生效：命中任务级授权后，会话日志里
  `approval/asked` 与 `approval/decided allowed-once` 落在**同一秒**，说明我们的监听器排在
  浏览器 answerer 之前，且审计对仍然完整写入日志。
- `ctx.commands.register({ name: 'grants', … })` 生效：`/grants` 返回插件自己的文本。
- `ctx.sessions.using(id, { source }, cb)` 接受自定义 `source` 字符串：按钮 → `/grants task pwsh`
  → 记账 → 下次自动放行，整条链路已通。
- `conversation.composer` 以 `priority: 0` 抢占内置面板（`priority: 1`）生效，四个按钮同排渲染。
- bundle 停用再启用会重新执行 `apply`（用临时探针确认过，探针已删除）。

已知取舍与未验证项：

- **不支持自定义 Factory 名**：`ctx.slots.registerFactory` 只接受属于 `SlotFactoryMap` 的公开名字，
  自建 `approval-grants.card` 会让客户端插件激活失败（控制台报 `1 entry did not activate`）。
  共享卡片 `conversation.approval.card` 又只有 `onAlways` 一个额外动作位（上限三个动作），
  装不下四个答案——所以本插件自绘卡片。
- 代价：自绘卡片不再渲染 `conversation.approval.detail` 子槽，卡片里不单独显示工具命令详情
  （审批理由文本仍在正文）。把它接回来需要先弄清 composer 注册能否声明子槽，列入 v2。
- 「本项目允许」已验证：点按钮后 `projectGrants` 作为 override 行写进 profile 的
  `cordis.patch.yml`（`root` + `toolName` + `createdAt`），插件随之重启并重新读回配置，
  下一次同工作目录的同名工具审批在同一秒被自动放行。
- 自带卡片在深色主题下的观感尚未实机确认（样式只引用 `--dsw-alias-*` 并带兜底值）。

## v2 路线

1. **参数级规则**：注册一个 `sessionProjections` 单元，把 `callId → 工具参数` 折叠出来，
   让授权可以精确到「pwsh 里的 `git push`」或「写 `src/**`」。
2. **用 `ctx.storageDomain` 存授权**：`defineDomain` + zod 记录 schema，读同步、写持久，
   比写自己的 config 更合适（代价：bundle 需要声明依赖）。
3. **授权管理面板**：在 Plugins 页注册一个 Config 表单卡片，列出/撤销 `projectGrants`。
4. **安全默认**：给危险工具（删除、强推、外发）设一个不可被「本项目允许」覆盖的黑名单。
