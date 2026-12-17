import type { BookExport, ExportEntry } from './book'

const kinds = { bookmark: '书签', highlight: '高亮', underline: '下划线', note: '笔记' }

function literal(line: string) {
  return line.replace(/[!-/:-@\[-`{-~]/g, char => '\\' + char)
    .replace(/^[ \t]+|[ \t]+$/g, spaces => spaces.replace(/ /g, '&#32;').replace(/\t/g, '&#9;'))
}

function heading(value: string) {
  return literal(value.replace(/[\r\n\u2028\u2029]+/g, ' '))
}

function quoted(value: string) {
  return value.split(/\r\n|[\n\r\u2028\u2029]/).map(line => '> ' + literal(line)).join('  \n')
}

function entryText(entry: ExportEntry, number: number) {
  const lines = [`### ${number}. ${kinds[entry.kind]}`, '创建时间 ' + entry.createdAt]
  if (entry.updatedAt !== entry.createdAt) lines.push('修改时间 ' + entry.updatedAt)
  lines.push('原文', quoted(entry.quote ?? '无摘录'))
  if (entry.note !== null) lines.push('笔记', quoted(entry.note))
  return lines.join('\n\n')
}

export function serializeMarkdown(book: BookExport): string {
  const parts = ['# ' + heading(book.title), '作者 ' + heading(book.author ?? '未知作者')]
  if (!book.entries.length) parts.push('暂无书签或批注。')
  let previous: ExportEntry | undefined
  for (const [index, entry] of book.entries.entries()) {
    if (!previous || previous.chapter !== entry.chapter || previous.orphaned !== entry.orphaned) {
      const section = heading(entry.chapter ?? '未分章')
      parts.push('## ' + (entry.orphaned ? '孤立摘录 · ' : '') + section)
    }
    parts.push(entryText(entry, index + 1))
    previous = entry
  }
  return parts.join('\n\n') + '\n'
}
