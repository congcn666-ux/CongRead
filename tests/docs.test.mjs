import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const technicalDesignPath = path.join(repositoryRoot, 'docs', 'TECHNICAL_DESIGN.md')
const productDesignPath = path.join(repositoryRoot, 'PRODUCT_DESIGN.md')
const enhancedProductDesignPath = path.join(repositoryRoot, 'docs', 'V1_PRODUCT_REQUIREMENTS.md')
const enhancedTechnicalDesignPath = path.join(repositoryRoot, 'docs', 'V1_TECHNICAL_DESIGN.md')
const v1TasksDirectory = path.join(repositoryRoot, 'docs', 'tasks')
const v1TaskProgressPath = path.join(v1TasksDirectory, 'progress.md')
const vibeCodingPromptPath = path.join(repositoryRoot, 'docs', 'prompt.md')
const searchPerformancePath = path.join(repositoryRoot, 'docs', 'search-performance.md')
const testWindowBehaviorPath = path.join(repositoryRoot, 'docs', 'test-window-behavior.md')
const testWindowBehavior = readFileSync(testWindowBehaviorPath, 'utf8')
for (const requiredText of ['CONGREAD_E2E_MODE=1', '最底层', 'HWND_BOTTOM', '不可聚焦', 'SetWindowPos', 'GetForegroundWindow', 'TEST-BG-01', 'ASAR', '单次截图']) {
  if (!testWindowBehavior.includes(requiredText)) throw new Error(`测试窗口说明缺少必要内容：${requiredText}`)
}
if (!readFileSync(path.join(repositoryRoot, 'README.md'), 'utf8').includes('(docs/test-window-behavior.md)')) {
  throw new Error('验证说明未关联测试窗口焦点策略')
}
if (!existsSync(searchPerformancePath)) throw new Error('缺少 docs/search-performance.md')
const searchPerformance = readFileSync(searchPerformancePath, 'utf8')
for (const requiredText of ['300 ms', '10 MiB', 'Renderer', 'F02', 'npm run test:search-benchmark', '--packaged', '不清除 OS 文件缓存']) {
  if (!searchPerformance.includes(requiredText)) throw new Error(`搜索性能说明缺少必要内容：${requiredText}`)
}
for (const name of ['search-query.md', 'search-cache.md', 'search-fts5-spike.md']) {
  const source = readFileSync(path.join(repositoryRoot, 'docs', name), 'utf8')
  if (!source.includes('./search-performance.md') || source.includes('300 ms 首屏基准尚未完成')) {
    throw new Error(`搜索说明未关联正式性能验收：${name}`)
  }
}
const searchQuery = readFileSync(path.join(repositoryRoot, 'docs', 'search-query.md'), 'utf8')
for (const requiredText of ['F02-01', 'search.queryCancellable', 'search.cancel', 'clientId', 'requestId',
  'accepted:true', '不表示 Worker 已退出', 'SearchQuerySessions', '32', '64', '旧 finally', '旧 query/status']) {
  if (!searchQuery.includes(requiredText)) throw new Error(`搜索取消说明缺少必要内容：${requiredText}`)
}
const packageScripts = JSON.parse(readFileSync(path.join(repositoryRoot, 'package.json'), 'utf8')).scripts
if (!readFileSync(path.join(repositoryRoot, 'scripts/build.mjs'), 'utf8').includes('src/main/services/chapters/worker-entry.ts') ||
  !readFileSync(path.join(repositoryRoot, 'forge.config.ts'), 'utf8').includes('vite.chapter-worker.config.ts') ||
  !readFileSync(path.join(repositoryRoot, 'vite.chapter-worker.config.ts'), 'utf8').includes('chapter-worker.js')) {
  throw new Error('真实章节线程缺少开发或打包构建入口')
}
if (packageScripts['test:search-benchmark'] !== 'node scripts/search-benchmark.mjs' || !packageScripts.verify.endsWith('&& npm run test:search-benchmark')) {
  throw new Error('正式搜索性能门禁未接入 verify')
}
const chapterAnalysisPath = path.join(repositoryRoot, 'docs', 'chapter-analysis.md')
if (!existsSync(chapterAnalysisPath)) throw new Error('缺少章节分析说明')
const chapterAnalysis = readFileSync(chapterAnalysisPath, 'utf8')
const readme = readFileSync(path.join(repositoryRoot, 'README.md'), 'utf8')
if (!readme.includes('(docs/chapter-analysis.md)')) {
  throw new Error('阅读器说明未关联章节识别与目录使用说明')
}
if (existsSync(path.join(repositoryRoot, 'README.en.md'))) {
  throw new Error('README.md 已作为英文主文档，不应保留冗余的 README.en.md')
}
for (const requiredText of ['TXT, EPUB, and PDF', 'unsigned preview', 'Automatic updates are not enabled', 'docs/images/shelf.png', 'README.zh-CN.md', 'README.ja.md', 'reinstalling CongRead resumes your library automatically', '%APPDATA%\\CongRead Dev']) {
  if (!readme.includes(requiredText)) throw new Error(`README.md 缺少当前公开说明：${requiredText}`)
}
for (const [file, markers] of [
  ['README.zh-CN.md', ['TXT、EPUB 和 PDF', '未签名测试版', '自动更新尚未开通', 'docs/images/shelf.png', 'README.md', 'README.ja.md', '重新安装 CongRead 后会自动续用原有书库', '%APPDATA%\\CongRead Dev', '(docs/chapter-analysis.md)']],
  ['README.ja.md', ['TXT、EPUB、PDF', '未署名', '自動更新', 'README.md', 'README.zh-CN.md']],
]) {
  const translated = readFileSync(path.join(repositoryRoot, file), 'utf8')
  for (const marker of markers) {
    if (!translated.includes(marker)) throw new Error(`${file} 缺少当前公开说明：${marker}`)
  }
}
for (const requiredFile of ['LICENSE', 'README.md', 'README.zh-CN.md', 'README.ja.md', 'CHANGELOG.md', 'CONTRIBUTING.md', 'SECURITY.md', 'THIRD_PARTY_NOTICES.md', '.gitattributes', 'assets/icon.ico', 'assets/icon.png', 'docs/images/shelf.png', 'docs/images/reader.png', 'docs/images/notes.png']) {
  if (!existsSync(path.join(repositoryRoot, requiredFile))) throw new Error(`缺少公开项目文件：${requiredFile}`)
}
const gitattributes = readFileSync(path.join(repositoryRoot, '.gitattributes'), 'utf8')
if (!gitattributes.includes('* text=auto eol=lf') || !gitattributes.includes('*.png binary') || !gitattributes.includes('*.ico binary')) {
  throw new Error('.gitattributes 未固定 LF 文本和二进制资源')
}
const packageManifest = JSON.parse(readFileSync(path.join(repositoryRoot, 'package.json'), 'utf8'))
for (const file of ['README.md', 'README.zh-CN.md', 'README.ja.md']) {
  const text = readFileSync(path.join(repositoryRoot, file), 'utf8')
  const version = packageManifest.version
  const release = 'https://github.com/congcn666-ux/CongRead/releases'
  for (const marker of [`${release}/tag/v${version}-preview`, '仅本书', '恢复继承全局', '(docs/test-window-behavior.md)']) {
    if (!text.includes(marker)) throw new Error(`${file} 缺少 ${marker}`)
  }
  for (const asset of [`CongRead-${version}.Setup.exe`, `CongRead-win32-x64-${version}.zip`]) {
    const link = `(${release}/download/v${version}-preview/${asset})`
    if (!text.includes(link) || !text.includes(`Get-FileHash .\\${asset} -Algorithm SHA256`)) {
      throw new Error(`${file} 缺少 ${asset} 的下载链接或校验命令`)
    }
  }
}
const licenseText = readFileSync(path.join(repositoryRoot, 'LICENSE'), 'utf8')
for (const marker of ['MIT + NO CLAUDE License (MITNC-1.0)', 'SPDX-License-Identifier: LicenseRef-MITNC-1.0', 'Copyright (c) 2026 congcn666-ux', 'NO CLAUDE EXCLUSION']) {
  if (!licenseText.includes(marker)) {
    throw new Error(`LICENSE 缺少 MITNC-1.0 必要条款：${marker}`)
  }
}
for (const file of ['README.md', 'README.zh-CN.md', 'README.ja.md']) {
  const text = readFileSync(path.join(repositoryRoot, file), 'utf8')
  if (!text.includes('MITNC-1.0')) {
    throw new Error(`${file} 未声明 MITNC-1.0 许可证`)
  }
}
if (packageManifest.version !== '0.5.2' || packageManifest.license !== 'SEE LICENSE IN LICENSE') {
  throw new Error('package.json 未声明 0.5.2 与 SEE LICENSE IN LICENSE（MITNC-1.0）许可证')
}
if (!Array.isArray(packageManifest.keywords) || !packageManifest.keywords.includes('ebook-reader') || !packageManifest.keywords.includes('epub-reader')) {
  throw new Error('package.json 缺少用于可发现性的 keywords 列表')
}
const readmeZh = readFileSync(path.join(repositoryRoot, 'README.zh-CN.md'), 'utf8')
if (readmeZh.includes('## 后续版本设计') || readmeZh.includes('## MVP 决策') || readmeZh.includes('本地 TXT 电子书阅读器')) {
  throw new Error('README.zh-CN.md 仍把已完成功能写成后续计划或仅支持 TXT')
}
const packageDescription = JSON.parse(readFileSync(path.join(repositoryRoot, 'package.json'), 'utf8')).description
if (!packageDescription.includes('EPUB') || !packageDescription.includes('PDF') || packageDescription.includes('TXT 电子书阅读器')) {
  throw new Error('package.json 描述未覆盖当前支持的格式')
}
for (const requiredText of ['F01-01', '自建', '误判', '卷/章', 'UTF-16', 'tests/fixtures/chapters/corpus.ts',
  'F01-05A', 'chapter_analyses', '已知历史前缀', '回滚', 'pending', 'F01-05B—08',
  'F01-05B', 'SqliteChaptersRepository', '128', '预期分析代次', 'upsert', 'F01-05C—08',
  'F01-05C1', 'ChapterAnalysisOptions', '64 Ki', 'F01-05C2—3',
  'F01-05C2', 'chapter-worker.js', 'runChapterWorker', '共享原子', '实际 exit', 'F01-05C3',
  'createChapterProcessor', 'BEGIN IMMEDIATE', 'finalizing', 'F01-05D', 'ChapterMaintenance',
  'F01-05D2A', 'captureChapterSearchSources', 'F01-06A', 'ChapterNavigation', 'getVisibleOutline()',
  'chapters.status', 'chapters.page', 'chapters.locate', '20,000', 'F01-06B/C',
  'F01-06B', 'ChapterPanel', 'rangeExtractor', '可见焦点', 'F01-06C',
  'useChapterStatus', 'useCurrentChapter', 'getVirtualItemForOffset', 'aria-current', '150 ms',
  'F01-07A1', 'chapter_hidden_choices', 'chapter_hidden_state', '100,000', 'data.id',
  'F01-07A2', 'chapters.hide', 'chapters.hiddenStatus', 'chapters.hiddenPage', 'chapters.restore',
  'hiddenRevision', 'BEGIN IMMEDIATE', 'chaptersCommitted',
  'F01-07B', 'useHiddenChapters', 'HiddenChapterManager', '撤销隐藏', '实际加载页的修订',
  'F01-07C', '真实 Worker 重现', 'F01-08', 'computing-reading-overlap.json',
  'contentLength < completedUnits < totalUnits']) {
  if (!chapterAnalysis.includes(requiredText)) throw new Error(`章节分析说明缺少必要内容：${requiredText}`)
}

const v1TaskModules = [
  '00-domain-locator-ipc.md',
  '01-storage-migration.md',
  '02-background-tasks.md',
  '03-format-import-pipeline.md',
  '04-search-index.md',
  'f01-chapters.md',
  'f02-book-search.md',
  'f03-bookmarks.md',
  'f04-themes.md',
  'f05-typography.md',
  'f06-shortcuts.md',
  'f07-immersive-fullscreen.md',
  'f08-encoding.md',
  'f09-annotations.md',
  'f10-export.md',
  'f11-library-organization.md',
  'f12-reading-stats.md',
  'f13-batch-import.md',
  'f14-drag-drop.md',
  'f15-metadata-covers.md',
  'f16-trash.md',
  'f17-library-search.md',
  'f18-backup-restore.md',
  'f19-epub.md',
  'f20-pagination.md',
  'f21-pdf.md',
  'f22-auto-update.md',
]

if (!existsSync(technicalDesignPath)) throw new Error('缺少 docs/TECHNICAL_DESIGN.md')
if (!existsSync(productDesignPath)) throw new Error('缺少 PRODUCT_DESIGN.md')
if (!existsSync(enhancedProductDesignPath)) throw new Error('缺少 docs/V1_PRODUCT_REQUIREMENTS.md')
if (!existsSync(enhancedTechnicalDesignPath)) throw new Error('缺少 docs/V1_TECHNICAL_DESIGN.md')
if (existsSync(vibeCodingPromptPath)) {
  const vibeCodingPromptContent = readFileSync(vibeCodingPromptPath, 'utf8')
  for (const requiredText of [
    '# CongRead V1 无人值守 Vibe Coding 起始 Prompt',
    'docs/tasks/progress.md',
    '每个模块生成一个专属子 Agent',
    'npm run verify',
    '不要暂停并向用户提问',
    '## 十一、退出条件',
  ]) {
    if (!vibeCodingPromptContent.includes(requiredText)) {
      throw new Error(`docs/prompt.md 缺少必要内容：${requiredText}`)
    }
  }
}

const content = readFileSync(technicalDesignPath, 'utf8')
const requiredSections = [
  '# CongRead MVP 技术方案',
  '## 2. 技术选型结论',
  '## 3. 总体架构',
  '## 5. 文件导入与文本处理',
  '## 8. 阅读进度方案',
  '## 11. 测试与质量保障',
  '## 15. 方案决策摘要',
]

for (const section of requiredSections) {
  if (!content.includes(section)) throw new Error(`技术方案缺少必要章节：${section}`)
}

const enhancedDocuments = [
  {
    path: enhancedProductDesignPath,
    sections: [
      '# CongRead 增强版产品设计需求',
      '## 4. 范围与优先级',
      '## 5. 功能需求',
      '## 6. 明确不做',
      '## 9. 版本路线图',
      '## 10. 整体验收标准',
    ],
  },
  {
    path: enhancedTechnicalDesignPath,
    sections: [
      '# CongRead 增强版技术方案',
      '## 3. 演进后的总体架构',
      '## 5. 统一领域模型',
      '## 6. 数据存储与迁移',
      '## 7. 格式适配器与导入流水线',
      '## 16. 测试策略',
      '## 18. 分阶段实施与依赖',
      '## 20. 开发准入与完成定义',
    ],
  },
]

for (const document of enhancedDocuments) {
  const documentContent = readFileSync(document.path, 'utf8')
  for (const section of document.sections) {
    if (!documentContent.includes(section)) {
      throw new Error(`${path.basename(document.path)} 缺少必要章节：${section}`)
    }
  }
}

if (existsSync(v1TaskProgressPath)) {
  const progressContent = readFileSync(v1TaskProgressPath, 'utf8')
  const chapterTaskContent = readFileSync(path.join(v1TasksDirectory, 'f01-chapters.md'), 'utf8')
  for (const task of ['F01-05D1', 'F01-05D2A', 'F01-05D2B', 'F01-05D2C', 'F01-05D2D', 'F01-05D3', 'F01-05D4']) {
    if (!chapterTaskContent.includes(`- [ ] \`${task}\``) && !chapterTaskContent.includes(`- [x] \`${task}\``)) {
      throw new Error(`章节应用集成缺少子任务：${task}`)
    }
  }
  for (const moduleFile of v1TaskModules) {
    const modulePath = path.join(v1TasksDirectory, moduleFile)
    if (!existsSync(modulePath)) throw new Error(`缺少 V1 任务模块：${moduleFile}`)
    if (!progressContent.includes(`(./${moduleFile})`)) {
      throw new Error(`progress.md 未追踪任务模块：${moduleFile}`)
    }

    const moduleContent = readFileSync(modulePath, 'utf8')
    for (const requiredText of ['# ', '需求映射：', '依赖模块：', '## 最小任务清单', '## 模块完成标准']) {
      if (!moduleContent.includes(requiredText)) {
        throw new Error(`${moduleFile} 缺少必要内容：${requiredText}`)
      }
    }
    const taskItems = [...moduleContent.matchAll(/^- \[([ x])\] `([^`]+)`([^\r\n]*)/gm)]
    if (taskItems.length === 0) {
      throw new Error(`${moduleFile} 缺少带任务编号的 checklist`)
    }
    for (const taskItem of taskItems) {
      if (taskItem[1] === 'x' && !/（实现：`[0-9a-f]{7,40}`）/.test(taskItem[3])) {
        throw new Error(`${moduleFile} 的已完成任务 ${taskItem[2]} 缺少实现 commit SHA`)
      }
      if (taskItem[1] === 'x') {
        const unfinishedChild = taskItems.find((child) => child[1] !== 'x' && child[2].startsWith(taskItem[2]) &&
          /^[A-Z]/.test(child[2].slice(taskItem[2].length)))
        if (unfinishedChild) throw new Error(`${moduleFile} 的已完成任务 ${taskItem[2]} 仍有未完成子项 ${unfinishedChild[2]}`)
      }
    }

    const progressLine = progressContent
      .split(/\r?\n/)
      .find((line) => line.includes(`](./${moduleFile})`))
    const moduleMarkedComplete = progressLine?.startsWith('- [x]') ?? false
    if (moduleMarkedComplete) {
      if (taskItems.some((taskItem) => taskItem[1] !== 'x')) {
        throw new Error(`${moduleFile} 仍有未完成任务，progress.md 不得标记完成`)
      }
      const completionSection = moduleContent.split('## 模块完成标准')[1] ?? ''
      const completionItems = [...completionSection.matchAll(/^- \[([ x])\] /gm)]
      if (completionItems.length === 0 || completionItems.some((item) => item[1] !== 'x')) {
        throw new Error(`${moduleFile} 的模块完成标准尚未全部满足，progress.md 不得标记完成`)
      }
    }
  }

  for (let featureNumber = 1; featureNumber <= 22; featureNumber += 1) {
    const featureCode = `F${String(featureNumber).padStart(2, '0')}`
    if (!progressContent.includes(`[${featureCode} `)) {
      throw new Error(`progress.md 缺少功能模块：${featureCode}`)
    }
  }
}

const relativeLinkPattern = /\[[^\]]+\]\((?!https?:\/\/|#)([^)]+)\)/g
const rulesPath = path.join(repositoryRoot, 'AGENTS.md')
const handoffPath = path.join(repositoryRoot, 'HANDOFF.md')
if (existsSync(rulesPath) || existsSync(handoffPath) || existsSync(vibeCodingPromptPath)) {
  for (const [file, markers] of [
    [rulesPath, ['接着干', '(HANDOFF.md)', 'git status -sb', 'git diff --cached', '未跟踪', 'npm run verify']],
    [vibeCodingPromptPath, ['(../AGENTS.md)', '(../HANDOFF.md)']],
  ]) {
    if (!existsSync(file)) throw new Error(`本地交接文件缺失：${path.basename(file)}`)
    const content = readFileSync(file, 'utf8')
    for (const marker of markers) {
      if (!content.includes(marker)) throw new Error(`${file} 缺少交接规则：${marker}`)
    }
  }
  if (!existsSync(handoffPath)) throw new Error('本地交接文件缺失：HANDOFF.md')
  const handoff = readFileSync(handoffPath, 'utf8')
  for (const title of ['当前任务', '工作现场', '验证与阻塞', '下一步', '持续约束']) {
    const section = handoff.split(/^## /m).find(part => part.startsWith(title + '\n') || part.startsWith(title + '\r\n'))
    if (!section?.slice(title.length).trim()) throw new Error(`交接内容缺失：${title}`)
  }
  if (!/\]\(docs\/tasks\/[^)]+\.md\)/.test(handoff)) throw new Error('交接记录缺少任务清单链接')
}
const releaseChecklistPath = path.join(repositoryRoot, 'docs', 'release-checklist.md')
if (!existsSync(releaseChecklistPath)) throw new Error('缺少 docs/release-checklist.md')
const releaseChecklist = readFileSync(releaseChecklistPath, 'utf8')
for (const title of ['## 升级演练', '## 发布回滚演练', '## 22 项全量回归', '## 发布前检查']) {
  if (!releaseChecklist.includes(title)) throw new Error(`发布清单缺少章节：${title}`)
}
for (let featureNumber = 1; featureNumber <= 22; featureNumber += 1) {
  const featureCode = `F${String(featureNumber).padStart(2, '0')}`
  const row = releaseChecklist.split(/\r?\n/).find(line => line.startsWith(`| ${featureCode} `))
  if ((row?.match(/\]\(\.\.\/tests\/[^)]+\.test\.tsx?\)|\]\(\.\.\/tests\/e2e\/[^)]+\.spec\.ts\)/g) ?? []).length < 2) {
    throw new Error(`发布清单的回归矩阵缺少 ${featureCode} 的两条测试`)
  }
}
const documentsWithLinks = [
  rulesPath,
  releaseChecklistPath,
  handoffPath,
  testWindowBehaviorPath,
  technicalDesignPath,
  enhancedProductDesignPath,
  enhancedTechnicalDesignPath,
  path.join(v1TasksDirectory, 'README.md'),
  v1TaskProgressPath,
  vibeCodingPromptPath,
  ...v1TaskModules.map((moduleFile) => path.join(v1TasksDirectory, moduleFile)),
].filter((documentPath) => existsSync(documentPath))
for (const documentPath of documentsWithLinks) {
  const documentContent = readFileSync(documentPath, 'utf8')
  for (const match of documentContent.matchAll(relativeLinkPattern)) {
    const target = match[1].split('#')[0]
    if (!target.trim()) continue
    const resolvedPath = path.resolve(path.dirname(documentPath), target)
    if (!existsSync(resolvedPath)) {
      throw new Error(`${path.basename(documentPath)} 包含无效的相对链接：${target}`)
    }
  }
}

console.log('文档测试通过。')
