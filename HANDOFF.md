# CongRead 开发交接

## 当前任务

分支 `codex/f17-library-search` 已完成 [F17-01](docs/tasks/f17-library-search.md)，实现 `1ce1b77`。

## 工作现场

`F17-01` 已完成并提交：
- 补齐 `author` 与 `bookmark` 进入搜索来源、全量构建、重建、增量维护、编码切换索引与深校验；书签增删通知 `onSearchSourceCommitted`；
- 仅查询 `body` 且正文 `contentHash`/版本有效时，不因元数据/书签增量更新（`facts-changed`）阻断书内正文搜索；
- 新增 `src/main/services/search/query-library.ts`，在单只读查询 Worker 与 `SearchService` 打通 `scope: { kind: 'library' }` 跨书统一检索书名、作者、标签、章节、正文、书签和笔记全部 7 类字段。

## 验证与阻塞

- 通过：`npm run verify`（类型检查、2307 项 Vitest、文档测试、83 项桌面回归测试、8 组搜索基准）。
- 阻塞：无。

## 下一步

立即推进 `F17-02`（实现按类型、书籍和格式筛选，默认排除 `deletedAt` 非空书籍），随后依次推进 `F17-03`（分页、分组、稳定排序、响应上限与 IPC 放开）、`F17-04`（未完成索引数量与状态）、`F17-05`（全库搜索 UI）、`F17-06`（按结果类型跳转与失效处理）与 `F17-07`（取消、增量、回收站过滤与 1,000 本目标规模）。

## 持续约束

用户明确授权将 F15、F16 及后续验证通过的模块分支同步到 GitHub 的 congcn666-ux/CongRead。每项提交后按 AGENTS.md 推送并核对。

减少冗余防御性代码。Electron 测试窗口保持在焦点窗口下一层，不抢焦点。公开仓库排除用户数据和构建产物。按 [项目规则](AGENTS.md) 更新现场。
