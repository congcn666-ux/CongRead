# CongRead 开发交接

## 当前任务

分支 `codex/f20-pagination` 接续 [F20-07](docs/tasks/f20-pagination.md)，前项实现 `dbf45e0`。

## 工作现场

F20-06 仅在最新分页计算完成后按 Locator 恢复。TXT 真实窗口验证字号变化、连续缩放和原文位置，组件测试覆盖过期帧。

## 验证与阻塞

F20-06 完整 npm run verify 通过，含类型检查、2495 项 Vitest、文档、88 项 Electron E2E 和搜索基准。



## 下一步

F20-07 覆盖 TXT 与 EPUB 首尾页、超长段落、图片、快速缩放和连续操作。专项及 npm run verify 待运行。

## 持续约束

每次接续先检查并开启持续任务，完成单项或模块后立即继续推进。

用户明确授权将 F15、F16 及后续验证通过的模块分支同步到 GitHub 的 congcn666-ux/CongRead。每项提交后按 AGENTS.md 推送并核对。

减少冗余防御性代码。Electron 测试窗口保持在焦点窗口下一层，不抢焦点。公开仓库排除用户数据和构建产物。按 [项目规则](AGENTS.md) 更新现场。

