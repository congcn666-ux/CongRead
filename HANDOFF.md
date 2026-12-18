# CongRead 开发交接

## 当前任务

分支 `codex/f18-backup-restore` 已完成 [F18-04](docs/tasks/f18-backup-restore.md)，实现 `d80192b`。

## 工作现场

verify-archive.ts 在独立目录校验 ZIP32 目录与文件头、路径、压缩比、实际输出、CRC 和清单摘要。写入器对高压缩比文件改用 STORE。已补往返、恶意归档和目录清理测试。

## 验证与阻塞

专项 14 项通过。首次搜索基准 en-case P95 351.3 ms，原阈值复跑 158.9 ms。npm run verify 全部通过（2337 项 Vitest、文档、84 项桌面测试、8 组基准）。



## 下一步

推进 [F18-05](docs/tasks/f18-backup-restore.md)，候选数据库完整性及迁移检查。待运行专项及 npm run verify。

## 持续约束

每次接续先检查并开启持续任务，完成单项或模块后立即继续推进。

用户明确授权将 F15、F16 及后续验证通过的模块分支同步到 GitHub 的 congcn666-ux/CongRead。每项提交后按 AGENTS.md 推送并核对。

减少冗余防御性代码。Electron 测试窗口保持在焦点窗口下一层，不抢焦点。公开仓库排除用户数据和构建产物。按 [项目规则](AGENTS.md) 更新现场。

