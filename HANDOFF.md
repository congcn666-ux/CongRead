# CongRead 开发交接

## 当前任务

分支 `codex/f21-pdf` 准备实现 [F21-06](docs/tasks/f21-pdf.md)，前项实现 `2f34d0e`。

## 工作现场

F21-05 已实现有限 LRU 页面缓存与资源释放（[cache.ts](src/renderer/features/pdf/cache.ts)），集成至 [renderer.ts](src/renderer/features/pdf/renderer.ts)、[PdfCanvasViewport.tsx](src/renderer/features/pdf/PdfCanvasViewport.tsx) 与 [engine.ts](src/renderer/features/pdf/engine.ts)，在单元和千页样本真实引擎测试中验证了页数上限、位图字节上限、`PDFPageProxy.cleanup(true)` 释放与淘汰后准确重绘。

## 验证与阻塞

F21-05 完整 `npm run verify` 通过：类型检查通过，Vitest 201 文件 2,540 项全部通过（含 4 项 LRU 缓存与千页遍历单测），`npm run test:docs` 通过，Electron 端到端 98 项全部通过（含千页样本有限缓存淘汰与真实 `cleanup` 验证），搜索基准 8 组查询全部通过。

## 下一步

实现 [F21-06](docs/tasks/f21-pdf.md)：适合宽度、自定义缩放、单页/连续显示、页码跳转和当前页反馈。在现有按需画布渲染与缓存底座上构建 PDF 阅读视图状态与交互控制（`fit-width` 自适应视口宽度计算、自定义缩放增减/预设、单页与连续滚动模式切换、键盘与输入框页码跳转、当前页/总页数实时反馈及缩放保持阅读页稳定），补齐单元、组件与真实引擎端到端测试。

## 持续约束

每次接续先检查并开启持续任务，完成单项或模块后立即继续推进。

用户明确授权将 F15、F16 及后续验证通过的模块分支同步到 GitHub 的 congcn666-ux/CongRead。每项提交后按 AGENTS.md 推送并核对。

减少冗余防御性代码。Electron 测试窗口保持在焦点窗口下一层，不抢焦点。公开仓库排除用户数据和构建产物。按 [项目规则](AGENTS.md) 更新现场。
