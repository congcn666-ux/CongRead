# CongRead 开发交接

## 当前任务

分支 `codex/f15-metadata-covers`，已完成 [F15](docs/tasks/f15-metadata-covers.md) 的 F15-07，实现 7236149。按 [总进度](docs/tasks/progress.md) 继续。

## 工作现场

改名与恢复使用现有 title 索引字段，保留正文。封面错误采用固定提示，相关处理器无原图路径日志。

## 验证与阻塞

16 项针对性测试、npm run verify（2262 项 Vitest、78 项桌面测试、搜索基准）通过。

## 下一步

F15-08 核验封面安全边界、超长输入与故障回滚。

## 持续约束

减少冗余防御性代码。Electron 测试窗口保持在焦点窗口下一层，不抢焦点。公开仓库排除用户数据和构建产物。按 [项目规则](AGENTS.md) 更新现场。
