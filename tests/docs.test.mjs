import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const technicalDesignPath = path.join(repositoryRoot, 'docs', 'TECHNICAL_DESIGN.md')
const productDesignPath = path.join(repositoryRoot, 'PRODUCT_DESIGN.md')
const enhancedProductDesignPath = path.join(repositoryRoot, 'docs', 'V1_PRODUCT_REQUIREMENTS.md')
const enhancedTechnicalDesignPath = path.join(repositoryRoot, 'docs', 'V1_TECHNICAL_DESIGN.md')

if (!existsSync(technicalDesignPath)) throw new Error('缺少 docs/TECHNICAL_DESIGN.md')
if (!existsSync(productDesignPath)) throw new Error('缺少 PRODUCT_DESIGN.md')
if (!existsSync(enhancedProductDesignPath)) throw new Error('缺少 docs/V1_PRODUCT_REQUIREMENTS.md')
if (!existsSync(enhancedTechnicalDesignPath)) throw new Error('缺少 docs/V1_TECHNICAL_DESIGN.md')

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

const relativeLinkPattern = /\[[^\]]+\]\((?!https?:\/\/|#)([^)]+)\)/g
const documentsWithLinks = [technicalDesignPath, enhancedProductDesignPath, enhancedTechnicalDesignPath]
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
