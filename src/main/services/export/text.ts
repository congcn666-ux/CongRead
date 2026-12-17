import type { BookExport } from './book'
import { kinds, singleLine, splitLines } from './format'

/** UTF-8 without BOM, CRLF including the final line. Indent user lines to distinguish them from labels. */
export function serializeText(book: BookExport): string {
  const lines = ['书名  ' + singleLine(book.title), '作者  ' + singleLine(book.author ?? '未知作者')]
  if (!book.entries.length) lines.push('', '暂无书签或批注。')
  for (const [index, entry] of book.entries.entries()) {
    lines.push('', `【${index + 1}】${kinds[entry.kind]}${entry.orphaned ? '（孤立摘录）' : ''}`,
      '章节  ' + singleLine(entry.chapter ?? '未分章'), '创建时间  ' + entry.createdAt)
    if (entry.updatedAt !== entry.createdAt) lines.push('修改时间  ' + entry.updatedAt)
    lines.push('原文', ...splitLines(entry.quote ?? '无摘录').map(line => '  ' + line))
    if (entry.note !== null) lines.push('笔记', ...splitLines(entry.note).map(line => '  ' + line))
  }
  return lines.join('\r\n') + '\r\n'
}
