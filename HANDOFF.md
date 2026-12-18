# CongRead 开发交接

## 当前任务

分支 `codex/f19-epub` 已完成 [F19 EPUB 格式支持](docs/tasks/f19-epub.md) 全部 10 项任务及模块验收标准，收官实现 `32c2dc3`。

## 工作现场

完成 `F19-10`：新增 `tests/e2e/epub.spec.ts`（3 组真实 Electron Playwright 端到端回归，覆盖 11 类 EPUB 样本矩阵、内嵌封面、书内 `congread-epub://` 图片、多级目录、单书与全库搜索、书签、选区写笔记、冷重启续读、危险样本零脚本执行与零外部网络请求、缺图占位阅读及 6 类非法包零半导入残留）。

## 验证与阻塞

F19-10 端到端矩阵回归（3/3）及完整 `npm run verify` 全部通过（193 文件 2480 项 Vitest、文档测试、88 项 Electron E2E 及搜索基准）。



## 下一步

新建并切换至 `codex/f20-pagination` 分支，推进 [F20-01](docs/tasks/f20-pagination.md)（将 scroll/paged 加入 Reader 设置，明确 TXT/EPUB 支持、PDF 固定页面不参与重排）。

## 持续约束

每次接续先检查并开启持续任务，完成单项或模块后立即继续推进。

用户明确授权将 F15、F16 及后续验证通过的模块分支同步到 GitHub 的 congcn666-ux/CongRead。每项提交后按 AGENTS.md 推送并核对。

减少冗余防御性代码。Electron 测试窗口保持在焦点窗口下一层，不抢焦点。公开仓库排除用户数据和构建产物。按 [项目规则](AGENTS.md) 更新现场。

