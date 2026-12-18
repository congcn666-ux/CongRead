# CongRead 开发交接

## 当前任务

分支 `codex/f19-epub` 已完成 [F19-09](docs/tasks/f19-epub.md)，实现 `4098b28`。

## 工作现场

完成 F19-09：在 `ProductErrorCode` 和 `legacy-errors.ts` 保留 `INVALID_CONTENT -> DECODE_FAILED` 兼容桥（消息精准区分损坏）并新增 `DRM_NOT_SUPPORTED`；`BookImportService.read` 透传损坏/加密/不兼容产品错误；`BatchStatus`、`ReaderPage` 和 `EpubReflowView` 补齐批量错误状态标签、打开失败用户态和运行时图片加载失败占位降级；新增集成与界面测试覆盖 11 类异常/中断/崩溃恢复场景零半导入残留。

## 验证与阻塞

F19-09 专项/契约测试及完整 `npm run verify` 全部通过（193 文件 2480 项 Vitest、文档测试、85 项 Electron E2E 及搜索基准）。



## 下一步

推进 F19-10（对样本矩阵执行安全、集成和跨功能端到端回归），通过后完成 F19 模块收官并切换至 F20。

## 持续约束

每次接续先检查并开启持续任务，完成单项或模块后立即继续推进。

用户明确授权将 F15、F16 及后续验证通过的模块分支同步到 GitHub 的 congcn666-ux/CongRead。每项提交后按 AGENTS.md 推送并核对。

减少冗余防御性代码。Electron 测试窗口保持在焦点窗口下一层，不抢焦点。公开仓库排除用户数据和构建产物。按 [项目规则](AGENTS.md) 更新现场。

