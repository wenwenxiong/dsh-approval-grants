# 审批授权 · Approval grants

给 DeepSeek Harness 的工具审批加两个更长期的答案：**本任务允许**、**本项目允许**。

DSH 自带的审批只有「拒绝」和「允许 1 次」。于是同一个工具每被调用一次就要点一次按钮：一个要跑 40 次 `pwsh` 的任务，就得点 40 次。本插件让你点一次，之后同一个工具的审批由插件自动回答。

[MIT](LICENSE) · 纯前端 + Host 插件，不联网、不收集任何数据。

---

## English quick start

**Problem.** DSH's approval prompt only offers *Reject* and *Allow once*, so a run that calls the same tool 40 times needs 40 clicks.

**Install.**

```sh
dsh plugin --profile web add dsh-approval-grants
```

**Use.** The next approval card shows four answers: Reject · Allow once · **Allow for this task** · **Allow for this project**. The two lasting ones approve the current call and remember it, so the next approval for the same tool is answered automatically. Manage them with `/grants` (bare `/grants` lists them), and choose whether the two buttons are shown under **Settings → Approval grants**.

---

## 安装

发布到 npm 之后（推荐，可在 DSH 里自动更新）：

```sh
dsh plugin --profile web add dsh-approval-grants
```

只想直接从仓库装：

```sh
dsh plugin --profile web add github:wenwenxiong/dsh-approval-grants
```

> Git 安装方式只有钉死完整 commit 才可自动更新（`github:wenwenxiong/dsh-approval-grants#<40 位 commit>`）；写分支名或标签的 spec 不会被更新。

从本地目录装（开发时）：先 `npm install`，再

```sh
dsh plugin --profile web add "G:\gowork\src\github.com\deepseek-ai\dsh-approval-grants"
```

`npm install` 不是可选步骤：本地目录安装会把 checkout 链接进 profile，DSH 会 realpath 它，裸导入只能从本目录解析；缺 `@deepseek-ai/schemastery` 时插件不会激活。

装好后刷新页面（客户端半区需要刷新，Host 半区会自动加载）。

## 使用

审批出现时，卡片动作行里并排四个按钮：

| 按钮 | 作用 | 生效范围 | 存活时间 |
|---|---|---|---|
| 拒绝 | 拒绝本次调用 | — | — |
| 允许 1 次 | 只放行本次调用 | 仅本次 | 不记账 |
| **本任务允许** | 放行本次调用，并记下授权 | 发起这次审批的 Agent 的 Session | 会话结束即失效，不落盘 |
| **本项目允许** | 放行本次调用，并记下授权 | 同一工作目录（项目）下的同名工具 | 持久，写进本插件 config 的 `projectGrants` |

命令：

```
/grants                                  列出本会话的授权
/grants task pwsh                        预先记下任务级授权
/grants project write                    预先记下项目级授权
/grants revoke task pwsh                 撤销任务级授权
/grants revoke project write             撤销项目级授权
/grants clear                            清掉本会话全部任务级授权
```

设置：**Settings → 审批授权** 有两个开关，决定卡片是否提供这两个长期按钮。关掉按钮**不会**撤销已保存的授权；要撤销请用 `/grants revoke`。

持久授权可在 **Plugins** → 本插件 → Configuration 的 `projectGrants` 里查看，也可以直接编辑 profile 的 `cordis.patch.yml`——改动会被即时读到，不需要重启。

## 它是怎么工作的

- **Host 半区**（[index.js](index.js)）在 `approval/request` 上注册一个 `prepend: true` 的前置监听器：命中授权就直接回答 `allowed-once`，审批不再到达浏览器面板。审计仍然完整写入会话日志——`approval/asked` 与 `approval/decided` 照常成对出现。
- **Client 半区**（[client.js](client.js)）用 `priority: 0` 抢占 `conversation.composer`（内置审批面板用 `priority: 1`），内联渲染自己的卡片，四个答案排在同一动作行。
- 审批的 outcome 词表是封闭的（`allowed-once | rejected | cancelled | unavailable`），也没有授权存储。所以两个新按钮的做法是：**先按 `allowed-once` 放行本次调用，再请 Host 记下授权**，下一次审批由前置监听器自动回答。
- 授权存在插件自己的 config 里，通过 `configEditor` 写 profile，绝不改用户的其他配置行。`projectGrants` 声明为 `.volatile()`，写它不会重启插件。

## 已知限制

- **匹配键只有工具名。** 审批请求不携带工具参数（只有工具名、可选 callId 和理由），所以「本项目允许 pwsh」会放行该项目下 `pwsh` 的所有审批，不区分具体命令。
- **子 Agent 需要自己的授权。** 任务级授权按 Session 记账，子 Agent 有自己的 Session。
- **只影响审批这道门。** 沙箱模式、工具是否可用、工具自身失败都不受本插件影响。
- **自绘卡片不渲染 `conversation.approval.detail` 子槽**，所以卡片里不再单独显示工具命令详情；审批理由文本仍在卡片正文。
- 写 profile 需要拿 `package.json` 的写锁（默认只等 2 秒）。锁被别的写入占住时本插件会排队并退避重试；若最终仍失败，这条授权只在**当前会话内**临时生效，并明确报错，不会假装保存成功。
- 若当前 profile 没有 config 编辑器，「本项目允许」会明确报错而不是假装保存成功。

## 为什么只能这样做

内置审批面板（`dsh-client-ui-approval`）只给共享卡片传 `onAllow` / `onReject`，卡片契约只留了一个 `onAlways`——三个动作的上限，装不下四个答案。而 `ctx.slots.registerFactory` 只接受属于 `SlotFactoryMap` 的公开名字，自定义 Factory 名会注册失败。所以卡片必须自己渲染：markup、CSS 变量与键盘行为（Enter = 允许 1 次，Esc = 拒绝，含输入法守卫）照宿主卡片复刻，类名全部 `dshag-` 前缀。

## 开发与测试

```sh
npm install
npm test
```

`test/smoke.mjs` 用假 ctx 驱动 Host 半区，覆盖：无授权时必须委托给内置面板、任务级授权只对本会话生效、项目级授权跨会话生效、撤销与清空、卸载后不再自动应答、volatile 字段现读、写锁超时后的退避重试、以及写锁一直失败时的会话内兜底。

## 许可证

[MIT](LICENSE)
