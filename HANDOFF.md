# CongRead 开发交接

## 当前任务

分支 `codex/f18-backup-restore` 已完成 [F18-03](docs/tasks/f18-backup-restore.md)，实现 `40796b5`。

## 工作现场

书架提示普通备份未加密，仅由主进程选择目标。导出副本清除来源路径，临时文件刷新后检查目标身份并原子替换。

## 验证与阻塞

已修复主题测试定位和清单引用格式。专项 37 项和 npm run verify 通过（2336 项 Vitest、文档、84 项桌面测试、8 组搜索基准）。无阻塞。

## 下一步

推进 [F18-04](docs/tasks/f18-backup-restore.md)，隔离验包，检查路径、大小、清单及摘要。待运行专项及 npm run verify。

## 持续约束

每次接续先检查并开启持续任务，完成单项或模块后立即继续推进。

用户明确授权将 F15、F16 及后续验证通过的模块分支同步到 GitHub 的 congcn666-ux/CongRead。每项提交后按 AGENTS.md 推送并核对。

减少冗余防御性代码。Electron 测试窗口保持在焦点窗口下一层，不抢焦点。公开仓库排除用户数据和构建产物。按 [项目规则](AGENTS.md) 更新现场。

