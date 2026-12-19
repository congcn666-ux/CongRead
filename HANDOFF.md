# CongRead 开发交接

## 当前任务

分支 `codex/f22-auto-update`，且 `main` 已快进到同一提交。F22-01 至 F22-11 已完成，[总进度](docs/tasks/progress.md) 的全版本收尾五项已按验证勾选。前项实现 `e98e9b6`。[F22 清单](docs/tasks/f22-auto-update.md) 的第三条完成标准因发布验证受外部阻塞而未勾选，故 F22 模块和 1.0.0 发布保持未完成。

未签名测试版已作为 GitHub 预发布 `v0.2.0-preview` 公开。README 已按当前功能范围更新，提交 `63c7381`。用户要求的分支合并检查和公开文件检查已完成。

## 工作现场

README 现写明 TXT、EPUB、PDF、安装包名称、使用限制和自动更新尚未开通，并去掉「MVP 决策」「后续版本设计」。`package.json` 描述已同步。`tests/docs.test.mjs` 校验这些公开说明。

分支核对：`origin/main` 与 `codex/f22-auto-update` 在本次提交前均为 `9e200d0`。`codex/f05` 至 `codex/f21`、`codex/public-repository-hygiene`、本地 `master` 和 `congcn666-ux/trumpetfish` 相对当时的 `main` 超前 0 个提交。GitHub 默认分支是 `main`。

公开文件核对：跟踪 647 个文件，无被忽略却仍跟踪的文件。GitHub 根目录未见构建产物、证书或用户书库。预发布附件只有安装包和便携 ZIP。仓库尚无许可证。`HANDOFF.md`、`AGENTS.md`、`docs/prompt.md` 和 `docs/tasks` 是开发文档，不含密钥或用户路径。

## 验证与阻塞

README 改动后的完整 `npm run verify` 通过，含类型、224 文件 2655 项 Vitest、文档、104 项桌面回归和搜索基准。搜索最大 151 ms，未放宽 300 ms 门槛。`npm run test:gitignore` 通过。

外部阻塞不变：当前版本 0.2.0，无 Authenticode 证书和生产 HTTPS 更新源。正式签名、生产源、签名安装包的真实升级与回滚、版本号改为 1.0.0 均未执行，因此 F22 模块和 1.0.0 发布不勾选。

## 下一步

将本交接提交后推送到 `origin`，再快进 `main`，并补上 GitHub 仓库简介。不使用强制推送。F22 第三条完成标准继续保持未勾选。许可证需用户选定后再添加。

## 持续约束

每次接续先检查并开启持续任务，完成单项或模块后立即继续推进。

用户明确授权将 F15、F16 及后续验证通过的模块分支同步到 GitHub 的 congcn666-ux/CongRead。每项提交后按 AGENTS.md 推送并核对。

减少冗余防御性代码。Electron 测试窗口保持在焦点窗口下一层，不抢焦点。公开仓库排除用户数据和构建产物。按 [项目规则](AGENTS.md) 更新现场。

可以并行且互不干扰的调查、审阅或准备工作，交给与当前主代理相同模型和思考强度的子代理，不为子代理另行指定模型。子代理不得与主代理或其他子代理同时修改同一文件，也不得并行运行会互相抢占资源的完整验证或桌面测试。重写本文件时保留本条。
