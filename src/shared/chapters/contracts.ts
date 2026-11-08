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
