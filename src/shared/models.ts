import type { BookFormat } from './domain'
import type { EpubRenderPayload } from './epub'
import type { Locator } from './locator'
import {
  DEFAULT_READER_TYPOGRAPHY,
  READER_TYPOGRAPHY_LIMITS,
  normalizeReaderTypography,
  type ReaderTypography,
} from './reader-typography'

export const LIBRARY_SCHEMA_VERSION = 1 as const
export const SETTINGS_SCHEMA_VERSION = 1 as const
export const DEFAULT_FONT_SIZE = DEFAULT_READER_TYPOGRAPHY.fontSize
export const MIN_FONT_SIZE = READER_TYPOGRAPHY_LIMITS.fontSize.min
export const MAX_FONT_SIZE = READER_TYPOGRAPHY_LIMITS.fontSize.max
export const MAX_BOOK_BYTES = 20 * 1024 * 1024
/** A bounded UTF-8 copy may expand after decoding a valid 20 MiB source. */
export const MAX_CANONICAL_TEXT_BYTES = 4 * MAX_BOOK_BYTES
export const MAX_CANONICAL_TEXT_UNITS = 2 * MAX_BOOK_BYTES

export const TXT_ENCODINGS = ['utf-8', 'gb18030', 'big5'] as const
export type SourceEncoding = typeof TXT_ENCODINGS[number]
export function isSourceEncoding(value: unknown): value is SourceEncoding {
  return TXT_ENCODINGS.some(encoding => encoding === value)
}

const THEME_MODES = ['light', 'sepia', 'dark', 'system'] as const
export type ThemeMode = (typeof THEME_MODES)[number]
export const DEFAULT_THEME_MODE = 'system'
export const THEME_ARGUMENT = '--congread-theme='

export const LANGUAGE_MODES = ['system', 'zh-CN', 'en'] as const
export type LanguageMode = (typeof LANGUAGE_MODES)[number]
export type ResolvedLocale = 'zh-CN' | 'en'
export const DEFAULT_LANGUAGE_MODE: LanguageMode = 'system'
export const LOCALE_ARGUMENT = '--congread-locale='
export const SYSTEM_LOCALE_ARGUMENT = '--congread-system-locale='

export function isLanguageMode(value: unknown): value is LanguageMode {
  return LANGUAGE_MODES.some((mode) => mode === value)
}

export function resolveLocale(language: LanguageMode, systemLocale?: string | null): ResolvedLocale {
  if (language === 'zh-CN' || language === 'en') return language
  const candidate = (systemLocale ?? '').trim().toLowerCase()
  if (candidate === 'zh' || candidate.startsWith('zh-') || candidate.startsWith('zh_')) return 'zh-CN'
  return 'en'
}

export const READING_MODES = ['scroll', 'paged'] as const
export type ReadingMode = (typeof READING_MODES)[number]
export const DEFAULT_READING_MODE: ReadingMode = 'scroll'

export function isReadingMode(value: unknown): value is ReadingMode {
  return READING_MODES.some((mode) => mode === value)
}

export function supportsReflowReadingMode(format: BookFormat | undefined): boolean {
  return format !== 'pdf'
}

export function resolveEffectiveReadingMode(
  format: BookFormat | undefined,
  preferredMode: ReadingMode,
): ReadingMode | 'fixed' {
  return supportsReflowReadingMode(format) ? preferredMode : 'fixed'
}

export interface ReadingProgress {
  anchorOffset: number
  percentage: number
  updatedAt: string | null
  locator?: Locator
}

export interface Book {
  id: string
  format?: BookFormat
  title: string
  author?: string | null
  description?: string | null
  originalFileName: string
  originalPath: string
  sourceEncoding: SourceEncoding
  contentHash: string
  contentLength: number
  importedAt: string
  lastReadAt: string | null
  progress: ReadingProgress
}

export interface LibraryData {
  schemaVersion: typeof LIBRARY_SCHEMA_VERSION
  books: Book[]
}

export interface ReaderSettings extends ReaderTypography {
  themeMode: ThemeMode
  readingMode: ReadingMode
  language: LanguageMode
}

export type ReaderSettingsUpdate = Partial<ReaderSettings>

export const DEFAULT_READER_SETTINGS = Object.freeze({
  ...DEFAULT_READER_TYPOGRAPHY,
  themeMode: DEFAULT_THEME_MODE,
  readingMode: DEFAULT_READING_MODE,
  language: DEFAULT_LANGUAGE_MODE,
} as const satisfies ReaderSettings)

export interface SettingsData {
  schemaVersion: typeof SETTINGS_SCHEMA_VERSION
  reader: ReaderSettings
}

export interface PdfRenderPayload {
  readonly bytes: Uint8Array
}

export interface BookContent {
  book: Book
  text: string
  epub?: EpubRenderPayload
  pdf?: PdfRenderPayload
}

export interface TextBlock {
  id: string
  text: string
  startOffset: number
  endOffset: number
}

export type ProductErrorCode =
  | 'CANCELLED'
  | 'UNSUPPORTED_FILE'
  | 'DRM_NOT_SUPPORTED'
  | 'FILE_NOT_FOUND'
  | 'FILE_NOT_READABLE'
  | 'EMPTY_FILE'
  | 'FILE_TOO_LARGE'
  | 'DECODE_FAILED'
  | 'DUPLICATE_BOOK'
  | 'BOOK_NOT_FOUND'
  | 'STORAGE_FAILED'
  | 'INVALID_REQUEST'

export interface ProductError {
  code: ProductErrorCode
  message: string
}

export type Result<T> =
  | { ok: true; value: T }
  | { ok: false; error: ProductError }

export function clampFontSize(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_FONT_SIZE
  return Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, Math.round(value)))
}

export function applyReaderSettingsUpdate(current: ReaderSettings, {
  fontFamily = current.fontFamily,
  fontSize = current.fontSize,
  lineHeight = current.lineHeight,
  paragraphSpacing = current.paragraphSpacing,
  contentWidth = current.contentWidth,
  textAlign = current.textAlign,
  themeMode = current.themeMode,
  readingMode = current.readingMode,
  language = current.language,
}: ReaderSettingsUpdate): ReaderSettings {
  return {
    fontFamily,
    fontSize: clampFontSize(fontSize),
    lineHeight,
    paragraphSpacing,
    contentWidth,
    textAlign,
    themeMode,
    readingMode: isReadingMode(readingMode) ? readingMode : current.readingMode,
    language: isLanguageMode(language) ? language : current.language,
  }
}

export function isThemeMode(value: unknown): value is ThemeMode {
  return THEME_MODES.some((mode) => mode === value)
}

export function calculatePercentage(anchorOffset: number, contentLength: number): number {
  if (!Number.isFinite(contentLength) || contentLength <= 0) return 0
  const safeOffset = Math.min(contentLength, Math.max(0, anchorOffset))
  return Math.round((safeOffset / contentLength) * 10_000) / 100
}

export function normalizeProgress(progress: ReadingProgress, contentLength: number): ReadingProgress {
  const anchorOffset = Math.min(
    Math.max(0, contentLength),
    Math.max(0, Number.isFinite(progress.anchorOffset) ? Math.round(progress.anchorOffset) : 0),
  )
  return {
    anchorOffset,
    percentage: calculatePercentage(anchorOffset, contentLength),
    updatedAt: progress.updatedAt,
  }
}

export function sortBooksByRecent(books: Book[]): Book[] {
  return [...books].sort((left, right) => {
    const leftDate = left.lastReadAt ?? left.importedAt
    const rightDate = right.lastReadAt ?? right.importedAt
    return rightDate.localeCompare(leftDate)
  })
}

function isString(value: unknown): value is string {
  return typeof value === 'string'
}

function isNullableString(value: unknown): value is string | null {
  return value === null || isString(value)
}

function isProgress(value: unknown): value is ReadingProgress {
  if (!value || typeof value !== 'object') return false
  const progress = value as Record<string, unknown>
  return (
    typeof progress.anchorOffset === 'number' &&
    typeof progress.percentage === 'number' &&
    isNullableString(progress.updatedAt)
  )
}

export function isBook(value: unknown): value is Book {
  if (!value || typeof value !== 'object') return false
  const book = value as Record<string, unknown>
  return (
    isString(book.id) &&
    isString(book.title) &&
    isString(book.originalFileName) &&
    isString(book.originalPath) &&
    isSourceEncoding(book.sourceEncoding) &&
    isString(book.contentHash) &&
    typeof book.contentLength === 'number' &&
    isString(book.importedAt) &&
    isNullableString(book.lastReadAt) &&
    isProgress(book.progress)
  )
}

export function parseLibraryData(value: unknown): LibraryData | null {
  if (!value || typeof value !== 'object') return null
  const data = value as Record<string, unknown>
  if (data.schemaVersion !== LIBRARY_SCHEMA_VERSION || !Array.isArray(data.books)) return null
  if (!data.books.every(isBook)) return null
  return { schemaVersion: LIBRARY_SCHEMA_VERSION, books: data.books }
}

export function parseSettingsData(value: unknown): SettingsData | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const data = value as Record<string, unknown>
  if (
    Object.keys(data).length !== 2 || data.schemaVersion !== SETTINGS_SCHEMA_VERSION ||
    !data.reader || typeof data.reader !== 'object' || Array.isArray(data.reader)
  ) {
    return null
  }
  const reader = data.reader as Record<string, unknown>
  const themeMode = reader.themeMode === undefined ? DEFAULT_THEME_MODE : reader.themeMode
  const readingMode = reader.readingMode === undefined ? DEFAULT_READING_MODE : reader.readingMode
  const language = reader.language === undefined ? DEFAULT_LANGUAGE_MODE : reader.language
  if (
    Object.keys(reader).some((key) => !Object.hasOwn(DEFAULT_READER_SETTINGS, key)) ||
    !isThemeMode(themeMode) ||
    !isReadingMode(readingMode) ||
    !isLanguageMode(language)
  ) return null
  return {
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    reader: { ...normalizeReaderTypography(reader), themeMode, readingMode, language },
  }
}

