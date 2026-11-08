import { createTxtLocator, type TxtLocator } from '../../../shared/locator'
import { MAX_TXT_CHAPTERS } from '../../../shared/chapters/contracts'
import { AppError } from '../errors'
import { assertChapterAnalysisNotCancelled, type ChapterAnalysisOptions, type ChapterHeadingKind } from './candidates'
import { selectTxtChapterCandidates, TXT_CHAPTER_RULE_VERSION } from './scoring'

export { MAX_TXT_CHAPTERS }
export interface TxtChapterOutlineEntry {
  readonly title: string
  readonly kind: ChapterHeadingKind
  readonly number: number
  readonly level: 0 | 1
  readonly order: number
  readonly parentOrder: number | null
  readonly start: TxtLocator
  /** Exclusive range end; a volume encloses its child chapters, not just its heading line. */
  readonly end: TxtLocator
}
export interface TxtChapterOutline {
  readonly ruleVersion: number
  readonly contentLength: number
  readonly chapters: readonly TxtChapterOutlineEntry[]
}
type Draft = Omit<TxtChapterOutlineEntry, 'end'> & { end: TxtLocator | null }
/** Pure Main-only analysis. Persistence assigns stable book-specific identities in F01-05. */
export function analyzeTxtChapters(text: string, options: ChapterAnalysisOptions = {}): TxtChapterOutline {
  const drafts: Draft[] = [], open: Draft[] = []
  let volumeOrder: number | null = null
  for (const { candidate, number } of selectTxtChapterCandidates(text, options)) {
    if (drafts.length >= MAX_TXT_CHAPTERS) throw new AppError('FILE_TOO_LARGE', '章节数量超过分析上限。')
    const order = drafts.length
    if (candidate.kind === 'volume') volumeOrder = order
    const parentOrder = candidate.kind === 'volume' ? null : volumeOrder, level = parentOrder === null ? 0 : 1
    // Source order, never title/number/locale sorting: numbering may reset in each volume.
    while (open.length && open.at(-1)!.level >= level) open.pop()!.end = candidate.locator
    const draft: Draft = { title: candidate.title, kind: candidate.kind, number, level, order, parentOrder, start: candidate.locator, end: null }
    drafts.push(draft); open.push(draft)
  }
  assertChapterAnalysisNotCancelled(options.signal)
  const end = Object.freeze(createTxtLocator(text.length, text.length))
  for (const draft of open) { assertChapterAnalysisNotCancelled(options.signal); draft.end = end }
  const chapters = Object.freeze(drafts.map((draft) => {
    assertChapterAnalysisNotCancelled(options.signal)
    if (draft.end === null || draft.end.offset < draft.start.offset) throw new AppError('STORAGE_FAILED', '章节分析结果无效。')
    return Object.freeze({ ...draft, end: draft.end })
  }))
  return Object.freeze({ ruleVersion: TXT_CHAPTER_RULE_VERSION, contentLength: text.length, chapters })
}
