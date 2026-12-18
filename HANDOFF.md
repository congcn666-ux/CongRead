# CongRead 开发交接

## 当前任务

分支 `codex/f21-pdf` 准备实现 [F21-04](docs/tasks/f21-pdf.md)，前项实现 `5750120`。

## 工作现场

F21-03 已完成 PDF 有界文件头探测与 `ImportSource` 契约校验（[probe.ts](src/main/formats/pdf/probe.ts)）、页数/Info-XMP 元数据降级/直接与命名目标层级目录与外链过滤/稳定错误映射（[inspection.ts](src/shared/pdf/inspection.ts)）、引擎摘要入口（[engine.ts](src/renderer/features/pdf/engine.ts)）以及单元与真实引擎端到端测试（[pdf-inspection.test.ts](tests/unit/pdf-inspection.test.ts)、[pdf-engine.spec.ts](tests/e2e/pdf-engine.spec.ts)）。

## 验证与阻塞

F21-03 完整 `npm run verify` 通过：类型检查通过，Vitest 198 文件 2,528 项全部通过（含 23 项新增 PDF 探测/解析/错误映射单测），`npm run test:docs` 通过，Electron 端到端 96 项全部通过（含 3 项真实 PDF.js 专项测试，覆盖命名目标、XMP 降级与加密文档映射），搜索基准 8 组查询全部通过。

## 下一步

实现 [F21-04](docs/tasks/f21-pdf.md)：按需页面画布渲染，只加载可见页附近并取消缩放后的过期任务。设计并实现可视化页面视口调度、渲染任务取消（含缩放/翻页后中断旧 `RenderTask` 并静默吞掉 `RenderingCancelledException`）、仅渲染可见页及其邻近缓冲页，补齐单元/组件与真实 Electron 端到端测试。

## 持续约束

每次接续先检查并开启持续任务，完成单项或模块后立即继续推进。

用户明确授权将 F15、F16 及后续验证通过的模块分支同步到 GitHub 的 congcn666-ux/CongRead。每项提交后按 AGENTS.md 推送并核对。

减少冗余防御性代码。Electron 测试窗口保持在焦点窗口下一层，不抢焦点。公开仓库排除用户数据和构建产物。按 [项目规则](AGENTS.md) 更新现场。
