# CongRead

CongRead 是一款离线优先的本地 TXT 电子书阅读器。当前 MVP 支持 UTF-8、GB18030 中文文本导入，提供本地书架、纵向阅读、字号设置与自动续读。

阅读工具栏的“目录”可浏览已识别的 TXT 卷章并跳转，长目录可继续加载；支持方向键、Home/End、Enter/Space，按 Escape 关闭并返回目录按钮。识别与定位的行为、验证范围及后续任务见[章节分析说明](docs/chapter-analysis.md)。

当前章节会随阅读位置更新，目录内也会显示后台分析状态和可用的取消操作；分析失败、取消或没有章节均可继续阅读正文。

误判的目录项可用旁边的“隐藏”移除，并立即“撤销隐藏”；“管理已隐藏章节”支持分页浏览和逐项恢复。隐藏父卷保留子章，不改变正文或阅读位置；重新分析和重启后保留选择。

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

桌面测试窗口不应抢占工作焦点，并应跟随在当前焦点窗口下一层；测试专用行为、失败边界和实际验收记录见[测试窗口说明](docs/test-window-behavior.md)。普通启动不启用该测试策略。

## 构建与分发

```bash
npm run build
npm run package
npm run make
```

- `build` 生成可直接由 Electron 加载的生产资源；
- `package` 生成未安装的 Windows x64 应用目录；
- `make` 通过 Electron Forge 生成 Windows 安装包。

应用不会读取远程资源。导入时会在 Electron `userData` 目录保存标准化的 UTF-8 副本；从书架删除只会删除该副本和书架记录，不会修改或删除用户原始 TXT 文件。

## MVP 决策

- 单本 TXT 上限为 20 MB；
- 重复内容不会重复导入；
- 书架始终读取导入时的内部副本；
- 当前发布和端到端验收目标为 Windows x64。

## 后续版本设计

- [增强版产品设计需求](docs/V1_PRODUCT_REQUIREMENTS.md)
- [增强版技术方案](docs/V1_TECHNICAL_DESIGN.md)
