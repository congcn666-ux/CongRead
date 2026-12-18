# CongRead 开发交接

## 当前任务

分支 `codex/f21-pdf` 正在实现 [F21-02](docs/tasks/f21-pdf.md)，前项实现 `e0a1287`。

## 工作现场

F21-02 [样本说明](tests/fixtures/pdf/README.md)。八类自建 PDF 已用 [PDF.js 引擎](docs/pdf-electron44.md)在未打包版与 ASAR 验证。打包宿主用 Node 24.19.0。

## 验证与阻塞

F21-02 完整 npm run verify 通过，含类型检查、2505 项 Vitest、文档、95 项 Electron E2E 和搜索基准。结构单测 9 项，未打包与 ASAR 专项各 2 项通过。



## 下一步

F21-03 实现 PDF 文件头探测、页数、元数据和目录解析及稳定错误映射。专项及 npm run verify 待运行。

## 持续约束

每次接续先检查并开启持续任务，完成单项或模块后立即继续推进。

用户明确授权将 F15、F16 及后续验证通过的模块分支同步到 GitHub 的 congcn666-ux/CongRead。每项提交后按 AGENTS.md 推送并核对。

减少冗余防御性代码。Electron 测试窗口保持在焦点窗口下一层，不抢焦点。公开仓库排除用户数据和构建产物。按 [项目规则](AGENTS.md) 更新现场。

