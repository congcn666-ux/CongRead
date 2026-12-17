import { render } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { captureAnnotationSelection } from '../../src/renderer/features/annotations/selection'
import { indexMarkSegments } from '../../src/renderer/features/annotations/useReaderMarks'
import type { BookContent } from '../../src/shared/models'
import { splitTextIntoBlocks } from '../../src/shared/text'
import { MAX_TEXT_SNIPPET_LENGTH, validateV1IpcRequest } from '../../src/shared/validation'
import { V1_IPC_CHANNELS } from '../../src/shared/ipc'

const selection = document.getSelection()!
afterEach(() => selection.removeAllRanges())

function mount(text = '未挂载段落\n  第一行😀\n\n下一行  ', length = 1500, first = 0) {
  const content: BookContent = { text, book: {
    id: 'book-id', contentHash: 'a'.repeat(64), contentLength: text.length, title: '样书', originalFileName: '书.txt',
    originalPath: '', sourceEncoding: 'utf-8', importedAt: '2026-12-17T00:00:00.000Z', lastReadAt: null,
    progress: { anchorOffset: 0, percentage: 0, updatedAt: null },
  } }
  const blocks = splitTextIntoBlocks(text, length)
  const { container } = render(<article data-book-id={content.book.id} data-content-hash={content.book.contentHash}>
    {blocks.slice(first).map((block, i) => <p key={block.id} className="text-block" data-index={i + first}>{block.text}</p>)}
  </article>)
  const article = container.querySelector('article')!
  const nodes = Array.from(article.children, row => row.firstChild!)
  const read = () => captureAnnotationSelection(article, content, blocks)
  return { article, nodes, content, read }
}

it('跨虚拟段落保留换行、空段、空格与 UTF-16 原文偏移，清空选择后快照依然可用', () => {
  const { nodes, read, content } = mount(undefined, 1500, 1)
  selection.setBaseAndExtent(nodes[0], 1, nodes[2], 2)
  const captured = read()
  selection.removeAllRanges()
  expect(read()).toBeNull()
  const quote = ' 第一行😀\n\n下一'
  const start = content.text.indexOf(quote)
  expect(captured).toMatchObject({ bookId: content.book.id, contentHash: content.book.contentHash, quote,
    start: { offset: start, quote: { exact: quote, prefix: '未挂载段落\n ', suffix: '行  ' } },
    end: { offset: start + quote.length } })
  expect(validateV1IpcRequest(V1_IPC_CHANNELS.annotations.create, Object.assign({ kind: 'highlight', note: null }, captured))).toBe(true)
  if (!captured || captured === 'too-long') throw new Error('缺少选区')
  const { bookId, start: left, end } = captured
  const timestamp = '2026-12-17T00:00:00.000Z'
  const mark = { id: 'mark-1', bookId, start: left, end, quote, kind: 'highlight' as const, note: null,
    createdAt: timestamp, updatedAt: timestamp }
  const rows = indexMarkSegments(content, splitTextIntoBlocks(content.text), [
    mark, { ...mark, orphaned: true }, { ...mark, bookId: 'other' }, { ...mark, quote: '失效' },
  ])
  expect([...rows]).toEqual([
    [1, [{ kind: 'highlight', start: 1, end: '  第一行😀\n'.length }]],
    [2, [{ kind: 'highlight', start: 0, end: 1 }]],
    [3, [{ kind: 'highlight', start: 0, end: 2 }]],
  ])
})

it('从块中间到块尾、元素边界和全文末尾都不加入排版换行', () => {
  const { article, nodes, read } = mount('甲乙丙丁😀', 2)
  selection.setBaseAndExtent(nodes[0], 1, article.children[1], 1)
  expect(read()).toMatchObject({ quote: '乙丙丁', start: { offset: 1 }, end: { offset: 4 } })
  selection.setBaseAndExtent(article, 1, article, 3)
  expect(read()).toMatchObject({ quote: '丙丁😀', end: { offset: 6 } })
  selection.setBaseAndExtent(nodes[2], 0, nodes[2], 1)
  expect(read()).toBeNull()
})

it('拒绝反向、空白、跨书、过期版本及缺少中间段落的选择', () => {
  const { article, nodes, read } = mount('甲\n  \n乙')
  const other = mount('甲\n  \n乙')
  selection.setBaseAndExtent(nodes[2], 1, nodes[0], 0)
  expect(read()).toBeNull()
  selection.setBaseAndExtent(nodes[1], 0, nodes[1], 2)
  expect(read()).toBeNull()
  selection.collapse(nodes[0], 0)
  expect(read()).toBeNull()
  selection.setBaseAndExtent(nodes[0], 0, other.nodes[2], 1)
  expect(read()).toBeNull()
  selection.setBaseAndExtent(nodes[0], 0, nodes[2], 1)
  article.dataset.bookId = 'other'
  expect(read()).toBeNull()
  article.dataset.bookId = 'book-id'
  article.dataset.contentHash = 'b'.repeat(64)
  expect(read()).toBeNull()
  article.dataset.contentHash = 'a'.repeat(64)
  article.children[1].remove()
  expect(read()).toBeNull()
})

it('区分超长选区和无效选择，引用上下文不会截断 emoji', () => {
  const { nodes, read } = mount('😀' + 'x'.repeat(15) + 'a'.repeat(MAX_TEXT_SNIPPET_LENGTH) + 'y'.repeat(15) + '😀')
  selection.setBaseAndExtent(nodes[0], 17, nodes[0], 17 + MAX_TEXT_SNIPPET_LENGTH)
  expect(read()).toMatchObject({ start: { quote: { prefix: 'x'.repeat(15), suffix: 'y'.repeat(15) } } })
  selection.extend(nodes[0], 18 + MAX_TEXT_SNIPPET_LENGTH)
  expect(read()).toBe('too-long')
})
