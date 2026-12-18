# CongRead 开发交接

## 当前任务

分支 `codex/f21-pdf` 准备实现 [F21-09](docs/tasks/f21-pdf.md)，前项实现 `1a59884`。

## 工作现场

F21-08 已完成 PDF Locator 构造/归一化坐标/Quote/重定位（[locator.ts](src/renderer/features/pdf/locator.ts)）、Main 进程 PDF 适配器与受控副本存储（[adapter.ts](src/main/formats/pdf/adapter.ts)、[store.ts](src/main/formats/pdf/store.ts)）、导入/崩溃恢复/SQLite 进度持久化与 IPC 进度校验接入、懒加载 PDF 会话组件 [PdfBookView.tsx](src/renderer/features/pdf/PdfBookView.tsx) 与 [ReaderPage.tsx](src/renderer/pages/ReaderPage.tsx) 重启续读闭环，补齐单元/集成/桌面续读端到端测试（[pdf-progress-locator.test.ts](tests/unit/pdf-progress-locator.test.ts)、[pdf-import-and-progress.test.ts](tests/integration/pdf-import-and-progress.test.ts)、[pdf-resume.spec.ts](tests/e2e/pdf-resume.spec.ts)）。

## 验证与阻塞

F21-08 完整 `npm run verify` 通过：类型检查通过，Vitest 206 文件 2,554 项全部通过（含 3 项 PDF Locator 单测、2 项导入/续读/恢复集成测试），`npm run test:docs` 通过，Electron 端到端 101 项全部通过（含完整本地导入 PDF、翻页、保存 Locator、冷重启续读端到端测试），搜索基准 8 组查询全部通过。

## 下一步

实现 [F21-09](docs/tasks/f21-pdf.md)：接入目录、搜索、书签和按页码/选区保存的批注。需调研 `EpubChapterPanel`、`BookSearchPanel`、`BookmarkButton`/`BookmarkPanel`、`SelectionToolbar`/`AnnotationPanel`/`annotations-repository.ts`/`annotation-handlers.ts`，把 PDF 内置层级目录、逐页全文搜索（含扫描型 PDF 明确无文字层提示）、PDF 书签保存/跳转/删除，以及按页码与归一化选区坐标保存/展示/跳转的划线与笔记完整接入 `ReaderPage` 与持久化层，并补齐单元、集成与端到端测试。

## 持续约束

每次接续先检查并开启持续任务，完成单项或模块后立即继续推进。

用户明确授权将 F15、F16 及后续验证通过的模块分支同步到 GitHub 的 congcn666-ux/CongRead。每项提交后按 AGENTS.md 推送并核对。

减少冗余防御性代码。Electron 测试窗口保持在焦点窗口下一层，不抢焦点。公开仓库排除用户数据和构建产物。按 [项目规则](AGENTS.md) 更新现场。
