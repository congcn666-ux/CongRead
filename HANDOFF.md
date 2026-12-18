# CongRead 开发交接

## 当前任务

分支 `codex/f16-trash` 已完成 [F16-06](docs/tasks/f16-trash.md)，实现 `2dd0f85`。

## 工作现场

`F16-06` 已完成并提交：`SqliteBookRepository` 增加 `getTrashPurgeTarget` 与 `purgeTrashed`；`src/main/services/trash/purge-service.ts` 在验证受控路径后，将内部书籍目录、自定义封面及搜索缓存（受 `cachePublications` 与 `publishedCacheAccess` 锁保护）先移入 `userData/trash-purge/<bookId>.<opId>.purging/` 并写入 `manifest.json`，再在 SQLite 事务中级联删除数据库事实，不触碰用户原始文件。

## 验证与阻塞

- 通过：`npm run verify`（类型检查、2285 项 Vitest、文档测试、80 项桌面回归测试、8 组搜索基准）。
- 阻塞：无。

## 下一步

立即推进 `F16-07`（事务失败时移回目录；成功后清理临时目录并处理启动时遗留项），随后依次推进 `F16-05`（彻底删除二次确认与 IPC 接入）、`F16-08`（清空回收站可观察任务）与 `F16-09`（各阶段故障注入完整验证）。

## 持续约束

用户明确授权将 F15、F16 及后续验证通过的模块分支同步到 GitHub 的 congcn666-ux/CongRead。每项提交后按 AGENTS.md 推送并核对。

减少冗余防御性代码。Electron 测试窗口保持在焦点窗口下一层，不抢焦点。公开仓库排除用户数据和构建产物。按 [项目规则](AGENTS.md) 更新现场。
