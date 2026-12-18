# CongRead 开发交接

## 当前任务

分支 `codex/f19-epub` 已完成 [F19-07](docs/tasks/f19-epub.md)，实现 `f9586bb`。

## 工作现场

`asset-protocol.ts`、`store.ts`、`adapter.ts` 与 `EpubReflowView.tsx` / `safe-dom.ts` 已就绪，主进程注册受控 `congread-epub://` 只读图片协议，Renderer 保持沙箱与强化 CSP。

## 验证与阻塞

EPUB 专项 97 项及 npm run verify 通过（2460 项 Vitest、文档、85 项桌面测试和搜索基准）。



## 下一步

推进 F19-08 接入 EPUB 完整导入与阅读闭环（滚动、目录、搜索、书签、批注、进度和重启续读），待运行专项及 npm run verify。

## 持续约束

每次接续先检查并开启持续任务，完成单项或模块后立即继续推进。

用户明确授权将 F15、F16 及后续验证通过的模块分支同步到 GitHub 的 congcn666-ux/CongRead。每项提交后按 AGENTS.md 推送并核对。

减少冗余防御性代码。Electron 测试窗口保持在焦点窗口下一层，不抢焦点。公开仓库排除用户数据和构建产物。按 [项目规则](AGENTS.md) 更新现场。

