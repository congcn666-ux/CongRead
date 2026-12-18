# CongRead 开发交接

## 当前任务

分支 `codex/f18-backup-restore` 已完成 [F18-06](docs/tasks/f18-backup-restore.md)，实现 `0d62c50`。

## 工作现场

restore-session.ts 先验候选，再在本机保留来源路径并生成快照，重新解包验库后发布。普通导出仍清除来源路径。

## 验证与阻塞

专项 25 项及 npm run verify 全部通过（2348 项 Vitest、文档、84 项桌面测试和搜索基准）。



## 下一步

推进 [F18-07](docs/tasks/f18-backup-restore.md)，按内容摘要生成合并计划。待运行专项及 npm run verify。

## 持续约束

每次接续先检查并开启持续任务，完成单项或模块后立即继续推进。

用户明确授权将 F15、F16 及后续验证通过的模块分支同步到 GitHub 的 congcn666-ux/CongRead。每项提交后按 AGENTS.md 推送并核对。

减少冗余防御性代码。Electron 测试窗口保持在焦点窗口下一层，不抢焦点。公开仓库排除用户数据和构建产物。按 [项目规则](AGENTS.md) 更新现场。

