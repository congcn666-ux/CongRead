# CongRead 开发交接

## 当前任务

分支 `codex/f19-epub` 已完成 [F19-03](docs/tasks/f19-epub.md)，实现 `ff7f2ac`。

## 工作现场

使用已锁定的 saxes 解析有大小、深度和节点数量限制的 XML，按 OPF spine 排序并解析 EPUB 2 NCX 和 EPUB 3 导航。

## 验证与阻塞

EPUB 专项 51 项及 npm run verify 通过（2414 项 Vitest、文档、85 项桌面测试和搜索基准）。



## 下一步

推进 F19-04 包内资源路径解析，待运行专项及 npm run verify。

## 持续约束

每次接续先检查并开启持续任务，完成单项或模块后立即继续推进。

用户明确授权将 F15、F16 及后续验证通过的模块分支同步到 GitHub 的 congcn666-ux/CongRead。每项提交后按 AGENTS.md 推送并核对。

减少冗余防御性代码。Electron 测试窗口保持在焦点窗口下一层，不抢焦点。公开仓库排除用户数据和构建产物。按 [项目规则](AGENTS.md) 更新现场。

