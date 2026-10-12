import { createTxtLocator, type TxtLocator } from '../../../shared/locator'
import { MAX_BOOK_BYTES } from '../../../shared/models'
import { AppError } from '../errors'

export const MAX_CHAPTER_CANDIDATE_UNITS = 256
export const CHAPTER_PROGRESS_STEP_UNITS = 64 * 1024
export interface ChapterAnalysisOptions {
  /** A real AbortSignal or a read-only shared-atomic probe supplied inside a worker. */
  readonly signal?: Pick<AbortSignal, 'aborted'>
  readonly reportProgress?: (completedUnits: number, totalUnits: number) => void
}
const MAX_LINE_UNITS = 1024
export type ChapterHeadingKind = 'chapter' | 'episode' | 'volume'
export type ChapterNumberStyle = 'arabic' | 'fullwidth' | 'chinese' | 'roman'
export interface TxtChapterCandidate {
  readonly lineNumber: number
  readonly title: string
  readonly kind: ChapterHeadingKind
  readonly locator: TxtLocator
  readonly numberText: string
  readonly numberStyle: ChapterNumberStyle
  readonly features: {
    readonly titleLength: number
    readonly tailLength: number
    readonly sentencePunctuationCount: number
    readonly hasDelimiter: boolean
    readonly blankBefore: boolean
    readonly blankAfter: boolean
  }
}
const NUMBER = '(?:[0-9０-９]+|[零〇一二三四五六七八九十百千万两]+)'
const chinese = new RegExp(`^第[ \\t　]*(${NUMBER})[ \\t　]*([章回卷])([\\s\\S]*)$`)
const volume = new RegExp(`^卷[ \\t　]*(${NUMBER})([\\s\\S]*)$`)
const english = /^chapter[ \t]+([0-9]+|[ivxlcdm]+)(?=$|[\s:：.．—-])([\s\S]*)$/i
interface Line { readonly start: number; readonly end: number; readonly title: string; readonly indent: number; readonly blank: boolean }
function lineAt(text: string, start: number): Line | null {
  if (start > text.length) return null
  const newline = text.indexOf('\n', start), end = newline < 0 ? text.length : newline
  // Bound all regex inputs and avoid retaining or copying a giant body line as a title.
  const raw = end - start <= MAX_LINE_UNITS ? text.slice(start, end) : null
  return { start, end, title: raw?.trim() ?? '', indent: raw ? raw.length - raw.trimStart().length : 0, blank: raw !== null && raw.trim().length === 0 }
}
export function assertChapterAnalysisNotCancelled(signal?: ChapterAnalysisOptions['signal']): void {
  if (signal?.aborted) throw new AppError('CANCELLED', '章节分析已取消。')
}
/** Candidate extraction only, not scoring or navigation. Input offsets are never normalized here. */
export function* scanTxtChapterCandidates(text: string, options: ChapterAnalysisOptions = {}): IterableIterator<TxtChapterCandidate> {
  if (typeof text !== 'string') throw new AppError('INVALID_REQUEST', '章节分析输入无效。')
  if (text.length > 2 * MAX_BOOK_BYTES) throw new AppError('FILE_TOO_LARGE', '章节分析文本超过大小限制。')
  if (options.reportProgress !== undefined && typeof options.reportProgress !== 'function') throw new AppError('INVALID_REQUEST', '章节分析进度回调无效。')
  assertChapterAnalysisNotCancelled(options.signal)
  let lastReported = -1
  const progress = (completed: number) => {
    if (options.reportProgress && completed !== lastReported &&
      (lastReported < 0 || completed === text.length || completed - lastReported >= CHAPTER_PROGRESS_STEP_UNITS)) {
      options.reportProgress(completed, text.length); lastReported = completed
    }
  }
  progress(0)
  let previous: Line | null = null, current = lineAt(text, 0), lineNumber = 1
  while (current) {
    assertChapterAnalysisNotCancelled(options.signal)
    const next = lineAt(text, current.end + 1), { title } = current
    if (title.length > 0 && title.length <= MAX_CHAPTER_CANDIDATE_UNITS) {
      const zh = chinese.exec(title), vol = zh ? null : volume.exec(title), en = zh || vol ? null : english.exec(title)
      const numberText = zh?.[1] ?? vol?.[1] ?? en?.[1]
      if (numberText !== undefined) {
        const kind: ChapterHeadingKind = vol || zh?.[2] === '卷' ? 'volume' : zh?.[2] === '回' ? 'episode' : 'chapter'
        const tail = zh?.[3] ?? vol?.[2] ?? en?.[2] ?? '', suffix = tail.trim().replace(/^[:：.．—-][ \t　]*/, '')
        const numberStyle: ChapterNumberStyle = /^[0-9]+$/.test(numberText) ? 'arabic' : /^[０-９]+$/.test(numberText) ? 'fullwidth' : en ? 'roman' : 'chinese'
        yield Object.freeze({ lineNumber, title, kind, numberText, numberStyle,
          locator: Object.freeze(createTxtLocator(current.start + current.indent, text.length)),
          features: Object.freeze({ titleLength: title.length, tailLength: suffix.length,
            sentencePunctuationCount: suffix.match(/[，,。.!！?？;；]/g)?.length ?? 0,
            hasDelimiter: /^[\s:：.．—-]/.test(tail), blankBefore: previous?.blank ?? true, blankAfter: next?.blank ?? true }) })
      }
    }
    progress(Math.min(current.end + 1, text.length))
    previous = current; current = next; lineNumber++
  }
  assertChapterAnalysisNotCancelled(options.signal)
}
