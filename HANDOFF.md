# CongRead 开发交接

## 当前任务

分支 `codex/f21-pdf` 准备实现 [F21-08](docs/tasks/f21-pdf.md)，前项实现 `6ab3709`。

## 工作现场

F21-07 已实现 PDF 逐页文本提取、2D 变换投影与扫描型判定（[text-layer.ts](src/renderer/features/pdf/text-layer.ts)），并接入页面文字层选择复制、LRU 页对象复用与无 OCR 降级提示（[PdfReaderView.tsx](src/renderer/features/pdf/PdfReaderView.tsx)、[renderer.ts](src/renderer/features/pdf/renderer.ts)、[pdf-view.css](src/renderer/features/pdf/pdf-view.css)、[engine.ts](src/renderer/features/pdf/engine.ts)），补齐单元/组件与真实引擎测试（[pdf-text-layer.test.tsx](tests/unit/pdf-text-layer.test.tsx)、[pdf-engine.spec.ts](tests/e2e/pdf-engine.spec.ts)）。

## 验证与阻塞

F21-07 完整 `npm run verify` 通过：类型检查通过，Vitest 204 文件 2,549 项全部通过（含 4 项文字层/扫描型/选区测试），`npm run test:docs` 通过，Electron 端到端 100 项全部通过（含文字型、扫描型无 OCR、嵌入字形、90° 旋转页投影与真实 Chromium DOM 选区复制验证），搜索基准 8 组查询全部通过。

## 下一步

实现 [F21-08](docs/tasks/f21-pdf.md)：实现 PDF Locator 的页码、归一化坐标和 quote，接入进度与重启续读。需调研当前导入、书架、书籍打开、进度保存与重启续读的 Main/Preload/Renderer 完整链路，打通 PDF 格式接入（PDF 导入与副本存储、打开 PDF 读取字节、`PdfReaderView` 在 `ReaderPage` 中的接入、PDF Locator 页码/归一化坐标/quote 生成与恢复、以及进度持久化与重启续读），补齐单元、集成与端到端测试。

## 持续约束

每次接续先检查并开启持续任务，完成单项或模块后立即继续推进。

用户明确授权将 F15、F16 及后续验证通过的模块分支同步到 GitHub 的 congcn666-ux/CongRead。每项提交后按 AGENTS.md 推送并核对。

减少冗余防御性代码。Electron 测试窗口保持在焦点窗口下一层，不抢焦点。公开仓库排除用户数据和构建产物。按 [项目规则](AGENTS.md) 更新现场。
