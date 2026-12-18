# CongRead 开发交接

## 当前任务

分支 `codex/f19-epub` 已完成 [F19-05](docs/tasks/f19-epub.md)，实现 `d4cc2f5`。

## 工作现场

`css.ts` 与 `sanitize.ts` 完成 EPUB CSS 词法净化作用域隔离与 XHTML 白名单净化，拦截脚本、表单、内联事件、危险协议与远程资源，安全保留正文、书内链接与包内光栅图片，并识别缺图。

## 验证与阻塞

EPUB 专项 85 项及 npm run verify 通过（2448 项 Vitest、文档、85 项桌面测试和搜索基准）。



## 下一步

推进 F19-06 生成可见文字 SearchDocument、层级目录与 CFI/spine Locator，待运行专项及 npm run verify。

## 持续约束

每次接续先检查并开启持续任务，完成单项或模块后立即继续推进。

用户明确授权将 F15、F16 及后续验证通过的模块分支同步到 GitHub 的 congcn666-ux/CongRead。每项提交后按 AGENTS.md 推送并核对。

减少冗余防御性代码。Electron 测试窗口保持在焦点窗口下一层，不抢焦点。公开仓库排除用户数据和构建产物。按 [项目规则](AGENTS.md) 更新现场。

