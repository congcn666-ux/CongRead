# CongRead 开发交接

## 当前任务

分支 `codex/f16-trash` 已完成 [F16-08](docs/tasks/f16-trash.md)，实现 `95e8b72`。

## 工作现场

`F16-08` 已完成并提交：
- 共享任务类型 `TASK_TYPES` 新增 `'purge'`，接入 `TaskCoordinator` 关闭策略与 `TaskStatusPanel`；
- 共享 IPC 与 Preload 新增 `library.emptyTrash`（强制 `{ confirmed: true }`）与 `library.emptyTrashStatus`；
- `EmptyTrashService` 按分页快照逐本彻底删除，支持取消、并发去重与逐本失败隔离（记录 `{ bookId, title, code, message }` 且继续处理其余项）；
- `TrashPage` 增加“清空回收站”二次确认、实时进度、取消与逐本失败可追溯明细展示，并在终态自动刷新列表。

## 验证与阻塞

- 通过：`npm run verify`（类型检查、2298 项 Vitest、文档测试、82 项桌面回归测试、8 组搜索基准）。
- 阻塞：无。

## 下一步

立即推进 F16 最后一项 `F16-09`（用各阶段故障注入验证数据/文件一致性、恢复和幂等清理），完成后勾选 F16 模块完成标准和 `docs/tasks/progress.md` 的 F16 条目，推送 `origin/codex/f16-trash`，再切到下一模块 `F17` 分支继续开发。

## 持续约束

用户明确授权将 F15、F16 及后续验证通过的模块分支同步到 GitHub 的 congcn666-ux/CongRead。每项提交后按 AGENTS.md 推送并核对。

减少冗余防御性代码。Electron 测试窗口保持在焦点窗口下一层，不抢焦点。公开仓库排除用户数据和构建产物。按 [项目规则](AGENTS.md) 更新现场。
