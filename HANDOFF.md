# CongRead 开发交接

## 当前任务

分支 `codex/f20-pagination` 已完成 [F20-01](docs/tasks/f20-pagination.md)，实现 `ee86055`。

## 工作现场

切出 `codex/f20-pagination` 分支，推进 F20-01：将 `readingMode: 'scroll' | 'paged'` 加入 `ReaderSettings`、SQLite/JSON 持久化、IPC 校验、旧版迁移、`app-store` 及排版面板，并明确 TXT/EPUB 支持重排滚动/分页而 PDF 固定页面不参与重排。

## 验证与阻塞

F20-01 专项测试及完整 `npm run verify` 全部通过（194 文件 2485 项 Vitest、文档测试、88 项 Electron E2E 及搜索基准）。



## 下一步

推进 F20-02（实现基于容器与排版的动态分页，不把临时页码写入领域数据），待运行专项及 npm run verify。

## 持续约束

每次接续先检查并开启持续任务，完成单项或模块后立即继续推进。

用户明确授权将 F15、F16 及后续验证通过的模块分支同步到 GitHub 的 congcn666-ux/CongRead。每项提交后按 AGENTS.md 推送并核对。

减少冗余防御性代码。Electron 测试窗口保持在焦点窗口下一层，不抢焦点。公开仓库排除用户数据和构建产物。按 [项目规则](AGENTS.md) 更新现场。

