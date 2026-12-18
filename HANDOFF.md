# CongRead 开发交接

## 当前任务

分支 `codex/f18-backup-restore` 已完成 [F18-09](docs/tasks/f18-backup-restore.md)，实现 `dc47642`。

## 工作现场

复用 backup.restore IPC 按会话分页核对差异，主进程独占路径与计划；备份、预览和确认使用任务队列，并在发布或提交前锁定取消。失败指引保留自动快照。

## 验证与阻塞

专项 60 项及 npm run verify 全部通过（2361 项 Vitest、文档、85 项桌面测试和搜索基准）。资源发布需文件系统支持硬链接。



## 下一步

推进 [F18-10](docs/tasks/f18-backup-restore.md) 安全故障验证。确认已有测试证据并补足缺口，待运行专项和 npm run verify。

## 持续约束

每次接续先检查并开启持续任务，完成单项或模块后立即继续推进。

用户明确授权将 F15、F16 及后续验证通过的模块分支同步到 GitHub 的 congcn666-ux/CongRead。每项提交后按 AGENTS.md 推送并核对。

减少冗余防御性代码。Electron 测试窗口保持在焦点窗口下一层，不抢焦点。公开仓库排除用户数据和构建产物。按 [项目规则](AGENTS.md) 更新现场。

