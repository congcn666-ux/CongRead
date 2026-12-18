# CongRead 开发交接

## 当前任务

分支 `codex/f16-trash` 已完成 [F16-07](docs/tasks/f16-trash.md)，实现 `c5e2702`。

## 工作现场

`F16-07` 已完成并提交：
- `TrashPurgeService` 在移入或数据库事务失败时将书籍目录、封面和搜索缓存移回原位，清理空暂存目录；
- 数据库事务提交后清理 `.purging` 临时目录及封存搜索缓存与 sidecar，清理失败不回滚已提交事实，留待下次启动幂等清理；
- `recoverPurgeTrash` 已接入 `src/main/app.ts`（SQLite 打开后、`recoverImports` 之前），未提交遗留移回原位、已提交遗留彻底清理，未知目录和文件全部跳过保留。

## 验证与阻塞

- 通过：`npm run verify`（类型检查、2289 项 Vitest、文档测试、80 项桌面回归测试、8 组搜索基准）。
- 阻塞：无。

## 下一步

立即推进 `F16-05`（彻底删除前展示二次确认，明确不删除用户原始文件），接入 `library.purgeBook` 共享 IPC（强制 `confirmed: true`）、主进程取消在途任务并调用 `TrashPurgeService`、回收站页面彻底删除入口与 `<dialog>` 二次确认，补充组件、IPC 与桌面端到端测试；随后推进 `F16-08` 与 `F16-09`。

## 持续约束

用户明确授权将 F15、F16 及后续验证通过的模块分支同步到 GitHub 的 congcn666-ux/CongRead。每项提交后按 AGENTS.md 推送并核对。

减少冗余防御性代码。Electron 测试窗口保持在焦点窗口下一层，不抢焦点。公开仓库排除用户数据和构建产物。按 [项目规则](AGENTS.md) 更新现场。
