# CongRead 开发交接

## 当前任务

分支 `codex/f16-trash` 已完成 [F16-03](docs/tasks/f16-trash.md)，实现 `4a6e122`。

## 工作现场

library.restoreBook 使用 bookId 和 deletedAt 恢复单本，提交后通知索引维护。正式表摘要全局唯一，冲突使用测试连接的临时表模拟。

library.trashPage 已支持删除时间和 ID 倒序分页。每项任务提交后及时推送对应 GitHub 分支并核对远程 SHA，详见 AGENTS.md。

SQLite 普通删除只在事务中写入 deleted_at，重复操作保留原时间，内部文件不移动。旧 JSON 后端仍沿用原删除逻辑。尚无回收站界面。

## 验证与阻塞

npm run verify 通过类型检查、2274 项 Vitest、文档、78 项桌面测试和搜索基准。无已知阻塞。

## 下一步

按 [总进度](docs/tasks/progress.md) 继续 F16-04，接入回收站列表、恢复、空态、错误反馈和短时撤销。

## 持续约束

用户明确授权将 F15、F16 及后续验证通过的模块分支同步到 GitHub 的 congcn666-ux/CongRead。每项提交后按 AGENTS.md 推送并核对。

减少冗余防御性代码。Electron 测试窗口保持在焦点窗口下一层，不抢焦点。公开仓库排除用户数据和构建产物。按 [项目规则](AGENTS.md) 更新现场。
