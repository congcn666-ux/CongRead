# CongRead 开发交接

## 当前任务

分支 `codex/f17-library-search` 已完成 [F17-05](docs/tasks/f17-library-search.md)，实现 `3cd495b`。

## 工作现场

`F17-05` 已完成并提交：
- 在 `src/renderer/pages/LibraryPage.tsx` 接入「全库搜索」全局入口按钮与 `Ctrl/Cmd+Shift+F` 快捷键，打开时暂停书架拖拽监听，返回时恢复按钮焦点；
- 新增 `src/renderer/pages/LibrarySearchPage.tsx` 与 `src/renderer/styles/library-search.css`（全部使用主题 CSS 变量适配浅色/深色/护眼）：
  - 复用 `searchQueryDispatcher` 实现防抖与取消，支持按 7 类内容类型、书籍、格式筛选，按书籍/按类型/顺序视图切换与分页加载更多；
  - 纯文本 `<mark>` 安全渲染高亮；
  - 清晰区分 `unavailable`、`partial`（含 0 命中）与 `ready` 无结果状态，不把未索引误报为无结果；
- 新增 `tests/component/library-search.test.tsx`。

## 验证与阻塞

- 通过：`npm run verify`（类型检查、172 文件 2320 项 Vitest、文档测试、83 项桌面 E2E、8 组搜索基准）。
- 阻塞：无。

## 下一步

立即推进 `F17-06`（根据结果类型跳转书籍、Reader Locator 或批注详情，处理已删除/失效结果），随后推进 `F17-07`（取消、增量更新可见性、回收站过滤与 1,000 本目标规模）。

## 持续约束

用户明确授权将 F15、F16 及后续验证通过的模块分支同步到 GitHub 的 congcn666-ux/CongRead。每项提交后按 AGENTS.md 推送并核对。

减少冗余防御性代码。Electron 测试窗口保持在焦点窗口下一层，不抢焦点。公开仓库排除用户数据和构建产物。按 [项目规则](AGENTS.md) 更新现场。
