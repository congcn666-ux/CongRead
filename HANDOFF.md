# CongRead 开发交接

## 当前任务

分支 `codex/f18-backup-restore` 已完成 [F18-02](docs/tasks/f18-backup-restore.md)（通过数据库一致性快照收集数据库、books、covers，流式生成摘要并写入临时归档），上个实现提交 `5fd3b56`。

## 工作现场

`F18-02` 已完成代码实现与集成测试：
- 新增 `src/main/services/backup/zip-writer.ts`：零第三方依赖流式标准 ZIP 写入器（64 KiB 分块流式计算 SHA-256、CRC32 与 DEFLATE/STORE，精确回填 Local + Central Header，支持取消并强制单文件/解压/归档上限）；
- 新增 `src/main/services/backup/snapshot-collector.ts`：基于 Node 24 `sqlite.backup` + `DELETE` 日志模式 + `PRAGMA quick_check` 生成一致性单文件数据库快照，从冻结快照枚举全部书籍（含回收站）与受控封面资产，排除 `search-cache` 与隐藏临时文件，流式生成 `manifest.json` 和 `checksums.json` 写入隔离临时归档，失败或取消时彻底清理临时目录；
- 新增 `tests/integration/backup-staging.test.ts`（含独立 ZIP 校验与取消/缺失文件故障测试）。

## 验证与阻塞

- 通过：`npm run typecheck`、`tests/integration/backup-staging.test.ts` 与 `tests/unit/backup-contracts.test.ts`（6 项全通过）。
- 收尾取消检查已补齐。首次全量验证遇到两项新测试未初始化数据库，修正后备份专项 8 项通过。重跑 `npm run verify` 已通过。
- 阻塞：无。

## 下一步

推进 `F18-03`（原子保存备份与 UI 明确提示普通备份不加密）。

## 持续约束

每次接续先检查并开启持续任务，完成单项或模块后立即继续推进。

用户明确授权将 F15、F16 及后续验证通过的模块分支同步到 GitHub 的 congcn666-ux/CongRead。每项提交后按 AGENTS.md 推送并核对。

减少冗余防御性代码。Electron 测试窗口保持在焦点窗口下一层，不抢焦点。公开仓库排除用户数据和构建产物。按 [项目规则](AGENTS.md) 更新现场。
