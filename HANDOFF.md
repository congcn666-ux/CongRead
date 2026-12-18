# CongRead 开发交接

## 当前任务

分支 `codex/f20-pagination` 已完成 [F20-08](docs/tasks/f20-pagination.md)，实现 `2af493a`。下一模块 [F21-01](docs/tasks/f21-pdf.md)。

## 工作现场

F20 已完成，跨章翻页保留指定 CFI，长段采用字符偏移。真实 TXT 和 EPUB 导航、切换模式、重启及十万行分页验证通过。

## 验证与阻塞

F20-08 完整 npm run verify 通过，含类型检查、2496 项 Vitest、文档、92 项 Electron E2E 和搜索基准。



## 下一步

确认同步后在 codex/f21-pdf 开始 F21-01，验证 PDF 引擎在开发和打包环境可用，记录 worker/CSP 配置。专项及 npm run verify 待运行。

## 持续约束

每次接续先检查并开启持续任务，完成单项或模块后立即继续推进。

用户明确授权将 F15、F16 及后续验证通过的模块分支同步到 GitHub 的 congcn666-ux/CongRead。每项提交后按 AGENTS.md 推送并核对。

减少冗余防御性代码。Electron 测试窗口保持在焦点窗口下一层，不抢焦点。公开仓库排除用户数据和构建产物。按 [项目规则](AGENTS.md) 更新现场。

