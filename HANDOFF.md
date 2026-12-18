# CongRead 开发交接

## 当前任务

分支 `codex/f21-pdf` 准备实现 [F21-05](docs/tasks/f21-pdf.md)，前项实现 `368a33d`。

## 工作现场

F21-04 已实现按需页面画布渲染与过期任务取消（[renderer.ts](src/renderer/features/pdf/renderer.ts)、[PdfCanvasViewport.tsx](src/renderer/features/pdf/PdfCanvasViewport.tsx)、[pdf-view.css](src/renderer/features/pdf/pdf-view.css)），已由 [engine.ts](src/renderer/features/pdf/engine.ts) 导出且不增大主应用启动包；预留了 `loadPage` 注入挂钩供 F21-05 接入有限 LRU 页面缓存。

## 验证与阻塞

F21-04 完整 `npm run verify` 通过：类型检查通过，Vitest 200 文件 2,536 项全部通过（含 6 项按需渲染控制器单测、2 项 StrictMode 画布视口组件测试），`npm run test:docs` 通过，Electron 端到端 97 项全部通过（含千页按需渲染、缩放取消与旋转页真实引擎验证），搜索基准 8 组查询全部通过。

## 下一步

实现 [F21-05](docs/tasks/f21-pdf.md)：有限 LRU 页面缓存和资源释放，用大页数样本验证内存上限。设计并实现有界页对象与画布像素预算的 LRU 缓存（驱逐时调用 `page.cleanup()` 释放底层页资源、支持固定/保护当前窗口页不被误驱逐、销毁时全量释放），接入 `PdfPageRenderController`，并用 1,000 页样本在单元测试与真实 Electron 引擎中验证缓存条目数与像素内存上限。

## 持续约束

每次接续先检查并开启持续任务，完成单项或模块后立即继续推进。

用户明确授权将 F15、F16 及后续验证通过的模块分支同步到 GitHub 的 congcn666-ux/CongRead。每项提交后按 AGENTS.md 推送并核对。

减少冗余防御性代码。Electron 测试窗口保持在焦点窗口下一层，不抢焦点。公开仓库排除用户数据和构建产物。按 [项目规则](AGENTS.md) 更新现场。
