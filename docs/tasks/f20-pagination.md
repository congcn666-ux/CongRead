# F20 分页阅读模式

- 需求映射：F20；技术方案 8
- 目标版本：0.4.0（P1）
- 依赖模块：00、F05—F07、F19
- 改动边界：TXT/EPUB 可重排布局、Reader 模式切换与对应测试

## 最小任务清单

- [x] `F20-01` 将 scroll/paged 加入 Reader 设置，明确 TXT/EPUB 支持、PDF 固定页面不参与重排。（实现：`ee86055`）扩展 `ReaderSettings`、SQLite/JSON 持久化、旧版迁移、IPC 校验与 `TypographyPanel` 模式切换，新增 `supportsReflowReadingMode`/`resolveEffectiveReadingMode` 区分 TXT/EPUB 与 PDF 固定页，并同步修复 `EpubChapterBlock` 挂载时机。专项 58 项及完整验证（2485 项 Vitest、文档、88 项 E2E、搜索基准）全部通过。
- [x] `F20-02` 实现基于容器与排版的动态分页，不把临时页码写入领域数据。（实现：`d369f20`）2492 项单测、文档、88 项 E2E 和搜索基准通过。
- [ ] `F20-03` 实现下一页、上一页和边界状态，ReaderViewHandle 继续以 Locator 对外。
- [ ] `F20-04` 接入方向键、Page Up/Down、空格、点击区域和滚轮翻页，处理输入焦点冲突。
- [ ] `F20-05` 模式切换前捕获 Locator，分页稳定后恢复同一内容附近。
- [ ] `F20-06` 排版或窗口变化时重新分页、取消过期计算并按 Locator 恢复。
- [ ] `F20-07` 为 TXT 与 EPUB 覆盖首尾页、超长段落、图片、快速缩放窗口和连续操作。
- [ ] `F20-08` 验证滚动/分页切换、重启续读、搜索/目录/书签/批注跳转位置一致。

## 模块完成标准

- [ ] TXT、EPUB 可切换滚动与分页，所有翻页输入方式行为一致。
- [ ] 模式、排版、窗口变化后以文本锚点恢复，不持久化易失页码。
- [ ] 单元、组件、性能和端到端测试通过，已创建独立 commit。
