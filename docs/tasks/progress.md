# CongRead V1 模块进度

勾选规则：只有对应模块文件内所有任务及完成标准都已勾选，并且验证全部通过、已有独立 commit 时，才勾选模块。推荐按列表顺序执行；标注依赖的模块不得提前开始。

## 0.2.0：数据与阅读体验

- [x] [00 共享领域、Locator 与 IPC 契约](./00-domain-locator-ipc.md)
- [x] [01 SQLite、Repository V2 与 MVP 数据迁移](./01-storage-migration.md)（完成：`d62b9b4`）
- [x] [02 后台任务协调器](./02-background-tasks.md)（完成：`50feb1a`）
- [x] [03 格式适配器与统一导入流水线](./03-format-import-pipeline.md)（完成：`1e227f8`）
- [x] [04 搜索索引底座](./04-search-index.md)（完成：`4e54ec4`）
- [x] [F01 章节识别与目录](./f01-chapters.md)（完成：`516d3ad`）
- [x] [F02 当前书籍全文搜索](./f02-book-search.md)（完成：`054df03`）
- [x] [F03 书签](./f03-bookmarks.md)（完成：`a1ab237`）
- [x] [F04 深色模式与阅读主题](./f04-themes.md)（完成：`26e7104`）
- [x] [F05 更多排版设置](./f05-typography.md)（完成：`3988ee3`）
- [x] [F06 键盘快捷键与阅读控制](./f06-shortcuts.md)（完成：`4a24c1f`）
- [x] [F07 沉浸式阅读与全屏模式](./f07-immersive-fullscreen.md)（完成：`99deecf`）
- [x] [F08 乱码修复与编码切换](./f08-encoding.md)（完成：`3f1ca57`）

## 0.3.0：个人书库与笔记

- [x] [F09 划线与笔记](./f09-annotations.md)（完成：`a00f8a0`）
- [x] [F10 笔记与摘录导出](./f10-export.md)（完成：`3f61f5a`）
- [x] [F11 书架分类与标签](./f11-library-organization.md)（完成：`93b2cde`）
- [x] [F12 阅读统计](./f12-reading-stats.md)（完成：`7704f36`）
- [x] [F13 批量导入与文件夹扫描](./f13-batch-import.md)（完成：`792f9bc`）
- [x] [F14 拖拽导入](./f14-drag-drop.md)（完成：`1e5b5b5`）
- [x] [F15 书籍信息与封面管理](./f15-metadata-covers.md)
- [x] [F16 回收站与撤销删除](./f16-trash.md)（完成：`db33415`）
- [x] [F17 全书库统一搜索](./f17-library-search.md)（完成：`fa24508`）
- [x] [F18 本地数据备份与恢复](./f18-backup-restore.md)（完成：`b3a06d8`）

## 0.4.0：EPUB 与分页

- [x] [F19 EPUB 格式支持](./f19-epub.md)（完成：`32c2dc3`）
- [x] [F20 分页阅读模式](./f20-pagination.md)（完成：`2af493a`）

## 0.5.0：PDF

- [ ] [F21 PDF 阅读支持](./f21-pdf.md)

## 1.0.0：发布

- [ ] [F22 应用自动更新](./f22-auto-update.md)

## 全版本收尾

- [ ] 22 项功能均可从界面发现并完成核心流程。
- [ ] 0.1.0 数据可无损升级，失败可回滚，原始书籍始终不被修改。
- [ ] TXT、EPUB、PDF 的定位、导航、搜索、书签、批注和续读行为符合格式能力。
- [ ] 断网时除更新外的阅读与管理功能正常。
- [ ] 类型检查、单元、组件、集成、端到端、文档、性能和安全验证全部通过。
