import type { Locator } from '../../../shared/locator'

/** Visual vertical box in content coordinates (relative to scrollTop = 0). */
export interface VerticalBox {
  readonly top: number
  readonly bottom: number
  readonly unbreakable?: boolean
}

/** Transient in-memory page slice; never persisted to SQLite or domain models. */
export interface PageSlice {
  readonly index: number
  readonly startTop: number
  readonly endTop: number
  readonly clipHeight: number
}

/** Transient view-level pagination state; page numbers are derived from container & typography. */
export interface PaginationSnapshot {
  readonly currentPage: number
  readonly totalPages: number
  readonly atStart: boolean
  readonly atEnd: boolean
  readonly startTop: number
  readonly clipHeight: number
  readonly calculating: boolean
  readonly generation: number
}

export interface ReaderViewHandle {
  goTo(locator: Locator): Promise<void>
  getCurrentLocator(): Locator
  next(): boolean
  previous(): boolean
  getSelection(): Selection | null
  getPaginationState(): PaginationSnapshot | null
}
