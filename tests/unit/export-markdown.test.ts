import { expect, it } from 'vitest'
import type { ExportEntry } from '../../src/main/services/export/book'
import { serializeMarkdown } from '../../src/main/services/export/markdown'

const entry: ExportEntry = {
  kind: 'note', chapter: '卷一', quote: '原文😀', note: '笔记正文',
  createdAt: '2026-12-17T01:00:00.000Z', updatedAt: '2026-12-17T02:00:00.000Z', orphaned: false,
}

it('同一章节只生成一个标题，孤立摘录另列，保留时间和类型', () => {
  const text = serializeMarkdown({ title: '山河', author: '作者甲', entries: [
    entry, { ...entry, kind: 'bookmark', quote: null, note: null, updatedAt: entry.createdAt },
    { ...entry, kind: 'highlight', note: null }, { ...entry, kind: 'underline', note: null, orphaned: true },
  ] })
  expect(text.match(/^#+ .+$/gm)).toEqual(['# 山河', '## 卷一', '### 1. 笔记', '### 2. 书签', '### 3. 高亮',
    '## 孤立摘录 · 卷一', '### 4. 下划线'])
  expect(text).toContain('作者 作者甲')
  expect(text).toContain('创建时间 ' + entry.createdAt + '\n\n修改时间 ' + entry.updatedAt)
  expect(text).toContain('原文\n\n> 原文😀\n\n笔记\n\n> 笔记正文')
  expect(text).toContain('> 无摘录')
  expect(text).not.toContain('\r')
})

it('标题、作者、章节、摘录及笔记均不能注入块、图片、链接、HTML 或表格', () => {
  const attack = '# 假标题\r\n\r\n![图](file:///secret)\n<script>x</script>\u2028~~~\r> | *a* `b` &amp;'
  const text = serializeMarkdown({ title: attack, author: attack, entries: [
    { ...entry, chapter: attack, quote: attack, note: '    代码\n\n' + attack },
  ] })
  expect(text.match(/^#+ /gm)).toEqual(['# ', '## ', '### '])
  expect(text.match(/\\# 假标题/g)).toHaveLength(5)
  for (const unsafe of ['![图]', 'file://', '<script>', '~~~', '*a*', '`b`', '&amp;', '\r', '\u2028']) {
    expect(text).not.toContain(unsafe)
  }
  expect(text).toContain('> &#32;&#32;&#32;&#32;代码  \n>   \n> \\# 假标题')
})

it('空集合和缺省元数据有明确文本', () => {
  expect(serializeMarkdown({ title: '空书', author: null, entries: [] }))
    .toBe('# 空书\n\n作者 未知作者\n\n暂无书签或批注。\n')
  expect(serializeMarkdown({ title: '散文', author: null, entries: [{ ...entry, chapter: null }] })).toContain('## 未分章')
})
