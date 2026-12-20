import type { UpdateProgressInput } from '../../../shared/ipc-contract'
import type { EpubLocator, PdfLocator } from '../../../shared/locator'
import type { Book, BookContent, Result } from '../../../shared/models'

export const SAVE_PROGRESS_DELAY_MS = 1_500

export interface ReaderPositionSnapshot {
  readonly txtAnchor: number
  readonly epubLocator: EpubLocator | null
  readonly epubPercentage: number
  readonly pdfLocator: PdfLocator | null
  readonly pdfPercentage: number
  readonly pdfOverride?: PdfLocator
}

export function buildProgressUpdateInput(
  bookId: string,
  content: BookContent | null,
  positions: ReaderPositionSnapshot,
): UpdateProgressInput {
  const epubLocator = content?.epub ? positions.epubLocator : null
  if (epubLocator) {
    return { bookId, anchorOffset: 0, locator: epubLocator, percentage: positions.epubPercentage }
  }
  const pdfLocator = content?.pdf ? (positions.pdfOverride ?? positions.pdfLocator) : null
  if (pdfLocator) {
    return { bookId, anchorOffset: 0, locator: pdfLocator, percentage: positions.pdfPercentage }
  }
  return { bookId, anchorOffset: positions.txtAnchor }
}

export interface ReaderProgressControllerDeps {
  persist(input: UpdateProgressInput): Promise<Result<Book>>
  onSaved(book: Book): void
  onError(message: string): void
  delayMs?: number
}

/**
 * Coordinates three-format reading progress debouncing, immediate lifecycle flushes,
 * stale async response filtering, and encoding-switch suppression.
 */
export class ReaderProgressController {
  private activeBookId: string | null = null
  private loadedBookId: string | null = null
  private sessionRevision = 0
  private saveRevision = 0
  private switchingEncoding = false
  private progressHeld = false
  private saveTimer: ReturnType<typeof setTimeout> | null = null
  private readonly delayMs: number

  constructor(private readonly deps: ReaderProgressControllerDeps) {
    this.delayMs = deps.delayMs ?? SAVE_PROGRESS_DELAY_MS
  }

  setProgressHeld(held: boolean): void {
    this.progressHeld = held
    if (held) this.clearPendingSave()
  }

  isProgressHeld(): boolean {
    return this.progressHeld
  }

  setActiveBook(bookId: string | null): void {
    this.activeBookId = bookId
  }

  getActiveBookId(): string | null {
    return this.activeBookId
  }

  getLoadedBookId(): string | null {
    return this.loadedBookId
  }

  getSessionRevision(): number {
    return this.sessionRevision
  }

  isCurrentSession(bookId: string | null, session: number): boolean {
    return this.activeBookId === bookId && this.sessionRevision === session
  }

  isCurrentBookLoaded(bookId: string | null): boolean {
    return bookId !== null && this.loadedBookId === bookId && this.activeBookId === bookId
  }

  hasPendingTimer(): boolean {
    return this.saveTimer !== null
  }

  beginLoad(): { readonly session: number; readonly isEncodingSwitch: boolean } {
    this.sessionRevision += 1
    this.loadedBookId = null
    this.progressHeld = false
    this.clearPendingSave()
    const isEncodingSwitch = this.switchingEncoding
    this.switchingEncoding = false
    return { session: this.sessionRevision, isEncodingSwitch }
  }

  markLoaded(bookId: string): void {
    this.loadedBookId = bookId
  }

  endLoadEffect(): void {
    this.sessionRevision += 1
    this.loadedBookId = null
  }

  clearPendingSave(): void {
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer)
      this.saveTimer = null
    }
  }

  scheduleSave(onFire: () => Promise<void>): void {
    if (this.progressHeld || this.saveTimer !== null) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      void onFire()
    }, this.delayMs)
  }

  async flush(bookId: string | null, resolveInput: () => UpdateProgressInput): Promise<void> {
    if (this.switchingEncoding || this.progressHeld || !bookId || this.loadedBookId !== bookId || this.activeBookId !== bookId) {
      return
    }
    const session = this.sessionRevision
    const saveRevision = ++this.saveRevision
    this.clearPendingSave()
    const result = await this.deps.persist(resolveInput())
    if (this.activeBookId !== bookId || this.sessionRevision !== session || this.saveRevision !== saveRevision) {
      return
    }
    if (result.ok) this.deps.onSaved(result.value)
    else this.deps.onError(result.error.message)
  }

  async runWithEncodingSwitchGuard<T>(
    bookId: string,
    operation: () => Promise<{ readonly applied: boolean; readonly value: T }>,
  ): Promise<T> {
    this.switchingEncoding = true
    this.saveRevision += 1
    this.clearPendingSave()
    let applied = false
    try {
      const outcome = await operation()
      applied = outcome.applied && this.activeBookId === bookId
      return outcome.value
    } finally {
      if (!applied) this.switchingEncoding = false
    }
  }

  dispose(): void {
    this.clearPendingSave()
  }
}
