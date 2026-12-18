# CongRead 开发交接

## 当前任务

分支 `codex/f15-metadata-covers`，已完成 [F15](docs/tasks/f15-metadata-covers.md) 的 F15-08，实现 10013ec。按 [总进度](docs/tasks/progress.md) 继续。

## 工作现场

F15 清单完成。验证了透明像素、伪造格式、尺寸限制、超长输入及事务失败后的资产保留与重试。

## 验证与阻塞

npm run verify 通过，2263 项 Vitest、78 项桌面测试、文档与搜索基准通过。

## 下一步

按 [F16](docs/tasks/f16-trash.md) 从 F16-01 事务软删除继续。

## 持续约束

减少冗余防御性代码。Electron 测试窗口保持在焦点窗口下一层，不抢焦点。公开仓库排除用户数据和构建产物。按 [项目规则](AGENTS.md) 更新现场。
