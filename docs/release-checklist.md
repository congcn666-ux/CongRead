# CongRead 1.0.0 发布清单

本文记录 F22-11 的升级演练、22 项全量回归、发布回滚演练和发布前检查。正式签名、生产 HTTPS 源和真实安装只能在 [Windows 发布方案](windows-release.md) 所述发布机上执行，本仓库不提供也不伪造这些条件。

## 升级演练

自动化演练见 [release-upgrade-drill.test.ts](../tests/integration/release-upgrade-drill.test.ts)：

1. 复制 [0.1.0 样例数据](../tests/fixtures/legacy-0.1.0/library.json)，由当前版本启动流程迁入 SQLite，核对书名、正文长度、阅读位置和字号 26。
2. 写入稳定标记后，用本地模拟源检查 1.0.0，只公布版本与摘要，不请求真实清单。
3. 确认安装后刷新进度并创建可读快照，写入待安装标记。
4. 模拟 1.0.0 首次启动，把新增迁移和健康检查放进同一事务。成功后清除待安装标记。
5. 全程比较 `library.json`、`settings.json` 和书籍副本的字节，必须与 0.1.0 原样一致。

桌面端的真实窗口迁移、续读和重启由 [legacy-upgrade.spec.ts](../tests/e2e/legacy-upgrade.spec.ts) 覆盖。

## 发布回滚演练

同一测试文件覆盖两种失败：

- 新增迁移抛错：书库回滚到原迁移版本，不留下新表，写入 `MIGRATION_FAILED` 恢复入口，保留快照。
- 健康检查失败：同样回滚，恢复入口记为 `HEALTH_CHECK_FAILED`。

两种情况下当前版本重新启动后仍进入 SQLite 书库并照常续读，0.1.0 原始文件不变。下载、验签和中断失败见 [update-mock-scenarios.test.ts](../tests/unit/update-mock-scenarios.test.ts)。

## 22 项全量回归

`npm run verify` 依次运行类型检查、全部 Vitest、文档测试、Electron 桌面回归和搜索基准。下表列出每项功能至少一条界面级测试和一条底层测试。

| 功能 | 界面或桌面测试 | 底层测试 |
| --- | --- | --- |
| F01 章节识别与目录 | [chapter-navigation.spec.ts](../tests/e2e/chapter-navigation.spec.ts) | [chapter-navigation.test.ts](../tests/integration/chapter-navigation.test.ts) |
| F02 当前书籍全文搜索 | [book-search-panel.spec.ts](../tests/e2e/book-search-panel.spec.ts) | [book-search-panel.test.tsx](../tests/component/book-search-panel.test.tsx) |
| F03 书签 | [bookmark-create.spec.ts](../tests/e2e/bookmark-create.spec.ts) | [bookmark-panel.test.tsx](../tests/component/bookmark-panel.test.tsx) |
| F04 深色模式与阅读主题 | [theme-startup.spec.ts](../tests/e2e/theme-startup.spec.ts) | [startup-theme.test.ts](../tests/unit/startup-theme.test.ts) |
| F05 更多排版设置 | [reader-typography.spec.ts](../tests/e2e/reader-typography.spec.ts) | [reader-typography-panel.test.tsx](../tests/component/reader-typography-panel.test.tsx) |
| F06 键盘快捷键与阅读控制 | [reader-shortcuts.spec.ts](../tests/e2e/reader-shortcuts.spec.ts) | [reader-commands.test.ts](../tests/unit/reader-commands.test.ts) |
| F07 沉浸式阅读与全屏模式 | [reader-shortcuts.spec.ts](../tests/e2e/reader-shortcuts.spec.ts) | [fullscreen-ipc.test.ts](../tests/unit/fullscreen-ipc.test.ts) |
| F08 乱码修复与编码切换 | [encoding.spec.ts](../tests/e2e/encoding.spec.ts) | [encoding-switch.test.ts](../tests/integration/encoding-switch.test.ts) |
| F09 划线与笔记 | [annotation-panel.spec.ts](../tests/e2e/annotation-panel.spec.ts) | [annotation-panel.test.tsx](../tests/component/annotation-panel.test.tsx) |
| F10 笔记与摘录导出 | [export-book.spec.ts](../tests/e2e/export-book.spec.ts) | [export-write.test.ts](../tests/integration/export-write.test.ts) |
| F11 书架分类与标签 | [library-organization.spec.ts](../tests/e2e/library-organization.spec.ts) | [library-organization.test.tsx](../tests/component/library-organization.test.tsx) |
| F12 阅读统计 | [reading-stats.spec.ts](../tests/e2e/reading-stats.spec.ts) | [reading-stats.test.tsx](../tests/component/reading-stats.test.tsx) |
| F13 批量导入与文件夹扫描 | [batch-import.spec.ts](../tests/e2e/batch-import.spec.ts) | [import-scan.test.ts](../tests/integration/import-scan.test.ts) |
| F14 拖拽导入 | [drop-import.spec.ts](../tests/e2e/drop-import.spec.ts) | [drop-bridge.test.ts](../tests/unit/drop-bridge.test.ts) |
| F15 书籍信息与封面管理 | [book-metadata.spec.ts](../tests/e2e/book-metadata.spec.ts) | [metadata-dialog.test.tsx](../tests/component/metadata-dialog.test.tsx) |
| F16 回收站与撤销删除 | [trash.spec.ts](../tests/e2e/trash.spec.ts) | [trash-page.test.tsx](../tests/component/trash-page.test.tsx) |
| F17 全书库统一搜索 | [library-search.spec.ts](../tests/e2e/library-search.spec.ts) | [library-search.test.tsx](../tests/component/library-search.test.tsx) |
| F18 本地数据备份与恢复 | [backup.spec.ts](../tests/e2e/backup.spec.ts) | [backup-dialog.test.tsx](../tests/component/backup-dialog.test.tsx) |
| F19 EPUB 格式支持 | [epub.spec.ts](../tests/e2e/epub.spec.ts) | [epub-reading-flow.test.ts](../tests/integration/epub-reading-flow.test.ts) |
| F20 分页阅读模式 | [reader-typography.spec.ts](../tests/e2e/reader-typography.spec.ts) | [pagination-view.test.tsx](../tests/unit/pagination-view.test.tsx) |
| F21 PDF 阅读支持 | [pdf-features.spec.ts](../tests/e2e/pdf-features.spec.ts) | [pdf-reader-view.test.tsx](../tests/unit/pdf-reader-view.test.tsx) |
| F22 应用自动更新 | [update-prompt.test.tsx](../tests/component/update-prompt.test.tsx) | [release-upgrade-drill.test.ts](../tests/integration/release-upgrade-drill.test.ts) |

F22 不进入桌面测试：开发和测试构建按设计禁用真实更新源，模拟源只能由主进程代码注入。

## 发布前检查

| 检查项 | 状态 |
| --- | --- |
| `npm run verify` 全部通过，搜索基准不放宽 300 ms 门槛 | 每次发布提交前重跑 |
| 0.1.0 升级演练与发布回滚演练通过 | 已自动化 |
| `npm run test:gitignore` 通过，暂存区无私钥、证书、用户数据或构建产物 | 每次发布提交前重跑 |
| `package.json` 版本改为 1.0.0，与受保护标签一致 | 外部阻塞：随发布标签修改 |
| Authenticode 证书、硬件密钥与 SHA-1/SHA-256 指纹核对 | 外部阻塞：需发布机和证书 |
| 生产 HTTPS 更新源域名、证书链和只读访问核对 | 外部阻塞：需运维提供域名 |
| 签名安装包在干净 Windows x64 上安装、检查更新、升级和回滚 | 外部阻塞：依赖上两项 |
| 发布后保留上一稳定版安装包和清单，出现问题时撤回清单 | 外部阻塞：依赖生产源 |
