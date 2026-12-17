import type { AnnotationRecord } from '../../../shared/ipc'
import type { StoredTxtChapter } from '../../db/chapters-repository'

export interface ExportEntry extends Pick<AnnotationRecord, 'kind' | 'quote' | 'note' | 'createdAt' | 'updatedAt'> {
  chapter: string | null
  orphaned: boolean
}

export interface BookExport {
  title: string
  author: string | null
  entries: ExportEntry[]
}

const order = { bookmark: 0, highlight: 1, underline: 2, note: 3 }
type Positioned = { offset: number; record: AnnotationRecord }

/** Resolve the deepest visible heading in one forward pass, including marks saved before analysis. */
export function exportEntries(records: Positioned[], chapters: readonly StoredTxtChapter[], contentLength: number): ExportEntry[] {
  records.sort((a, b) => Number(!!a.record.orphaned) - Number(!!b.record.orphaned) ||
    a.offset - b.offset || order[a.record.kind] - order[b.record.kind] ||
    a.record.createdAt.localeCompare(b.record.createdAt) || (a.record.id < b.record.id ? -1 : a.record.id > b.record.id ? 1 : 0))
  let parent: StoredTxtChapter | undefined
  let child: StoredTxtChapter | undefined
  let next = 0
  return records.map(({ offset, record }) => {
    const { kind, quote, note, createdAt, updatedAt, orphaned = false } = record
    let chapter = record.chapterTitle ?? null
    if (!orphaned) {
      // An end-of-book bookmark belongs to the last character's chapter.
      const position = Math.min(offset, contentLength - 1)
      while (next < chapters.length && chapters[next].start.offset <= position) {
        const current = chapters[next++]
        if (current.level === 0) {
          parent = current
          child = undefined
        } else child = current
      }
      chapter = child && position < child.end.offset ? child.title
        : parent && position < parent.end.offset ? parent.title : null
    }
    return { kind, chapter, quote, note, createdAt, updatedAt, orphaned }
  })
}
