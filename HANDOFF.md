# CongRead 开发交接

## 当前任务

分支 `codex/f16-trash` 已完成 [F16-10](docs/tasks/f16-trash.md)，实现 `81622f1`。

## 工作现场

F16-10 已完成并在全量 `npm run verify` 下通过：SQLite 软删除后立即取消目标书的在途导入后处理任务（分析/索引）及搜索维护任务，回收站书籍不再继续派发或重检；从回收站恢复或撤销删除后等待旧分析释放再补派分析，并触发搜索索引维护，确保正文与章节标题可搜索且无后台 `WORKER_FAILED`。

此前已完成的 F16-01~F16-04 保持稳定：SQLite 普通删除在事务中写入 `deleted_at` 并返回恢复凭据；`library.trashPage` 按删除时间和 ID 倒序游标分页；`library.restoreBook` 校验删除时间与内容摘要冲突；书架提供 10 秒短时撤销入口。

## 验证与阻塞

- 通过：`npm run verify`（类型检查、2281 项 Vitest、文档测试、80 项桌面回归测试含 `tests/e2e/trash.spec.ts`、8 组搜索基准）。
- 阻塞：无（注意 Windows 沙箱限制硬链接/junction 及 `.git/index.lock` 写入，相关测试与 git 写操作需在沙箱外执行）。

## 下一步

按 [F16 清单](docs/tasks/f16-trash.md) 推进 `F16-05`（彻底删除前展示二次确认，明确不删除用户原始文件），随后依次完成 `F16-06`、`F16-07`、`F16-08`、`F16-09` 及模块验收，再按 [总进度](docs/tasks/progress.md) 继续下一模块。

## 持续约束

用户明确授权将 F15、F16 及后续验证通过的模块分支同步到 GitHub 的 congcn666-ux/CongRead。每项提交后按 AGENTS.md 推送并核对。

减少冗余防御性代码。Electron 测试窗口保持在焦点窗口下一层，不抢焦点。公开仓库排除用户数据和构建产物。按 [项目规则](AGENTS.md) 更新现场。
