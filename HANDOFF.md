# CongRead 开发交接

## 当前任务

分支 `codex/f17-library-search` 已完成 [F17-06](docs/tasks/f17-library-search.md)，实现 `9c10374`。

## 工作现场

`F17-06` 已完成并提交：
- 在 `src/renderer/stores/app-store.ts` 新增 `ReaderLaunchTarget`、`openBookWithTarget` 与 `consumePreloadedBook`，跳转前预检书籍并零重复读取；
- 在 `src/renderer/pages/LibraryPage.tsx` 与 `src/renderer/pages/LibrarySearchPage.tsx` 拦截已移入回收站或已删除的书籍（`BOOK_NOT_FOUND`），留在搜索页展示失效告警并自动刷新书架与搜索结果；
- 在 `src/renderer/pages/ReaderPage.tsx`、`src/renderer/features/annotations/AnnotationPanel.tsx` 与 `src/renderer/styles/app.css` 实现跨类型跳转（元数据打开书、正文/章节校验偏移直达定位、书签定位并展开书签栏、笔记定位并展开批注栏高亮目标条目），处理失效偏移、孤立书签与已删除/修改批注；
- 扩展 `tests/component/library-search.test.tsx` 并新增 `tests/e2e/library-search.spec.ts`。

## 验证与阻塞

- 通过：`npm run verify`（类型检查、172 文件 2321 项 Vitest、文档测试、84 项桌面 E2E、8 组搜索基准）。
- 阻塞：无。

## 下一步

立即推进 `F17-07`（测试快速查询取消、增量更新可见性、回收站过滤与 1,000 本目标规模），验证通过后勾完 F17 模块完成标准与 `docs/tasks/progress.md`，随后切出 `codex/f18-backup-restore` 推进 F18。

## 持续约束

用户明确授权将 F15、F16 及后续验证通过的模块分支同步到 GitHub 的 congcn666-ux/CongRead。每项提交后按 AGENTS.md 推送并核对。

减少冗余防御性代码。Electron 测试窗口保持在焦点窗口下一层，不抢焦点。公开仓库排除用户数据和构建产物。按 [项目规则](AGENTS.md) 更新现场。
