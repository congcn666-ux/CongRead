# CongRead

[English](README.md) | **简体中文** | [日本語](README.ja.md)

[![CI](https://github.com/congcn666-ux/CongRead/actions/workflows/ci.yml/badge.svg)](https://github.com/congcn666-ux/CongRead/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/congcn666-ux/CongRead?include_prereleases&label=preview)](https://github.com/congcn666-ux/CongRead/releases/tag/v0.5.3-preview)
[![Platform](https://img.shields.io/badge/platform-Windows%20x64-1f5f61)](https://github.com/congcn666-ux/CongRead/releases)
[![Formats](https://img.shields.io/badge/formats-TXT%20%C2%B7%20EPUB%20%C2%B7%20PDF-295a55)](#功能一览)
[![License](https://img.shields.io/badge/license-MITNC--1.0-374151)](LICENSE)

**离线优先、注重隐私的 Windows 本地电子书阅读器——专注 TXT、EPUB 与 PDF 静心阅读。**

在本地书架导入你自己的电子书，按章节目录、全库全文搜索或书签快速跳转，关闭重启后精准回到上次停住的那一句。无需注册账号、无云端强制同步、无广告、无遥测。

**[下载 Windows 安装版（`.exe`）](https://github.com/congcn666-ux/CongRead/releases/download/v0.5.3-preview/CongRead-0.5.3.Setup.exe)** · **[下载便携 ZIP 版](https://github.com/congcn666-ux/CongRead/releases/download/v0.5.3-preview/CongRead-win32-x64-0.5.3.zip)** · [查看更新日志与 SHA-256 校验值](https://github.com/congcn666-ux/CongRead/releases/tag/v0.5.3-preview)

> Windows x64 版 `0.5.3` 为未签名测试版，自动更新尚未开通。升级前建议先在书架点击「备份书库」，再手动下载安装。

---

## 为什么选择 CongRead？

许多桌面阅读器要么过于臃肿，要么依赖云端账号，在面对大体积中文 TXT 小说、GBK/BIG5 编码乱码或全书库全文搜索时体验不佳。CongRead 围绕「本地、快速、耐看」打磨核心阅读流程：

| 维度 | CongRead 提供的能力 |
| --- | --- |
| **支持格式** | 本地 **TXT、EPUB、PDF**（单本上限 20 MiB）；支持单本/批量导入、文件夹扫描与拖拽导入 |
| **中文长篇 TXT 优化** | 自动检测 **UTF-8 / GB18030**，无损预览切换 **UTF-8 / GB18030 / BIG5** 解决乱码，自动识别卷章目录 |
| **毫秒级全文检索** | 基于 SQLite FTS5 的书内与全书库搜索（支持千本规模）；10 MiB 大文件首屏检索门禁严格控制在 **≤ 300 ms** |
| **中文排版与主题** | **「青瓷宣纸」**素宣（浅色）、玉宣（护眼）、松墨（深色）三套高对比度主题，支持滚动/分页及单书独立排版（**仅本书** / **恢复继承全局**） |
| **批注与知识导出** | 书签、文本划线、笔记、摘录回跳原文，以及干净的 **Markdown / TXT** 笔记导出 |
| **本地优先与安全** | 100% 离线运行、零遥测、不请求远程书籍资源；只读写内部副本，永不修改或删除用户原始文件 |

---

## 界面预览

![CongRead Windows 桌面电子书阅读器书架界面——青瓷宣纸浅色主题、精装布纹默认封面、标签与阅读状态筛选](docs/images/shelf.png)

![CongRead 静谧桌面阅读器正文界面——支持 TXT 与 EPUB 中文排版、字号微胶囊调节与沉浸阅读](docs/images/reader.png)

![CongRead 批注与笔记侧栏——支持正文划线高亮、批注定位回跳与 Markdown 或 TXT 导出](docs/images/notes.png)

---

## 0.5.3 更新亮点

- **中英文双语自由切换与系统语言自动判断**　首次启动按操作系统语言自动决定默认简体中文或英文界面；可在书架顶栏「语言」或阅读页主题弹窗中随时在「跟随系统 / 简体中文 / English」间切换，持久化保存且冷启动零闪烁。
- **MITNC-1.0 许可证与双语文档截图同步**　项目切换至 MITNC-1.0（MIT + NO CLAUDE）许可证；英文主版 README 配套英文版软件截图，中文版 README 配套中文版软件截图。
- **延续 0.5.2「青瓷宣纸」三主题与阅读体验**　保留素宣/玉宣/松墨高对比度主题、东方精装默认封面、单书排版（「仅本书」/「恢复继承全局」）、准确续读与摘录回跳能力。

---

## 安装指南（Windows 10 / 11 64 位）

1. 打开 [GitHub Releases](https://github.com/congcn666-ux/CongRead/releases/tag/v0.5.3-preview)，下载 `CongRead-0.5.3.Setup.exe`。
2. 在下载目录运行下方 PowerShell 命令核对 SHA-256，确认与发布页一致后再运行安装程序。
3. 若 Windows SmartScreen 提示“已保护你的电脑”，点击「更多信息」→「仍要运行」；安装完成后即可从开始菜单打开 CongRead。

也可以下载便携版 `CongRead-win32-x64-0.5.3.zip`，核对 SHA-256 后解压并直接运行 `CongRead.exe`。

```powershell
Get-FileHash .\CongRead-0.5.3.Setup.exe -Algorithm SHA256
Get-FileHash .\CongRead-win32-x64-0.5.3.zip -Algorithm SHA256
```

系统要求：Windows 10 或更高版本的 64 位系统。书籍副本与阅读记录全部保存在本机，无需账号。

---

## 功能一览

- **多途径本地导入**：导入 TXT、EPUB 和 PDF；支持批量导入、文件夹扫描和拖拽导入，自动去重。
- **结构化导航**：TXT 自动识别章节目录，EPUB 使用书内目录，PDF 按页浏览与续读。
- **搜索与批注**：书内搜索、全书库搜索（覆盖书名/作者/标签/目录/正文/笔记）、书签、划线笔记，以及将笔记和摘录导出为 Markdown 或 TXT。
- **书架整理与统计**：标签、阅读状态（未读 / 正在读 / 已读）、封面与书籍信息编辑、回收站与恢复、阅读统计、本地备份与恢复。
- **专注阅读体验**：浅色/护眼/深色主题，字体/字号/行高/段距/正文宽度/对齐调节，全局与单书独立排版，纵向滚动或左右分页，`Ctrl+I` 沉浸模式、`F11` 全屏。
- **无障碍与大规模书库**：完整键盘操作、系统高对比度与缩放适配，支持千本书库快速筛选分页与检索。

> 说明：扫描型 PDF 可以查看和续读，不提供文字识别（OCR）。应用不支持 DRM 加密电子书，也不提供账号云同步或在线书城。

### 修复 TXT 乱码

导入时自动尝试 UTF-8 和 GB18030。如果显示乱码，打开阅读工具栏的「排版」，点击标题旁的「编码」，预览 UTF-8、GB18030 或 BIG5，再选择切换。预览只显示正文开头，切换会校验整本书并重建目录和搜索索引，原文件保持不变。

切换前若阅读位置或书签无法可靠匹配，应用会先说明影响。取消可保留当前版本。确认后，无法定位的书签保留摘录，无法定位的进度从书首开始。旧书缺少原始字节且找不到匹配的原文件时仍能阅读，无法切换编码。

### 浏览与整理目录

阅读工具栏的「目录」可浏览已识别的 TXT 卷章并跳转，长目录可继续加载。支持方向键、Home/End、Enter/Space，按 Escape 关闭并返回目录按钮。识别与定位的行为、验证范围见[章节分析说明](docs/chapter-analysis.md)。

当前章节会随阅读位置更新，目录内也会显示后台分析状态和可用的取消操作；分析失败、取消或没有章节均可继续阅读正文。

误判的目录项可用旁边的「隐藏」移除，并立即「撤销隐藏」；「管理已隐藏章节」支持分页浏览和逐项恢复。隐藏父卷保留子章，不改变正文或阅读位置；重新分析和重启后保留选择。

---

## 数据、备份与卸载

- **绝不改动原书**：导入后，应用只读取自己保存的内部副本，不会修改或删除你的原始文件。
- **安全移除与回收站**：从书架移除的书先进入回收站，随时可恢复；彻底删除只清除应用内副本，原始文件保留。
- **数据目录**：阅读进度、书签、笔记、封面和设置保存在 `%APPDATA%\CongRead`。
- **本地备份**：可在应用内导出和恢复完整书库备份。备份文件不加密，请自行妥善保存。
- **卸载与重装**：打开 Windows「设置 → 应用 → 已安装的应用」卸载 CongRead。卸载不会删除你的原始书籍；应用数据目录（`%APPDATA%\CongRead`）默认仍会保留，重新安装 CongRead 后会自动续用原有书库、书签与阅读进度。如不再需要，可确认后手动删除该目录。
- **开发模式隔离**：开发模式运行使用独立窗口名 `CongRead Dev`、DEV 图标和独立数据目录 `%APPDATA%\CongRead Dev`，默认禁用自动更新，不读写正式版书库。

---

## 常见问题（FAQ）

**CongRead 需要联网或登录账号吗？**
不需要。软件完全离线运行，不收集遥测数据，也不会请求远程书籍资源。

**几十 MB 的旧版 GBK / BIG5 中文小说 TXT 打开乱码怎么办？**
在阅读页点击「排版」→ 标题旁的「编码」，预览 UTF-8 / GB18030 / BIG5 后一键切换即可，不会改动你的原始 `.txt` 文件。

**千本书库或 10 MiB 大文件搜索会不会卡顿？**
搜索索引在独立后台线程通过 SQLite FTS5 构建，仓库自动化基准严格校验 10 MiB 大文件首屏检索不超过 **300 ms**。

**卸载或升级覆盖安装会丢失书签和笔记吗？**
不会。原文件不受影响，且 `%APPDATA%\CongRead` 数据目录默认保留；升级前仍建议先使用书架的「备份书库」功能留一份本地备份。

---

## 使用限制

- 单本图书上限为 20 MiB（20,971,520 字节）；EPUB 另设书内解压、样式与 XML 安全上限
- 重复内容不会重复导入
- 书架始终读取导入时的内部副本
- 删除、改编码或编辑书籍信息只影响应用内数据，不会修改或删除用户原始文件
- 当前发布和验收目标为 Windows x64

---

## 开发运行与验证

环境要求：Node.js 24.12 或更高版本（数据库连接使用 defensive 模式）；受 Electron Packager 上游回归影响，打包暂不支持 Node.js 24.16.x，仓库脚本会明确报错而不会假成功。

```bash
npm install
npm start
```

运行完整验证套件（严格类型检查、单元/组件/集成测试、文档测试、真实 Electron 端到端测试及 10 MiB ≤ 300 ms 搜索首屏基准）：

```bash
npm run verify
```

基准范围与复现步骤见[搜索性能说明](docs/search-performance.md)。Windows 桌面测试窗口不可聚焦且始终位于普通应用窗口下方，保护失效时立即隐藏，详见[测试窗口说明](docs/test-window-behavior.md)。

### 构建与分发

```bash
npm run build
npm run package
npm run make
```

- `build` 生成可直接由 Electron 加载的生产资源；
- `package` 生成未安装的 Windows x64 应用目录；
- `make` 通过 Electron Forge 生成 Windows 安装包与便携 ZIP。

未配置发布通道时，`make` 生成未签名安装包，应用内自动更新保持关闭。正式签名发布步骤见 [Windows 发布方案](docs/windows-release.md)。

---

## 许可证与贡献

本项目使用 **[MITNC-1.0（MIT + NO CLAUDE）许可证](LICENSE)**（源码可用：除 Anthropic 及其关联方与训练管线外授予标准 MIT 权限）。第三方组件见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

- [English README](README.md)
- [日本語 README](README.ja.md)
- [更新记录](CHANGELOG.md)
- [贡献说明](CONTRIBUTING.md)
- [安全问题报告](SECURITY.md)
- [产品设计需求](docs/V1_PRODUCT_REQUIREMENTS.md)
- [技术方案](docs/V1_TECHNICAL_DESIGN.md)
