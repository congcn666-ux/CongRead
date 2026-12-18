# CongRead 开发交接

## 当前任务

分支 `codex/f17-library-search` 已完成 [F17-04](docs/tasks/f17-library-search.md)，实现 `000bafb`。

## 工作现场

`F17-04` 已完成并提交：
- 在 `src/main/services/search/query-library.ts`、`src/main/services/search/query-worker-client.ts` 与 `src/main/services/search/service.ts` 补齐未完成索引覆盖率归类：
  - 透传 `taskFailed` 至只读查询 Worker 并纳入 `libraryGeneration`，使旧过期缓存叠加失败索引任务准确归入 `failedBooks` 而非 `pendingBooks`；
  - 仅搜 `body` 且缓存处于 `facts-changed` 过期态时可直接复用正文索引，查询其他字段时严格计入未完成/失败覆盖率；
  - `search-cache` 根目录不可用时优雅降级返回 `state: 'unavailable'`、`total: null` 与准确 `failedBooks`/`unsupportedBooks`；
- 新增 `tests/integration/library-search-coverage.test.ts`。

## 验证与阻塞

- 通过：类型检查、171 文件全部 Vitest、文档测试、83 项桌面 E2E（`encoding.spec.ts` 偶发超时经 2 轮复测 4/4 通过）、8 组搜索基准。
- 阻塞：无。

## 下一步

立即推进 `F17-05`（实现全局入口、查询/筛选 UI、加载、空态、失败态与索引提示），随后推进 `F17-06`（按结果类型跳转与已删除/失效结果处理）和 `F17-07`（取消、增量、回收站过滤与 1,000 本目标规模）。

## 持续约束

用户明确授权将 F15、F16 及后续验证通过的模块分支同步到 GitHub 的 congcn666-ux/CongRead。每项提交后按 AGENTS.md 推送并核对。

减少冗余防御性代码。Electron 测试窗口保持在焦点窗口下一层，不抢焦点。公开仓库排除用户数据和构建产物。按 [项目规则](AGENTS.md) 更新现场。
