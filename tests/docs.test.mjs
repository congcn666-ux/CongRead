import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const technicalDesignPath = path.join(repositoryRoot, 'docs', 'TECHNICAL_DESIGN.md')
const productDesignPath = path.join(repositoryRoot, 'PRODUCT_DESIGN.md')

if (!existsSync(technicalDesignPath)) throw new Error('缺少 docs/TECHNICAL_DESIGN.md')
if (!existsSync(productDesignPath)) throw new Error('缺少 PRODUCT_DESIGN.md')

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

const relativeLinkPattern = /\[[^\]]+\]\((?!https?:\/\/|#)([^)]+)\)/g
for (const match of content.matchAll(relativeLinkPattern)) {
  const target = match[1].split('#')[0]
  if (!target.trim()) continue
  const resolvedPath = path.resolve(path.dirname(technicalDesignPath), target)
  if (!existsSync(resolvedPath)) throw new Error(`技术方案包含无效的相对链接：${target}`)
}

console.log('文档测试通过。')
