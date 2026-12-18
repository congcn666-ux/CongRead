# CongRead 开发交接

## 当前任务

分支 `codex/f18-backup-restore` 已完成 [F18-05](docs/tasks/f18-backup-restore.md)，实现 `b49d8a8`。

## 工作现场

candidate.ts 仅接收备份归档，在隔离目录比对标准结构、完整性及外键，复用数据库迁移并核验资源及清单。新增 backup-candidate.test.ts。

## 验证与阻塞

专项 23 项及 npm run verify 全部通过（2346 项 Vitest、文档、84 项桌面测试和搜索基准）。



## 下一步

推进 [F18-06](docs/tasks/f18-backup-restore.md)，恢复前生成并验证本地自动快照。待运行专项及 npm run verify。

## 持续约束

每次接续先检查并开启持续任务，完成单项或模块后立即继续推进。

用户明确授权将 F15、F16 及后续验证通过的模块分支同步到 GitHub 的 congcn666-ux/CongRead。每项提交后按 AGENTS.md 推送并核对。

减少冗余防御性代码。Electron 测试窗口保持在焦点窗口下一层，不抢焦点。公开仓库排除用户数据和构建产物。按 [项目规则](AGENTS.md) 更新现场。

