# Changelog

## 1.0.2

- 更正 1.0.1 的说明：1.0.1 描述的是一次**设计上的脆弱写法**，不是一次已观察到的数据丢失。当时被清空的授权是维护者用 `/grants revoke` 手工撤销的，不是插件写坏的。代码改动本身保留，理由见下。

## 1.0.1

加固持久化写入，不改变任何对外行为。

- **读-改-写改到锁内。** 旧写法是「先在锁外现读 `projectGrants`，再整条覆盖写入」。基准来自锁外的一次读，只要那次读返回空，同项目下已持久化的授权就会被整条替换。现在基准取自 `configEditor` 的 `change` 回调给出的 `current`（这一行真正生效的 composed config 层），必要时退回 `inherited`。
- 写入后校验这条授权确实在结果里；不在就明确报错（例如被更高的配置层覆盖），不再假装成功。
- 监听器在 volatile 现读为空时退回读 entry 的原始 config 层，避免「刚记下的授权下一秒就不认」。
- 测试新增第 10 组：模拟滞空的 volatile 引用，断言已有授权存活、撤销只拿掉那一条。

## 1.0.0

面向公开收录的第一版。

- 包名从 `@local/dsh-approval-grants` 改为 `dsh-approval-grants`，去掉 `private`，补 `license` / `repository` / `bugs` / `homepage` / `keywords` / `scripts.test`。
- 新增 `LICENSE`（MIT）。
- `meta.description`（en / zh）现在承载完整用法与关键限制；详情页改为单图文档：`docs/DETAIL.md`（英文）与 `docs/DETAIL.zh.md`（中文）共用无文字的 `docs/preview.svg`。
- README 重写：问题、可验证的安装命令、四个按钮的语义表、`/grants` 全部语法、实现原理与已知限制。

## 0.5.0

修复「本任务/本项目允许 概率性不生效」。

- `projectGrants` 声明为 `.volatile()`：写持久授权不再重启插件，因此不会清空内存里的任务级授权。
- 授权值改为现读 `config.projectGrants.get()`，手改 profile 也即时可见。
- 本插件自己的写排成串行队列，并在 `atomic-write` 锁超时后按 500/1000/1500 ms 退避重试；重试时重新取 `ctx.fiber.entry`。
- 持久化最终失败时，在当前会话内临时记下这条授权并如实报错。
- 测试覆盖 volatile 现读、锁超时重试、以及一直失败时的兜底。

## 0.4.0

- Host 侧新增 `Config` schema：`showTaskGrant` / `showProjectGrant` 两个 volatile 开关。
- 客户端新增 **Settings → 审批授权** 分区，两个开关通过 `ctx.configForms` 直接读写 Host 配置；卡片按同一份快照决定渲染哪几个按钮。
- 把 `@deepseek-ai/schemastery` 与 `@deepseek-ai/cosmokit` 声明为依赖（本地目录安装需要 `npm install`）。

## 0.3.0

- 卡片改为完全自绘（内联 markup + `dshag-` 前缀 CSS + 键盘行为），四个答案排在同一动作行。
- 放弃自定义 Factory 方案：`registerFactory` 只接受 `SlotFactoryMap` 里的公开名字，自定义名会导致客户端半区不激活。

## 0.2.0

- 用 `priority: 0` 的 `conversation.composer` 注册抢占内置审批面板（`priority: 1`）。

## 0.1.0

- 首版：`approval/request` 前置监听器 + `/grants` 命令 + `configEditor` 持久化 + 会话命令按钮。
