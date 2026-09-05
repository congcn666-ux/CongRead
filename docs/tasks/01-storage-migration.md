# 01 SQLite、Repository V2 与 MVP 数据迁移

- 需求映射：技术方案 6、12、17、18、20；增强版全部持久化功能的前置
- 目标版本：0.2.0
- 依赖模块：00
- 改动边界：`src/main/db`、Repository 兼容层、迁移脚本与对应测试

## 最小任务清单

- [x] `DB-01` 做 Electron 44 + Windows x64 的 SQLite/FTS5 技术尖峰，记录驱动选择、原生模块重建、开发运行和打包验证结果。（实现：`9c30556`）25 项单测、类型和文档验证通过，详见 [尖峰记录](../sqlite-electron44-spike.md)。
- [x] `DB-02` 实现数据库连接、PRAGMA、安全关闭与测试数据库工厂；测试重复打开、异常关闭和锁冲突错误映射。（实现：`47c6289`）6 项测试覆盖真实外键、DQS、defensive 约束和子进程退出恢复；类型及文档验证通过。
- [x] `DB-03` 建立 `schema_migrations` 与可重入迁移执行器，单独测试成功、重复运行、中途失败和事务回滚。（实现：`f0de2fd`）连接及迁移 11 项测试、类型和文档验证通过。DB-02 异步回调保护补充提交：`9ceee95`。
- [x] `DB-04` 创建 books、reading_progress、chapters、annotations、tags、book_tags、reader_settings、reading_sessions、assets、import_jobs、import_items 的首版 schema 与索引。（实现：`fa37bbc`）20 项数据库测试覆盖 STRICT 表、约束、外键级联、语义位置唯一性与核心查询索引；类型、文档及 97 项完整单元回归通过。
- [x] `DB-05` 为书籍、进度、设置实现 Repository V2，并通过兼容接口替换旧 JSON 的直接读写。（实现：`40c6454`）24 项相关测试覆盖严格行/Locator 校验、原子进度与恢复、SQLite 导入回滚、SQL 注入、锁冲突及连接关闭；生产仍安全保留旧 JSON 后端，完整 110 项单元回归与端到端验证通过。
- [ ] `DB-06` 实现旧 `library.json`、`settings.json` 和 `books/` 的只读发现与 schema 校验，不执行切换。
- [ ] `DB-07` 实现迁移快照、临时库导入、正文/摘要校验、原子切换和完成标记。
- [ ] `DB-08` 实现失败回滚与重试；覆盖空书架、损坏 JSON、丢失正文、重复摘要、中途退出和重复运行。
- [ ] `DB-09` 在新版首次正常启动后标记迁移稳定；确认旧 JSON 保留且日志不含正文、笔记或完整原路径。

## 模块完成标准

- [ ] 0.1.0 的书籍、TXT 副本、阅读进度和字号可无损升级。
- [ ] 任一步失败均不会替换可用旧数据，迁移可安全重试。
- [ ] 开发、测试、打包产物上的 SQLite 验证通过，已创建独立 commit。
