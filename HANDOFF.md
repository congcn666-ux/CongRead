# CongRead 开发交接

## 当前任务

分支 `codex/f15-metadata-covers`，继续 [F15 书籍信息与封面管理](docs/tasks/f15-metadata-covers.md) 的 `F15-06`。F15-05 实现 `9493a7a`，验证记录 `047e395`。按 [总进度](docs/tasks/progress.md) 顺序推进。

## 工作现场

F15-06 尚未提交。已有元数据编辑弹窗、书架缩略图按需加载、窗口内暂存封面及保存相关改动。模块文件已补设计说明，任务仍未勾选。检查暂存区及未跟踪的 cover-handler.ts、BookCover.tsx、MetadataDialog.tsx、metadata.css 和对应单元、组件测试，普通 git diff 不包含新增文件内容。

## 验证与阻塞

配置交接时，当前工作树的类型检查、2261 项 Vitest、文档测试及两项 book-metadata 桌面测试通过。`npm run verify` 在桌面测试阶段中断（77/78 通过，千本书架 334 ms，要求低于 300 ms）。单独执行 `npx playwright test tests/e2e/library-organization.spec.ts:177 --repeat-each=2` 两次均通过，补跑 `npm run test:search-benchmark` 通过。F15-06 尚未逐项验收，提交前重新运行完整验证。

## 下一步

逐项检查编辑、预览、恢复、保存失败回滚和损坏封面降级，补齐缺口。验证通过后只提交 F15-06 相关改动，另行记账，再进入 F15-07 的搜索索引增量更新及路径隐私检查。

## 持续约束

减少冗余防御性代码。Electron 测试窗口保持在焦点窗口下一层，不抢焦点。公开仓库排除用户数据和构建产物。按 [项目规则](AGENTS.md) 更新现场。
