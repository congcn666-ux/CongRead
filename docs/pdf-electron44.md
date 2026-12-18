# PDF.js 在 Electron 44 中的本地运行验证

F21-01 选用 `pdfjs-dist@6.5.438`。Windows x64、Electron 44.1.1 上已用同一份自建 PDF 验证未打包应用和 Forge 的 ASAR 应用。打包宿主使用 Node.js 24.19.0，保留项目对 24.16.x 的限制。

## 模块与资源

- `src/renderer/features/pdf/engine.ts` 导出 `openPdf(bytes)`。调用方等待 `session.ready`，用完或遇错时在 `finally` 中执行 `await session.close()`。传入的字节先复制再交给独立线程，避免调用方的缓冲区被转移。
- `scripts/build.mjs` 与 Forge 共用 `vite.renderer.config.ts`。构建时从开发依赖中打包浏览器模块，独立入口为 `pdf-engine.js`。书架启动无需加载 PDF 引擎。许可证随构建写入 `licenses/pdfjs-dist.txt`。
- Vite 用 `?url` 输出带内容哈希的 `assets/pdf.worker.min-*.mjs`。通过 `new Worker(url, { type: 'module' })` 和 `PDFWorker.create({ port })` 直接提供线程。关闭时依次销毁加载任务和 PDFWorker，并终止原生线程。引擎与线程文件来自同一个锁定版本。
- Renderer 限制为 `worker-src 'self'`、`script-src 'self'` 和 `object-src 'none'`。无需 CDN、blob worker、动态代码求值或额外的 IPC 权限。只传文档字节，关闭 XFA、Wasm 和 worker 内资源抓取。单图解码上限为 3200 万像素，超限的图像可能无法显示。

## 复现

在仓库根目录使用符合项目打包要求的 Node.js，在 PowerShell 运行以下命令。测试沿用项目后台窗口保护和独立测试数据目录。

```powershell
npm.cmd run test:e2e -- tests/e2e/pdf-engine.spec.ts
npm.cmd run package
$env:CONGREAD_E2E_PACKAGED = '1'
try {
  npx.cmd playwright test tests/e2e/pdf-engine.spec.ts
} finally {
  Remove-Item Env:CONGREAD_E2E_PACKAGED
}
```

## 验证范围

测试核对运行平台、版本、实际 ASAR 状态、后台窗口、许可证内容、本地 worker 地址和释放状态。样本为 180 × 100 的单页文档，预期提取 `CongRead PDF`，画布坐标 (20, 70) 为不透明红色。测试还检查调用方字节保持完整，加载期间页面没有发起 HTTP 或 HTTPS 请求。

未打包测试运行独立构建生成的本地文件。此验证不涵盖热更新服务器、完整阅读界面、复杂字体和图像解码、恶意文件或大文档资源上限，这些能力需以各自专项结果为准。
