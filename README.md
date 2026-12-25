# CongRead

[中文](README.md) | [English](README.en.md) | [日本語](README.ja.md)

[![CI](https://github.com/congcn666-ux/CongRead/actions/workflows/ci.yml/badge.svg)](https://github.com/congcn666-ux/CongRead/actions/workflows/ci.yml)

CongRead 是一款离线优先的本地电子书阅读器，面向 Windows x64。可在本地书架导入 TXT、EPUB 和 PDF，按章节、书内搜索结果或书签跳转，关闭后从上次的位置继续阅读。

阅读时可调整字体、字号、行高、段距、正文宽度和对齐方式。TXT 和 EPUB 可在纵向滚动与分页之间切换。按 `Ctrl+I` 进入沉浸模式，按 `F11` 切换全屏。工具栏的键盘按钮可查看快捷键。

**[下载安装版](https://github.com/congcn666-ux/CongRead/releases/download/v0.5.2-preview/CongRead-0.5.2.Setup.exe)** · [下载 ZIP](https://github.com/congcn666-ux/CongRead/releases/download/v0.5.2-preview/CongRead-win32-x64-0.5.2.zip) · [查看更新与校验值](https://github.com/congcn666-ux/CongRead/releases/tag/v0.5.2-preview)

Windows x64 版 `0.5.2` 为未签名测试版，自动更新尚未开通。升级前建议在书架选择「备份书库」，再手动下载安装。

## 0.5.2 更新

- **全新「青瓷宣纸」界面与三主题**　重构书架、阅读页、侧栏、弹窗与二级页面，提供素宣（浅色）、玉宣（护眼）、松墨（深色）三套高对比度主题，冷启动原生底色无缝衔接，主题弹窗带纸面色板预览。
- **书架与封面焕新**　顶部工具区按浏览与维护清晰分组，状态筛选升级为分段控件，无封面书籍采用东方精装书衣版式，空书架与卡片层级更克制清晰。
- **阅读与稳定性细节**　阅读工具栏新增字号微胶囊控件与清晰分区，固定后台任务首行高度消除建索引时的视口抖动；同时延续 0.5.1 的单书排版（「仅本书」/「恢复继承全局」）、准确续读与摘录回跳能力。

![书架](docs/images/shelf.png)

![阅读页](docs/images/reader.png)

![笔记](docs/images/notes.png)

## 安装

1. 打开 [GitHub Releases](https://github.com/congcn666-ux/CongRead/releases/tag/v0.5.2-preview)，下载 `CongRead-0.5.2.Setup.exe`。
2. 下载后先按下方命令核对 SHA-256。确认与发布页一致后再运行安装程序。
3. 安装完成后从开始菜单打开 CongRead。

也可以下载 `CongRead-win32-x64-0.5.2.zip`，解压后直接运行 `CongRead.exe`。

系统要求：Windows 10 或更高版本的 64 位系统。应用在本地保存导入副本和阅读数据，不需要注册账号。

在下载目录打开 PowerShell，按下载的文件选择一条命令，将结果与发布页中同一文件的 SHA-256 对比。

```powershell
Get-FileHash .\CongRead-0.5.2.Setup.exe -Algorithm SHA256
Get-FileHash .\CongRead-win32-x64-0.5.2.zip -Algorithm SHA256
```

## 功能

- 导入 TXT、EPUB 和 PDF；支持批量导入、文件夹扫描和拖拽导入
- TXT 自动识别章节目录，EPUB 使用书内目录，PDF 可按页阅读
- 书内搜索、全书库搜索、书签、划线笔记，以及将笔记和摘录导出为 Markdown 或 TXT
- 书架分类、标签和阅读状态，封面与书籍信息，回收站与恢复
- 阅读统计、本地备份与恢复
- 浅色、护眼、深色主题，全局与单书独立排版设置，纵向滚动或分页阅读
- 完整键盘操作、高对比度与缩放适配，支持大规模书库的筛选分页与快速检索

扫描型 PDF 可以查看和续读，不提供文字识别。应用不支持 DRM 电子书，也不提供账号同步或在线书城。

### 修复 TXT 乱码

导入时自动尝试 UTF-8 和 GB18030。如果显示乱码，打开阅读工具栏的“排版”，点击标题旁的“编码”，预览 UTF-8、GB18030 或 BIG5，再选择切换。预览只显示正文开头，切换会校验整本书并重建目录和搜索索引，原文件保持不变。

切换前若阅读位置或书签无法可靠匹配，应用会先说明影响。取消可保留当前版本。确认后，无法定位的书签保留摘录，无法定位的进度从书首开始。旧书缺少原始字节且找不到匹配的原文件时仍能阅读，无法切换编码。

### 浏览目录

阅读工具栏的“目录”可浏览已识别的 TXT 卷章并跳转，长目录可继续加载。支持方向键、Home/End、Enter/Space，按 Escape 关闭并返回目录按钮。识别与定位的行为、验证范围及后续任务见[章节分析说明](docs/chapter-analysis.md)。

当前章节会随阅读位置更新，目录内也会显示后台分析状态和可用的取消操作；分析失败、取消或没有章节均可继续阅读正文。

误判的目录项可用旁边的“隐藏”移除，并立即“撤销隐藏”；“管理已隐藏章节”支持分页浏览和逐项恢复。隐藏父卷保留子章，不改变正文或阅读位置；重新分析和重启后保留选择。

## 数据、备份与卸载

- 导入后，应用只读取自己保存的内部副本，不会修改或删除你的原始文件。
- 阅读进度、书签、笔记、封面和设置保存在当前 Windows 用户的应用数据目录中，通常是 `%APPDATA%\CongRead`。
- 可在应用内导出本地备份。备份文件不加密，请自行妥善保存。
- 卸载：打开 Windows“设置 → 应用 → 已安装的应用”，卸载 CongRead。卸载不会删除你的原始书籍。
- 卸载后，应用数据目录（`%APPDATA%\CongRead`）默认仍会保留；重新安装 CongRead 后会自动续用原有书库、书签与阅读进度。如果不再需要阅读记录，可在确认后手动删除该目录。
- 开发模式运行使用独立窗口名 `CongRead Dev`、DEV 图标和独立数据目录 `%APPDATA%\CongRead Dev`，默认禁用自动更新，不读写正式版书库。

## 使用限制

- 单本图书上限为 20 MiB（20,971,520 字节）；EPUB 另设书内解压、样式与 XML 安全上限
- 重复内容不会重复导入
- 书架始终读取导入时的内部副本
- 删除、改编码或编辑书籍信息只影响应用内数据，不会修改或删除用户原始文件
- 当前发布和验收目标为 Windows x64

## 开发运行

环境要求：Node.js 24.12 或更高版本（数据库连接使用 defensive 模式）；受 Electron Packager 上游回归影响，打包暂不支持 Node.js 24.16.x，仓库脚本会明确报错而不会假成功。

```bash
npm install
npm start
```

## 验证

```bash
npm run verify
```

该命令会依次执行严格类型检查、单元/组件/集成测试、文档测试，真实 Electron 窗口中的导入、滚动、字号、重启续读及搜索恢复端到端测试，最后独立运行 10 MiB 搜索首屏基准（每类每轮均须不超过 300 ms）。基准仅使用自建临时书库，不访问个人书库；范围与复现步骤见[搜索性能说明](docs/search-performance.md)。

Windows 桌面测试窗口不可聚焦，始终位于普通应用窗口下方。保护失效时，测试窗口会立即隐藏。详见[测试窗口说明](docs/test-window-behavior.md)。

## 构建与分发

```bash
npm run build
npm run package
npm run make
```

- `build` 生成可直接由 Electron 加载的生产资源；
- `package` 生成未安装的 Windows x64 应用目录；
- `make` 通过 Electron Forge 生成 Windows 安装包。

未配置发布通道时，`make` 生成未签名安装包，应用内自动更新保持关闭。正式签名发布步骤见 [Windows 发布方案](docs/windows-release.md)。

应用不会读取远程书籍资源。从书架移除的书先进入回收站，可以恢复。彻底删除会清除应用内副本，原始文件仍保留。

## 许可证与贡献

本项目使用 [MITNC-1.0（MIT + NO CLAUDE）许可证](LICENSE)（源码可用，除 Anthropic 及其关联方与训练管线外授予标准 MIT 权限）。第三方组件见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

- [更新记录](CHANGELOG.md)
- [贡献说明](CONTRIBUTING.md)
- [安全问题报告](SECURITY.md)
- [产品设计需求](docs/V1_PRODUCT_REQUIREMENTS.md)
- [技术方案](docs/V1_TECHNICAL_DESIGN.md)
