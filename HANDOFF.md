# CongRead 开发交接

## 当前任务

分支 `codex/f19-epub` 已完成 [F19-04](docs/tasks/f19-epub.md)，实现 `bf7e783`。

## 工作现场

resources.ts 规范化包内路径及片段，OPF 与导航使用统一解析。资源查询仅能访问当前书籍清单声明的内部文件。

## 验证与阻塞

EPUB 专项 79 项及 npm run verify 通过（2442 项 Vitest、文档、85 项桌面测试和搜索基准）。



## 下一步

推进 F19-05 HTML/CSS 净化，待运行专项及 npm run verify。

## 持续约束

每次接续先检查并开启持续任务，完成单项或模块后立即继续推进。

用户明确授权将 F15、F16 及后续验证通过的模块分支同步到 GitHub 的 congcn666-ux/CongRead。每项提交后按 AGENTS.md 推送并核对。

减少冗余防御性代码。Electron 测试窗口保持在焦点窗口下一层，不抢焦点。公开仓库排除用户数据和构建产物。按 [项目规则](AGENTS.md) 更新现场。

