# CongRead 开发交接

## 当前任务

分支 `codex/f20-pagination` 接续 [F20-03](docs/tasks/f20-pagination.md)，前项实现 `d369f20`。

## 工作现场

已完成 F20-02 动态分页核心引擎（`src/renderer/features/pagination/`）：基于容器视口尺寸与排版行盒计算页断点与裁剪高度、支持可取消的分片计算、并在 `ReaderPage` 接入 `paged` 视口与页码状态条，不将易失页码写入领域数据。

## 验证与阻塞

F20-02 完整 npm run verify 通过，含类型检查、2492 项 Vitest、文档、88 项 Electron E2E 和搜索基准。



## 下一步

F20-03 实现上下页与边界状态，保持 Locator 接口。专项测试及 npm run verify 待运行。

## 持续约束

每次接续先检查并开启持续任务，完成单项或模块后立即继续推进。

用户明确授权将 F15、F16 及后续验证通过的模块分支同步到 GitHub 的 congcn666-ux/CongRead。每项提交后按 AGENTS.md 推送并核对。

减少冗余防御性代码。Electron 测试窗口保持在焦点窗口下一层，不抢焦点。公开仓库排除用户数据和构建产物。按 [项目规则](AGENTS.md) 更新现场。

