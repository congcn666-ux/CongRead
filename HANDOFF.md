# CongRead 开发交接

## 当前任务

分支 `codex/f17-library-search` 已完成 [F17-03](docs/tasks/f17-library-search.md)，实现 `a2821b9`。

## 工作现场

`F17-03` 已完成并提交：
- 在 `src/shared/search/contracts.ts` 与 `src/shared/search/validation.ts` 新增有界 `SearchGroups`（`byBook`、`byField`、`truncatedBooks`，上限 `MAX_SEARCH_BOOK_GROUPS = 1_000`），严格校验分组与 `total` 自洽且 `unavailable` 禁止携带分组；
- 在 `src/main/services/search/query-library.ts` 统一按 `bookId` 二进制字典序稳定排序，单次扫描计算全局按书/按类型分组，并在单页体积达到 `MAX_SEARCH_PAGE_BYTES`（1.5 MB）时提前截断并返回 `nextCursor` 实现无损分页；
- 在 `src/shared/validation/ipc.ts`、`src/preload/index.ts`、`src/main/ipc/register-search-ipc.ts` 放开 `search.query` 与 `search.queryCancellable` 支持 `scope: { kind: 'library' }`，同时保持单书与全库双侧严格校验及 `MAX_SEARCH_RESPONSE_BYTES` 防护；
- 更新 `tests/unit/search-contracts.test.ts`、`tests/integration/search-ipc.test.ts`、`tests/integration/search-cancellable-ipc.test.ts`、`tests/e2e/search-indexing.spec.ts`，新增 `tests/integration/library-search-pagination.test.ts`。

## 验证与阻塞

- 通过：类型检查、170 文件全部 Vitest、文档测试、83 项桌面 E2E（含更新后的 `search-indexing.spec.ts` 8 项）、8 组搜索基准。
- 阻塞：无。

## 下一步

立即推进 `F17-04`（返回未完成索引书籍数量和索引状态，不把“未索引”误报为无结果），随后依次推进 `F17-05`（全局搜索入口与 UI）、`F17-06`（按结果类型跳转与失效处理）与 `F17-07`（取消、增量、回收站过滤与 1,000 本目标规模）。

## 持续约束

用户明确授权将 F15、F16 及后续验证通过的模块分支同步到 GitHub 的 congcn666-ux/CongRead。每项提交后按 AGENTS.md 推送并核对。

减少冗余防御性代码。Electron 测试窗口保持在焦点窗口下一层，不抢焦点。公开仓库排除用户数据和构建产物。按 [项目规则](AGENTS.md) 更新现场。
