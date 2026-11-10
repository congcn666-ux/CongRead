import type { TaskSnapshot } from '../domain'
import type { IpcResult } from '../ipc/result'
import type { TxtLocator } from '../locator'

export const MAX_CHAPTER_PAGE_SIZE = 128
export const MAX_TXT_CHAPTERS = 20_000

export interface ChapterItem {
  readonly id: string
  readonly parentId: string | null
  readonly title: string
  readonly level: 0 | 1
  readonly order: number
  readonly start: TxtLocator
  readonly end: TxtLocator
}

export type ChapterFacts =
  | { readonly state: 'unsupported'; readonly reason: 'legacy' | 'format' }
  | { readonly state: 'unanalysed' | 'stale'; readonly contentHash: string; readonly contentLength: number }
  | { readonly state: 'ready'; readonly contentHash: string; readonly contentLength: number;
      readonly revision: string; readonly visibleCount: number }

export interface ChapterStatusRequest { readonly schemaVersion: 1; readonly bookId: string }
export interface ChapterStatus extends ChapterStatusRequest {
  readonly facts: ChapterFacts
  readonly task: TaskSnapshot | null
}
export interface ChapterPageRequest extends ChapterStatusRequest {
  readonly revision: string
  readonly cursor: string | null
  readonly pageSize: number
}
export interface ChapterPage extends ChapterStatusRequest {
  readonly revision: string
  readonly items: readonly ChapterItem[]
  readonly nextCursor: string | null
}
export interface ChapterLocateRequest extends ChapterStatusRequest {
  readonly revision: string
  /** From the book returned by the read operation that produced this locator. */
  readonly contentHash: string
  readonly locator: TxtLocator
}
export interface ChapterLocation extends ChapterStatusRequest {
  readonly revision: string
  readonly chapter: ChapterItem | null
}

export type ChapterStatusResponse = IpcResult<ChapterStatus>
export type ChapterPageResponse = IpcResult<ChapterPage>
export type ChapterLocateResponse = IpcResult<ChapterLocation>

export interface ChapterHideRequest extends ChapterStatusRequest {
  readonly contentHash: string
  readonly revision: string
  /** Independent monotonic hidden-choice identity; also prevents hide/restore/hide replay. */
  readonly hiddenRevision: string
  readonly chapterId: string
}
export interface ChapterHiddenStatus extends ChapterStatusRequest { readonly contentHash: string; readonly contentLength: number; readonly revision: string; readonly count: number }
export interface ChapterHiddenPageRequest extends ChapterStatusRequest { readonly revision: string; readonly cursor: string | null; readonly pageSize: number }
export interface ChapterHiddenChoice { readonly startOffset: number; readonly title: string; readonly recognized: boolean }
export interface ChapterHiddenPage extends ChapterStatusRequest { readonly revision: string; readonly items: readonly ChapterHiddenChoice[]; readonly nextCursor: string | null }
export interface ChapterRestoreRequest extends ChapterStatusRequest { readonly revision: string; readonly startOffset: number }
export interface ChapterMutation extends ChapterStatusRequest { readonly accepted: true }
export type ChapterHiddenStatusResponse = IpcResult<ChapterHiddenStatus>
export type ChapterHiddenPageResponse = IpcResult<ChapterHiddenPage>
export type ChapterMutationResponse = IpcResult<ChapterMutation>
