# CongRead 开发交接

## 当前任务

分支 `codex/f18-backup-restore` 已完成 [F18-01](docs/tasks/f18-backup-restore.md)，实现 `6155e7d`。

## 工作现场

`F18-01` 已完成并提交：
- 新增 `src/shared/backup/contracts.ts`、`src/shared/backup/validation.ts`、`src/shared/backup/index.ts`：定义 `.congread-backup` manifest、schema 版本、条目清单、SHA-256 checksums 格式与防路径逃逸白名单校验；
- 新增 `tests/unit/backup-contracts.test.ts`。

## 验证与阻塞

- 通过：`npm run verify`（类型检查、174 文件 2327 项 Vitest、文档测试、84 项桌面 E2E、8 组搜索基准）。
- 阻塞：无。

## 下一步

立即推进 `F18-02`（通过数据库一致性快照收集数据库、books、covers，流式生成摘要并写入临时归档），随后依次推进 `F18-03`–`F18-10`。

## 持续约束

用户明确授权将 F15、F16 及后续验证通过的模块分支同步到 GitHub 的 congcn666-ux/CongRead。每项提交后按 AGENTS.md 推送并核对。

减少冗余防御性代码。Electron 测试窗口保持在焦点窗口下一层，不抢焦点。公开仓库排除用户数据和构建产物。按 [项目规则](AGENTS.md) 更新现场。
