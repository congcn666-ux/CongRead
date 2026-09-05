# Electron 44 SQLite / FTS5 技术尖峰

## 结论

CongRead 使用 Electron 44 自带的 `node:sqlite` `DatabaseSync`，不引入第三方 SQLite 驱动或原生扩展。正文仍保存在应用管理的文件中，结构化数据由 Main 进程访问 SQLite。

这条路径不需要 `electron-rebuild`：SQLite 随 Electron 的 Node 运行时提供，不产生额外 `.node` 二进制，也没有 ABI 重建步骤。连接始终以 `allowExtension: false` 创建，FTS5 使用 Electron 内置 SQLite 功能。

仓库声明 Node.js `>=24.12.0`，因为连接层会使用该版本起提供的 defensive 模式。Node.js 24.16.x 存在 Electron Packager 上游回归，package/make 门禁会单独拒绝该版本；这不是对其他补丁版本的外推。实际验证成功的打包宿主为 Node.js 24.19.0，Electron 环境为 44.1.1（Node.js 24.19.0、SQLite 3.53.3）。

## 可重复验证

```text
npm run test:sqlite
npx electron scripts/sqlite-smoke.mjs
npm run package -- --platform=win32 --arch=x64
```

前两项分别验证开发机 Node 和 Electron 运行时能够创建内存库、创建 FTS5 虚表、参数化写入并查询。第三项先检查宿主 Node.js 不低于 24.12.0 且不是已知异常的 24.16.x，再生成启用 ASAR 的 Windows x64 包；`make` 使用同一门禁。打包后使用唯一安全 token 启动 `CongRead.exe`，应用只在显式 `CONGREAD_E2E_MODE=1` 时把结果以独占创建方式写入 Electron 的临时目录；token 不接受路径分隔符、扩展名或 `..`，因此该验证入口不能覆盖任意文件。

## 2026-09-04 验证记录

- `npm run test:sqlite`：通过；宿主 Node.js 24.16.0 / SQLite 3.53.0 / FTS5（数据库开发 smoke；该宿主版本不用于打包）。
- `npx electron scripts/sqlite-smoke.mjs`：通过并自行退出；Electron 44.1.1 / Node.js 24.19.0 / SQLite 3.53.3 / Windows x64 / FTS5。
- 宿主 Node.js 24.16.0 运行 Forge CLI、Forge Core API 和底层 Electron Packager 均在解压 Electron ZIP 的最终阶段提前退出（返回 0、无 `out`），与 Electron Forge [#4277](https://github.com/electron/forge/issues/4277) 和 [#4282](https://github.com/electron/forge/issues/4282) 的上游回归一致；package/make 现会对 24.16.x 显式返回非零。
- 使用 Node.js 24.19.0 执行 `node node_modules/@electron-forge/cli/dist/electron-forge.js package --platform=win32 --arch=x64`：通过；生成 ASAR 打包的 Windows x64 `CongRead.exe`（245,289,472 bytes）和 `app.asar`（802,811 bytes）。在满足仓库 Node 门禁的环境中，等价命令为 `npm run package -- --platform=win32 --arch=x64`。
- 打包后的 `CongRead.exe` 安全自检：通过；退出码 0，结果由打包主进程写入系统临时目录，报告 Electron 44.1.1 / Node.js 24.19.0 / SQLite 3.53.3 / Windows x64 / `isPackaged=true` / `asar=true` / FTS5。

验证输出只包含 Electron、Node.js、SQLite、CPU 架构、`isPackaged`、ASAR、FTS5 状态和固定测试字符串，不包含正文、笔记或用户原始路径。
