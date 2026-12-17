import { expect, it } from 'vitest'
import { serializeText } from '../../src/main/services/export/text'
import type { ExportEntry } from '../../src/main/services/export/book'

const time = '2026-12-17T01:00:00.000Z'
const entry: ExportEntry = { kind: 'note', chapter: null, quote: '  首行\r\n\r第二行\u2028😀\u2029末行 ',
  note: '# 笔记\n【2】书签\n*原样*', createdAt: time, updatedAt: time, orphaned: true }

it('TXT 用 CRLF 统一多种换行，保留空行、空格、特殊字符和笔记缩进', () => {
  const result = serializeText({ title: '书\r\n名', author: null, entries: [entry] })
  expect(result).toBe(['书名  书 名', '作者  未知作者', '', '【1】笔记（孤立摘录）', '章节  未分章', '创建时间  ' + time,
    '原文', '    首行', '  ', '  第二行', '  😀', '  末行 ', '笔记', '  # 笔记', '  【2】书签', '  *原样*', ''].join('\r\n'))
  const bytes = Buffer.from(result, 'utf8')
  expect(bytes.subarray(0, 3)).toEqual(Buffer.from('书'))
  expect(new TextDecoder('utf-8', { fatal: true }).decode(bytes)).toBe(result)
})

it('区分没有摘录的书签、修改过的划线与空书', () => {
  const book = { title: '游记', author: '作者甲' }
  expect(serializeText({ ...book, entries: [] })).toBe('书名  游记\r\n作者  作者甲\r\n\r\n暂无书签或批注。\r\n')
  const mark = { ...entry, orphaned: false, chapter: '第一章', note: null }
  const text = serializeText({ ...book, entries: [{ ...mark, kind: 'bookmark', quote: null },
    { ...mark, kind: 'underline', updatedAt: '2026-12-17T02:00:00.000Z' }, { ...mark, kind: 'highlight' }] })
  expect(text).toContain('【1】书签\r\n章节  第一章')
  expect(text).toContain('原文\r\n  无摘录\r\n\r\n【2】下划线')
  expect(text).toContain('修改时间  2026-12-17T02:00:00.000Z')
  expect(text).toContain('【3】高亮')
  expect(text).not.toContain('笔记')
})
