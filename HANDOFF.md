# CongRead 开发交接

## 当前任务

分支 `codex/f17-library-search` 已完成 [F17-02](docs/tasks/f17-library-search.md)，实现 `6537097`。

## 工作现场

`F17-02` 已完成并提交：
- 在 `src/shared/search/contracts.ts` 与 `src/shared/search/validation.ts` 新增可选 `filters.bookIds` 契约与冻结校验，保持未传时与既有 DTO 兼容；
- 提取 `matchesBookFilters` 共享于单书、全库与 `SearchService`，绑定 `bookIds` 至分页指纹，并在指定 `bookIds` 时仅按合法 ID 排序读取避免全库枚举；
- 在 `src/main/db/chapters-repository.ts` 与 `src/main/services/search/chapter-sources.ts` 补齐 `getSearchPage`，确保 `includeDeleted: true` 可检索已索引回收站书籍而普通章节接口仍保持 `unsupported`；
- 扩展 `tests/unit/search-contracts.test.ts` 与新增 `tests/integration/library-search-filters.test.ts`。

## 验证与阻塞

- 通过：`npm run verify`（类型检查、169 文件 2309 项 Vitest、文档测试、83 项桌面 E2E、8 组搜索基准）。
- 阻塞：无。

## 下一步

立即推进 `F17-03`（实现分页、按书籍/类型分组和稳定排序，限制片段与总返回大小，并放开 IPC 支持 `scope: { kind: 'library' }`），随后依次推进 `F17-04`、`F17-05`、`F17-06`、`F17-07`。

## 持续约束

用户明确授权将 F15、F16 及后续验证通过的模块分支同步到 GitHub 的 congcn666-ux/CongRead。每项提交后按 AGENTS.md 推送并核对。

减少冗余防御性代码。Electron 测试窗口保持在焦点窗口下一层，不抢焦点。公开仓库排除用户数据和构建产物。按 [项目规则](AGENTS.md) 更新现场。
