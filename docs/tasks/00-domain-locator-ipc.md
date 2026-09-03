# 00 共享领域、Locator 与 IPC 契约

- 需求映射：技术方案 5、8、14、20；F01—F03、F09、F19—F21 的共同前置
- 目标版本：0.2.0
- 依赖模块：无
- 改动边界：`src/shared/domain`、`src/shared/locator`、`src/shared/ipc`、`src/shared/validation` 及对应测试

## 最小任务清单

- [x] `CORE-LOC-01` 定义 `BookFormat`、`BookStatus`、`BookRecord`、`TextQuote` 与带 schema 版本的 `Locator` 联合类型；为合法与非法样例编写单元测试。（实现：`763cafa`）
- [x] `CORE-LOC-02` 实现 TXT Locator 的创建、边界校验、序列化和反序列化；测试负偏移、越界和未知版本。（实现：`6b4fd67`）
- [x] `CORE-LOC-03` 实现 EPUB Locator 的 CFI、spineIndex 校验与序列化；测试空 CFI、负 spineIndex 和未知字段。（实现：`fc96fc7`）
- [x] `CORE-LOC-04` 实现 PDF Locator 的页码、归一化坐标校验与序列化；测试页码和坐标边界。（实现：`c44b316`）
- [x] `CORE-LOC-05` 实现基于 `exact/prefix/suffix` 的引用文本重定位纯函数，并用准确、歧义、缺失三组样例测试置信度。（实现：`2b7acca`）
- [x] `CORE-IPC-01` 按 library、reader、annotations、backup、updates 领域定义请求、响应和稳定错误码，不接入具体实现。（实现：`763e3d8`）
- [x] `CORE-IPC-02` 为 IPC 请求与响应增加运行时校验，限制分页大小、文本片段长度和图片元数据大小。（实现：`cda2136`）
- [x] `CORE-IPC-03` 将 preload 白名单 API 切换为新契约的兼容外观，并用契约测试证明 Renderer 无任意文件访问入口。（实现：`bb2a7ca`）

## 模块完成标准

- [x] 三种 Locator 均可稳定往返序列化，非法数据在进入 Main 前被拒绝。
- [x] 旧 MVP 类型仍可通过兼容层使用，现有 TXT 导入与续读测试无回归。
- [x] 类型检查、相关单元/契约测试和文档测试通过，已创建独立 commit。
