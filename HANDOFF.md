# CongRead 开发交接

## 当前任务

分支 `codex/f16-trash` 已全部完成 [F16 回收站与撤销删除](docs/tasks/f16-trash.md)（含 `F16-01`~`F16-10` 及全部模块完成标准，最后实现提交 `db33415`），并在 [总进度](docs/tasks/progress.md) 勾选。

## 工作现场

F16 全部 10 项任务和 3 项模块完成标准均已通过完整验证并独立提交：
- 普通删除事务设置 `deleted_at`、返回恢复凭据并提供 10 秒键盘撤销；
- 独立游标分页回收站、单本恢复与摘要冲突处理、导入后立即删除与恢复的后台任务竞争处理；
- 彻底删除与清空回收站强制二次确认（`confirmed: true`），明确不删除用户原始文件；
- 彻底删除先移入 `userData/trash-purge/<bookId>.<opId>.purging/`，再事务级联删库，失败移回原位、成功先清残留缓存再删暂存目录，启动前 `recoverPurgeTrash` 幂等恢复未提交遗留并清理已提交残留；
- 清空回收站接入 `TaskCoordinator`（`'purge'`）与全局任务面板，支持进度观测、取消及逐本失败隔离与明细追溯；
- 覆盖 8 类全阶段故障注入集成测试及 5 条真实桌面端到端回归（含冷重启恢复）。

## 验证与阻塞

- 通过：`npm run typecheck`、2305 项 Vitest、文档测试、83 项桌面回归测试、8 组搜索基准（首轮 `astral` 偶发系统调度抖动，独立重跑 `npm run test:search-benchmark` 全部通过，p95 163 ms）。
- 阻塞：无。

## 下一步

从当前已同步的 `codex/f16-trash` 切出新模块分支 `codex/f17-library-search`（先检查 `git branch -a` 确认主线及分支情况），按 [F17 清单](docs/tasks/f17-library-search.md) 从 `F17-01` 开始持续推进。

## 持续约束

用户明确授权将 F15、F16 及后续验证通过的模块分支同步到 GitHub 的 congcn666-ux/CongRead。每项提交后按 AGENTS.md 推送并核对。

减少冗余防御性代码。Electron 测试窗口保持在焦点窗口下一层，不抢焦点。公开仓库排除用户数据和构建产物。按 [项目规则](AGENTS.md) 更新现场。
