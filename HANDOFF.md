# CongRead 开发交接

## 当前任务

分支 `codex/f22-auto-update`，准备 [F22-02](docs/tasks/f22-auto-update.md)，前项实现 `ca85afb`。

## 工作现场

F22-01 已配置 Forge 和 Squirrel 签名、稳定通道和构建期公开策略 CONGREAD_STABLE_RELEASE，见 [发布方案](docs/windows-release.md)。scripts/build.mjs 注入空策略。主进程可复用 verifyWindowsSignature。

## 验证与阻塞

F22-01 完整 npm run verify 通过，含类型、210 文件 2592 项 Vitest、文档、104 项桌面回归和搜索基准。npm run test:gitignore 和发布专项 27 项通过。Node 24.19.0 普通 Windows x64 打包通过，产物 NotSigned。使用本机签名 Node 验证匹配与错配指纹。当前版本 0.2.0，未提供生产源及签名配置，正式签名、生产源和发布验收未执行。系统 Node 24.16.0 不适用于打包。

## 下一步

按 F22-02 为主进程建立更新源选择逻辑，开发、测试及未签名构建禁用真实更新。测试仅允许注入模拟源，禁止连接生产源。补测试并运行 npm run verify。

## 持续约束

每次接续先检查并开启持续任务，完成单项或模块后立即继续推进。

用户明确授权将 F15、F16 及后续验证通过的模块分支同步到 GitHub 的 congcn666-ux/CongRead。每项提交后按 AGENTS.md 推送并核对。

减少冗余防御性代码。Electron 测试窗口保持在焦点窗口下一层，不抢焦点。公开仓库排除用户数据和构建产物。按 [项目规则](AGENTS.md) 更新现场。
