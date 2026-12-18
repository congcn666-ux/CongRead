# CongRead 开发交接

## 当前任务

分支 `codex/f21-pdf` 准备实现 [F21-07](docs/tasks/f21-pdf.md)，前项实现 `8293f8a`。

## 工作现场

F21-06 已实现 PDF 适合宽度与自定义缩放、单页/连续虚拟滚动显示、页码跳转校验与实时当前页反馈（[view-state.ts](src/renderer/features/pdf/view-state.ts)、[PdfReaderView.tsx](src/renderer/features/pdf/PdfReaderView.tsx)、[pdf-view.css](src/renderer/features/pdf/pdf-view.css)、[engine.ts](src/renderer/features/pdf/engine.ts)），并补齐单元、组件与真实引擎测试（[pdf-view-state.test.ts](tests/unit/pdf-view-state.test.ts)、[pdf-reader-view.test.tsx](tests/unit/pdf-reader-view.test.tsx)、[pdf-engine.spec.ts](tests/e2e/pdf-engine.spec.ts)）。

## 验证与阻塞

F21-06 完整 `npm run verify` 通过：类型检查通过，Vitest 203 文件 2,545 项全部通过（含 3 项视图状态单测、2 项 `PdfReaderView` 组件测试），`npm run test:docs` 通过，Electron 端到端 99 项全部通过（含适合宽度、旋转页缩放、步进缩放与连续跳页真实引擎验证），搜索基准 8 组查询全部通过。

## 下一步

实现 [F21-07](docs/tasks/f21-pdf.md)：文字层选择/复制和逐页文本索引；无文字层时标记扫描型且不提供 OCR。设计并实现：1) 逐页可见文字提取与文档文字层探测（`extractPdfPageText` / `indexPdfDocumentText`，支持增量/取消与扫描型判定 `isScanned`）；2) 页面文字层叠放组件（透明可选定位文本节点，按视口变换对齐画布、支持鼠标选区与 Ctrl+C 复制、绝不覆盖画布且无文字层时给出“扫描型 PDF，不包含可搜索或可复制的文字层（不提供 OCR）”明确提示）；3) 补齐单元、组件与真实 Electron 引擎（含文字型、扫描型、嵌入 Type3 字体、旋转页与千页样本）测试。

## 持续约束

每次接续先检查并开启持续任务，完成单项或模块后立即继续推进。

用户明确授权将 F15、F16 及后续验证通过的模块分支同步到 GitHub 的 congcn666-ux/CongRead。每项提交后按 AGENTS.md 推送并核对。

减少冗余防御性代码。Electron 测试窗口保持在焦点窗口下一层，不抢焦点。公开仓库排除用户数据和构建产物。按 [项目规则](AGENTS.md) 更新现场。
