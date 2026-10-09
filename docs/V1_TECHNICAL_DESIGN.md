# CongRead 增强版技术方案

## 1. 文档目的

本文为 [增强版产品设计需求](./V1_PRODUCT_REQUIREMENTS.md) 提供从 0.1.0 演进到 1.0.0 的技术方案。现有 [MVP 技术方案](./TECHNICAL_DESIGN.md) 继续描述当前实现，本文聚焦新增能力和迁移路径。

方案的核心是先建立共享的数据、定位、索引和任务底座，避免章节、笔记、EPUB、PDF 分别形成不兼容的实现。

## 2. 技术原则与决策

1. 保留 Electron、React、TypeScript、Zustand，以及 Main、Preload、Renderer 的安全边界；
2. 书籍正文和资源仍使用应用管理的文件，结构化数据由 JSON 迁移到 SQLite；
3. 用统一 Locator 表示 TXT、EPUB、PDF 的进度、章节、书签、搜索结果和批注位置；
4. 通过格式适配器隔离解析差异，阅读界面消费统一接口；
5. 导入、解析、索引和备份通过后台任务报告进度、取消与失败；
6. 电子书按不可信输入处理，禁止任意脚本、路径逃逸和默认联网；
7. 存储迁移先备份、可重入、可回滚，验证完成前保留旧数据。

## 3. 演进后的总体架构

```text
Renderer（React）
├─ Library：书架、筛选、批量任务、回收站、统计
├─ Reader：阅读壳、目录、搜索、书签、批注、排版
├─ TXT/EPUB Reflow View：虚拟滚动与分页
└─ PDF View：按页渲染、缩放与文字层
                 │ typed preload API
Preload（白名单桥接）
                 │ validated IPC
Main
├─ Repositories：书库、批注、设置、统计
├─ Import pipeline + Format adapters
├─ Search index service
├─ Background task coordinator
├─ Backup / Restore service
└─ Update service
                 │
User Data
├─ congread.sqlite
├─ books/<book-id>/
├─ covers/
├─ backups/
└─ cache/（可重建）
```

Main 是本地数据的唯一事实来源。Renderer 仅获得具体交互需要的数据，不具备任意磁盘访问能力。

## 4. 模块与目录建议

```text
src/
├─ main/
│  ├─ db/{connection,migrations,repositories}
│  ├─ formats/{txt-adapter,epub-adapter,pdf-adapter}
│  ├─ services/{import,search,tasks,backup,stats,updates}
│  └─ ipc/
├─ preload/
├─ renderer/
│  └─ features/{library,reader,annotations,search,settings}
└─ shared/
   ├─ domain/
   ├─ locator/
   ├─ ipc/
   └─ validation/
```

采用渐进迁移：新模块先通过兼容接口接入，再删除旧实现，不为整理目录一次性重写 MVP。

## 5. 统一领域模型

### 5.1 书籍

```ts
type BookFormat = 'txt' | 'epub' | 'pdf'
type BookStatus = 'unread' | 'reading' | 'finished'

interface BookRecord {
  id: string
  format: BookFormat
  title: string
  author: string | null
  description: string | null
  contentHash: string
  sourceEncoding: string | null
  coverAssetId: string | null
  status: BookStatus
  importedAt: string
  lastReadAt: string | null
  deletedAt: string | null
}
```

`deletedAt` 非空表示进入回收站。原始路径仅作为导入来源信息，不默认写入日志和备份。

### 5.2 跨格式定位器

```ts
type Locator =
  | { format: 'txt'; offset: number; quote?: TextQuote }
  | { format: 'epub'; cfi: string; spineIndex: number; quote?: TextQuote }
  | { format: 'pdf'; pageIndex: number; x?: number; y?: number; quote?: TextQuote }

interface TextQuote {
  exact: string
  prefix?: string
  suffix?: string
}
```

- TXT 以标准化文本 UTF-16 偏移为主；
- EPUB 以 CFI 和 spine 顺序为主；
- PDF 以页码和归一化坐标为主；
- TextQuote 是重新解码或解析器升级后的定位兜底；
- Locator 写入前校验边界并携带 schema 版本。

进度、章节、书签、搜索结果和批注统一引用 Locator。切换滚动或分页只改变布局，不改变领域定位。

### 5.3 批注

```ts
interface AnnotationRecord {
  id: string
  bookId: string
  kind: 'bookmark' | 'highlight' | 'underline' | 'note'
  start: Locator
  end: Locator | null
  quote: string | null
  note: string | null
  createdAt: string
  updatedAt: string
}
```

正文无法重新定位时，记录保留为“孤立摘录”，仍可查看和导出。

## 6. 数据存储与迁移

### 6.1 SQLite 决策

标签多对多、批注、章节、索引、统计和回收站会让单个 JSON 产生写放大和并发覆盖。增强版使用 SQLite 提供事务、索引和全文检索；正文、封面及 EPUB 资源仍放在文件系统，避免数据库膨胀。

核心表包括：

| 表 | 用途 |
| --- | --- |
| books | 元数据、格式、状态、删除时间 |
| reading_progress | Locator、比例、更新时间 |
| chapters | 目录层级、标题、起止位置 |
| annotations | 书签、划线和笔记 |
| tags / book_tags | 标签多对多关系 |
| reader_settings | 主题、排版、阅读模式 |
| reading_sessions | 有效阅读会话 |
| assets | 封面及书内资源清单 |
| import_jobs / import_items | 批量任务与逐项结果 |
| search_documents | 可检索文本 |
| schema_migrations | 迁移版本和校验 |

搜索优先使用 SQLite FTS5。实施前先验证 Electron 版本、Windows 打包、原生模块重建和 FTS5；Repository 隔离具体驱动，若验证失败可替换为纯 JavaScript 索引。

### 6.2 从 MVP 迁移

1. 检测 library.json、settings.json 和 books/；
2. 创建只读迁移快照与临时数据库；
3. 校验旧 schema，迁移书籍、进度和字号；
4. 校验内部正文及内容摘要；
5. 原子切换正式数据库并记录完成标记；
6. 保留旧 JSON，直到一次新版正常启动完成；
7. 任一步失败则删除临时库，继续使用旧数据并允许重试。

测试覆盖空书架、损坏 JSON、丢失正文、重复摘要、中途退出和重复运行。

## 7. 格式适配器与导入流水线

### 7.1 统一接口

```ts
interface BookFormatAdapter {
  readonly format: BookFormat
  probe(input: ImportSource): Promise<ProbeResult>
  import(input: ImportSource, context: ImportContext): Promise<ImportedBook>
  getNavigation(bookId: string): Promise<Chapter[]>
  getSearchDocuments(bookId: string): AsyncIterable<SearchDocument>
  resolveLocator(bookId: string, locator: Locator): Promise<ResolvedPosition>
}
```

适配器只处理格式语义；去重、任务、事务、回收站和错误映射由共享导入服务负责。

### 7.2 通用导入阶段

1. 收集文件选择、文件夹扫描或拖拽产生的候选；
2. 规范化真实路径，拒绝路径逃逸、符号链接循环和不支持格式；
3. 读取文件头探测格式，不只信任扩展名；
4. 流式计算摘要并去重；
5. 在临时目录解析元数据、封面、目录和文本；
6. 数据库事务写入后，原子移动正式目录；
7. 排队执行章节分析与索引；
8. 汇总成功、重复、失败和取消。

每个导入项使用独立事务；单项失败不终止批次。

### 7.3 TXT 与编码切换

新导入 TXT 保存原始字节 source.bin 和标准化 UTF-8 content.txt，使原文件移动后仍能重新解码。MVP 旧书只有 content.txt 时仍可阅读；若原路径可访问则补存 source.bin，否则不能模拟其他编码。

编码切换先预览，确认后在临时文件重建正文、章节和索引，再事务切换。进度与批注通过 TextQuote 迁移，置信度不足时提示用户。

### 7.4 EPUB

- 解析容器、OPF、spine、导航、元数据和封面；
- HTML 净化后隔离渲染，移除脚本、表单、内联事件和危险 URL；
- 默认不加载远程字体、图片和样式，包内路径限制在当前书籍根目录；
- 索引使用可见文字，定位使用 CFI 和引用文本；
- 检测到 DRM 或损坏内容时返回稳定产品错误。

### 7.5 PDF

- 使用成熟 PDF 引擎按需渲染可见页面，画布、文字层和链接层分离；
- 只缓存当前页附近页面，缩放时取消过期渲染；
- 搜索依赖自带文字层，无文字层时标记为扫描型；
- 禁用内嵌 JavaScript、附件执行及未经确认的外部导航；
- 批注使用页码、归一化矩形和引用文本定位。

## 8. 阅读器架构

`ReaderSession` 管理当前书籍、Locator、目录、模式、搜索和选择。格式视图实现统一能力：

```ts
interface ReaderViewHandle {
  goTo(locator: Locator): Promise<void>
  getCurrentLocator(): Locator
  next(): void
  previous(): void
  getSelection(): SelectionSnapshot | null
}
```

TXT/EPUB 共用可重排容器，PDF 使用固定版式视图；阅读壳统一提供工具栏、侧边栏、搜索和快捷键。

- 滚动模式延续虚拟列表；
- 分页根据容器和排版动态计算，不永久保存 TXT/EPUB 页码；
- 布局变化前记录 Locator，稳定后恢复；
- 主题使用 CSS 变量，设置包含 themeMode、字体、字号、行高、段距、宽度、对齐和模式；
- 快捷键集中注册并声明适用页面、输入焦点规则；
- Main 管理系统全屏，Renderer 管理工具栏隐藏，二者状态分离。

## 9. 搜索与章节分析

TXT 章节分析按行扫描候选，结合标题长度、标点、前后空行和编号模式评分，再推断卷/章层级。结果记录规则版本；升级规则可后台重建，用户隐藏的误判记录单独保存。

搜索文档覆盖书名、作者、标签、TXT/EPUB 正文、PDF 可提取文字、章节、摘录和笔记。导入成功与索引完成是两个状态，书籍可先阅读，搜索界面显示索引进度。

编码、元数据、标签或批注变化时增量更新索引。搜索 API 分页并限制高亮片段长度，全书库默认排除回收站。

## 10. 批注、导出与封面

- Renderer 将选择转换为起止 Locator 和引用文本，经 IPC 校验后写入；
- 重叠高亮可并存，界面采用稳定的叠加顺序；
- 导出在 Main 生成 Markdown/TXT，按章节和正文排序，转义用户文本；
- 导出先写临时文件再原子替换，不暴露应用内部路径；
- 自定义封面复制到受控目录并生成缩略图；
- 图片验证真实类型、像素和解码上限，防止伪造扩展名或内存耗尽。

## 11. 阅读统计

有效会话要求阅读页可见、窗口活跃且用户近期有交互。建议 90 秒无交互后暂停计时，再次交互恢复。

会话记录书籍、开始、结束和估算字符变化，按日统计查询派生，避免每次滚动写库。异常退出最多损失一个短心跳周期。清除统计只删除 reading_sessions，不改变阅读进度。

## 12. 回收站、备份与恢复

### 12.1 回收站

普通删除只设置 deletedAt。彻底删除先把书籍目录移动到内部临时垃圾目录，再用数据库事务删除元数据和索引；事务失败则移回目录，成功后才清理临时文件。

### 12.2 备份格式

备份使用带版本清单的归档，扩展名建议为 .congread-backup：

```text
manifest.json
database.sqlite
books/
covers/
checksums.json
```

备份通过数据库一致性快照生成。manifest 记录应用版本、schema、时间和条目数量，checksums 检查损坏。普通备份不加密，界面必须说明。

### 12.3 恢复

1. 在临时目录验证归档路径、大小、清单和摘要；
2. 运行数据库完整性检查及必要迁移；
3. 创建当前数据自动快照；
4. 默认按内容摘要合并，冲突交给用户确认；
5. 数据库与资源共同提交，失败则恢复快照。

禁止直接将归档解压到 userData，以防 Zip Slip 路径逃逸。

## 13. 后台任务模型

```ts
interface TaskSnapshot {
  id: string
  type: 'import' | 'analyze' | 'index' | 'backup' | 'restore'
  state: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'
  completedUnits: number
  totalUnits: number | null
  message: string | null
}
```

导入、章节分析、索引、缩略图、备份和恢复统一由 TaskCoordinator 调度。CPU 密集解析经基准验证后进入 Worker 或 Electron Utility Process，磁盘和数据库提交仍由 Main 协调。

任务设并发上限并通过订阅式 IPC 推送摘要。退出时停止接收新任务，等待关键提交结束，安全取消可重建任务。

任务协调器只保留至多 63 条近期快照。该窗口根据 256 KiB 事件上限、1 KiB envelope 预留和每条 4 KiB 快照预算推导；满额入队时按完成时间回收最早终态，排队、执行和取消中的任务始终保留。全窗口均活跃时以 `RESOURCE_EXHAUSTED` 拒绝新任务且不改变已有队列。被回收任务不再可查询，后续业务结果由相应 Repository 保存，不将任务窗口作为持久化历史。

## 14. IPC 与安全

IPC 按领域提供明确方法，如 library.importFiles、library.search、reader.updateProgress、annotations.create、backup.restore、updates.check。请求和响应共享类型并运行时校验，列表必须分页，文本片段和图片设大小上限。

安全要求：

- 保持 nodeIntegration: false、contextIsolation: true 和 Renderer 沙箱；
- 使用严格 CSP，禁止远程脚本；
- 校验 IPC 来源，只接受本应用窗口；
- 文件对话框和拖拽得到的路径仍由 Main 重新验证；
- EPUB/PDF 净化脚本并限制导航、协议和资源根；
- 日志不记录正文、搜索词、笔记和完整原始路径。

## 15. 自动更新

自动更新仅在签名安装包和 HTTPS 发布源就绪后启用：

1. 按用户设置延迟检查，不阻塞首屏；
2. 元数据包含版本、摘要、大小和签名信息；
3. 下载和安装均由用户确认，不静默安装；
4. 安装前刷新进度、结束事务并创建数据库快照；
5. 新版先执行可回滚迁移；
6. 更新失败保留当前可运行版本和完整用户数据。

开发、测试和未签名构建默认关闭真实更新；更新源只能由构建配置提供。

## 16. 测试策略

### 16.1 单元测试

- 章节规则、编码候选、Locator 序列化和引用文本重定位；
- 搜索排序、高亮、分页及设置归一化；
- 阅读空闲判断、统计聚合；
- 备份摘要、路径安全、冲突规则；
- 数据库迁移的可重入与回滚。

### 16.2 组件测试

- 目录、搜索、书签、批注与快捷键冲突；
- 主题、排版、沉浸和滚动/分页切换；
- 批量导入进度、取消和部分失败；
- 标签、回收站、统计与恢复向导；
- 索引中、无结果、孤立批注等状态。

### 16.3 集成测试

- 导入后数据库、文件、章节和索引一致；
- JSON 到 SQLite 迁移与故障注入；
- 重解码后的索引和定位迁移；
- EPUB 路径隔离和内容净化；
- PDF 文本提取、取消渲染和缓存回收；
- 回收站、备份合并及回滚。

### 16.4 端到端与性能

- 从 0.1.0 数据启动新版并续读；
- 批量/拖拽导入 TXT、EPUB、PDF；
- 三种格式完成目录、搜索、书签、批注和重启续读；
- 切换主题、排版、全屏、滚动/分页后定位稳定；
- 备份、清空、恢复并核对全部内容；
- 模拟更新和数据迁移，不连接生产更新源；
- 基准覆盖 1,000 本书架、10 MB TXT、长 EPUB 和大页数 PDF。

样本使用自建或开放许可内容，不提交受版权保护书籍。

## 17. 可观测性与恢复

本地日志只记录版本、任务 ID、阶段、耗时和错误码，并限制总大小。启动时检查未完成迁移、导入临时目录、待清理回收站项和数据库完整性。可重建缓存损坏时自动重建；事实数据损坏时停止写入并提供快照恢复入口。

## 18. 分阶段实施与依赖

### 阶段 A：0.2.0 数据与定位底座

- 验证 SQLite 驱动的开发、打包和安装；
- 引入 Repository V2、数据库迁移、统一 Locator 和后台任务；
- 完成章节、单书搜索、书签、主题、排版、快捷键、沉浸和编码切换。

依赖顺序：驱动验证 → schema/迁移 → Locator → 章节、搜索与书签。

### 阶段 B：0.3.0 书库与批注

- 实现划线、笔记、导出、标签、统计、封面和回收站；
- 将导入改为批量任务，接入文件夹和拖拽；
- 扩展全书库搜索，完成备份恢复。

依赖顺序：事务存储 → 回收站/备份；增量索引 → 全书库搜索。

### 阶段 C：0.4.0 EPUB 与分页

- 完成 EPUB 适配器、安全净化和资源隔离；
- 实现 TXT/EPUB 可重排分页；
- 复用章节、搜索、书签、批注和进度。

### 阶段 D：0.5.0 PDF

- 接入 PDF 页面、文字层、目录和搜索；
- 完成定位、缩放、缓存、取消渲染和批注选区；
- 建立大文件和扫描型 PDF 降级路径。

### 阶段 E：1.0.0 发布

- 完成签名、更新源、更新服务和迁移回滚演练；
- 对 22 项功能执行全量回归、性能、安全和升级验收。

## 19. 风险与缓解

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| SQLite 驱动与 Electron 打包不兼容 | 阻塞数据层 | 阶段 A 先做安装包技术尖峰，Repository 隔离驱动 |
| 章节误判 | 目录噪声 | 评分规则、可隐藏、规则版本和样本回归 |
| 重解码导致定位漂移 | 进度或批注错位 | 保存原始字节、引用文本重定位、低置信度先确认 |
| EPUB 危险内容 | 本地安全与隐私 | 净化、隔离资源根、CSP、禁用远程资源 |
| 大 PDF 内存过高 | 卡顿或崩溃 | 可见页渲染、有限缓存、取消过期任务 |
| 全库索引膨胀 | 磁盘与速度下降 | 分块、增量索引、可重建缓存和规模基准 |
| 恢复中断 | 数据不一致 | 临时解包、校验、事务、快照和故障注入 |
| 更新破坏兼容 | 无法启动或丢数据 | 签名、更新前快照、回滚迁移、跨版本测试 |

## 20. 开发准入与完成定义

每个版本开始前确认交互、数据迁移、错误状态、性能样本和安全边界。每项功能完成时必须具备：

- 领域模型、运行时校验和稳定错误码；
- 单元或组件测试，以及关键流程端到端测试；
- 涉及持久化时的数据迁移与回滚；
- 键盘、主题、空态、失败态和离线验证；
- 更新后的产品、技术和用户说明；
- 全部项目验证通过，并以独立 Git 提交交付。
