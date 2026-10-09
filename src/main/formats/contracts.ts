import type { BookFormat } from '../../shared/domain'
import type { Locator } from '../../shared/locator'

export const MAX_IMPORT_HEADER_BYTES = 4 * 1024

type LocatorByFormat = { [L in Locator as L['format']]: L }
type FormatLocator<F extends BookFormat> = LocatorByFormat[F]

/** Main-only input. The import service must validate the path, size and bounded header first. */
export interface ImportSource {
  readonly filePath: string
  readonly fileName: string
  readonly byteLength: number
  readonly header: Uint8Array
  /** Provided by the Main source service to avoid reopening a verified path. */
  readonly readChunks?: (signal: AbortSignal) => AsyncIterable<Uint8Array>
}

export type ProbeResult<F extends BookFormat = BookFormat> =
  | { readonly matched: false }
  | { readonly matched: true; readonly format: F }

/** Adapters may write internal copies here, but never persist records or change the source. */
export interface ImportContext {
  readonly temporaryDirectory: string
  readonly signal: AbortSignal
  readonly reportProgress: (completedUnits: number, totalUnits: number | null) => void
}

export interface ImportedAsset {
  readonly role: 'source' | 'content' | 'cover' | 'resource'
  /** Relative to temporaryDirectory; the service must validate it before committing. */
  readonly relativePath: string
  readonly mimeType: string
}

export interface ImportedBook<F extends BookFormat = BookFormat> {
  readonly format: F
  readonly title: string
  readonly author: string | null
  readonly description: string | null
  readonly sourceEncoding: string | null
  readonly contentLength: number
  readonly initialLocator: FormatLocator<F>
  readonly assets: readonly ImportedAsset[]
}

export interface Chapter<F extends BookFormat = BookFormat> {
  readonly id: string
  readonly title: string
  readonly level: number
  readonly order: number
  readonly locator: FormatLocator<F>
}

export interface SearchDocument<F extends BookFormat = BookFormat> {
  readonly id: string
  readonly bookId: string
  readonly text: string
  readonly locator: FormatLocator<F>
}

/** A resolved position remains a domain Locator, never a scroll pixel or unstable page. */
export type ResolvedPosition<F extends BookFormat = BookFormat> = FormatLocator<F>

export interface BookFormatAdapter<F extends BookFormat = BookFormat> {
  readonly format: F
  probe(input: ImportSource): Promise<ProbeResult<F>>
  import(input: ImportSource, context: ImportContext): Promise<ImportedBook<F>>
  getNavigation(bookId: string): Promise<readonly Chapter<F>[]>
  getSearchDocuments(bookId: string): AsyncIterable<SearchDocument<F>>
  resolveLocator(bookId: string, locator: FormatLocator<F>): Promise<ResolvedPosition<F>>
}
