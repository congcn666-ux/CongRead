# CongRead 开发交接

## 当前任务

分支 `codex/f19-epub` 已完成 [F19-08](docs/tasks/f19-epub.md)，实现 `8a5a84e`。

## 工作现场

完成 EPUB 全链路接入：导入/去重/恢复/内置封面提取、真实 `EpubLocator` 进度持久化与重启续读、FTS5 单书与全库搜索索引、书签/划线/笔记 CRUD 与导出（通过 `EpubAnnotationSource` 依赖注入保持 `db/` 零第三方依赖），以及 `ReaderPage` + `EpubChapterPanel` + `EpubReflowView` 完整阅读界面。

## 验证与阻塞

F19-08 专项/集成测试及完整 `npm run verify` 全部通过（191 文件 2462 项 Vitest、文档测试、85 项 Electron E2E 及搜索基准）。



## 下一步

推进 F19-09（损坏、加密、不兼容和资源缺失的用户状态，不留下半导入记录），待运行专项及 npm run verify。

## 持续约束

每次接续先检查并开启持续任务，完成单项或模块后立即继续推进。

用户明确授权将 F15、F16 及后续验证通过的模块分支同步到 GitHub 的 congcn666-ux/CongRead。每项提交后按 AGENTS.md 推送并核对。

减少冗余防御性代码。Electron 测试窗口保持在焦点窗口下一层，不抢焦点。公开仓库排除用户数据和构建产物。按 [项目规则](AGENTS.md) 更新现场。

