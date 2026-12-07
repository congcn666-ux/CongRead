import { createHash } from 'node:crypto'
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises'
import path from 'node:path'
import type { Stats } from 'node:fs'
import type { Book, ReaderSettings, ReadingProgress } from '../../shared/models'
import {
  DEFAULT_FONT_SIZE,
  DEFAULT_THEME_MODE,
  LIBRARY_SCHEMA_VERSION,
  MAX_CANONICAL_TEXT_UNITS,
  MAX_FONT_SIZE,
  MIN_FONT_SIZE,
  SETTINGS_SCHEMA_VERSION,
  calculatePercentage,
  parseSettingsData,
} from '../../shared/models'
import { AppError } from '../services/errors'
import { isProbablyReadableText } from '../../shared/text'

export const MAX_LEGACY_LIBRARY_BYTES = 8 * 1024 * 1024
export const MAX_LEGACY_SETTINGS_BYTES = 64 * 1024
export const MAX_LEGACY_BOOK_COUNT = 10_000

export type LegacyDiscoveryErrorReason =
  | 'INVALID_SCHEMA'
  | 'INVALID_LAYOUT'
  | 'UNSAFE_PATH'
  | 'RESOURCE_LIMIT'
  | 'CONTENT_MISMATCH'
  | 'READ_FAILED'

export class LegacyDiscoveryError extends AppError {
  constructor(public readonly reason: LegacyDiscoveryErrorReason) {
    super('STORAGE_FAILED', '旧版书库无法安全读取，迁移尚未执行。')
    this.name = 'LegacyDiscoveryError'
  }
}

export type LegacyBookMetadata = Omit<Readonly<Book>, 'progress'> & {
  readonly progress: Readonly<ReadingProgress>
}

export interface LegacyDiscoveredBook {
  readonly metadata: LegacyBookMetadata
  readonly contentRelativePath: string
  readonly contentByteLength: number
}

export interface LegacyDiscovery {
  readonly schemaVersion: typeof LIBRARY_SCHEMA_VERSION
  readonly books: readonly LegacyDiscoveredBook[]
  readonly settings: Readonly<ReaderSettings>
  readonly libraryFound: boolean
  readonly settingsFound: boolean
  readonly booksDirectoryFound: boolean
}

export interface LegacyDiscoveryHooks {
  readonly afterBoundedRead?: (resolvedPath: string) => void | Promise<void>
}

export interface CapturedLegacyData {
  readonly discovery: Readonly<LegacyDiscovery>
  readonly libraryJson: Buffer | null
  readonly settingsJson: Buffer | null
}

const LIBRARY_KEYS = new Set(['schemaVersion', 'books'])
const BOOK_KEYS = new Set([
  'id', 'title', 'originalFileName', 'originalPath', 'sourceEncoding', 'contentHash', 'contentLength',
  'importedAt', 'lastReadAt', 'progress',
])
const PROGRESS_KEYS = new Set(['anchorOffset', 'percentage', 'updatedAt'])
const SETTINGS_KEYS = new Set(['schemaVersion', 'reader'])
const READER_KEYS = new Set(['fontSize', 'themeMode'])
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SHA_256 = /^[0-9a-f]{64}$/

function fail(reason: LegacyDiscoveryErrorReason): never {
  throw new LegacyDiscoveryError(reason)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hasExactKeys(record: Record<string, unknown>, expected: ReadonlySet<string>): boolean {
  const keys = Object.keys(record)
  return keys.length === expected.size && keys.every((key) => expected.has(key))
}

function isIsoTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const date = new Date(value)
  return Number.isFinite(date.valueOf()) && date.toISOString() === value
}

function samePath(left: string, right: string): boolean {
  const normalize = (value: string) => path.normalize(value).replace(/[\\/]$/, '')
  const normalizedLeft = normalize(left)
  const normalizedRight = normalize(right)
  return process.platform === 'win32'
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
}

function sameIdentity(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size &&
    left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs
}

async function statPath(candidate: string, optional: boolean): Promise<Stats | null> {
  try {
    return await lstat(candidate)
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === 'ENOENT') return null
    return fail('READ_FAILED')
  }
}

async function establishRoot(userDataPath: string): Promise<string> {
  const resolved = path.resolve(userDataPath)
  const stats = await statPath(resolved, false)
  if (!stats?.isDirectory()) return fail('INVALID_LAYOUT')
  if (stats.isSymbolicLink()) return fail('UNSAFE_PATH')
  let canonical: string
  try {
    canonical = await realpath(resolved)
  } catch {
    return fail('READ_FAILED')
  }
  if (!samePath(resolved, canonical)) return fail('UNSAFE_PATH')
  return canonical
}

async function secureDirectory(root: string, candidate: string, optional: boolean): Promise<string | null> {
  const resolved = path.resolve(candidate)
  if (!isInside(root, resolved)) return fail('UNSAFE_PATH')
  const stats = await statPath(resolved, optional)
  if (stats === null) return null
  if (stats.isSymbolicLink()) return fail('UNSAFE_PATH')
  if (!stats.isDirectory()) return fail('INVALID_LAYOUT')
  let canonical: string
  try {
    canonical = await realpath(resolved)
  } catch {
    return fail('READ_FAILED')
  }
  if (!samePath(resolved, canonical) || !isInside(root, canonical)) return fail('UNSAFE_PATH')
  return canonical
}

export async function readFileHandleBounded(handle: FileHandle, maxBytes: number): Promise<Buffer> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) return fail('RESOURCE_LIMIT')
  const chunks: Buffer[] = []
  let total = 0
  let position = 0
  while (true) {
    const capacity = Math.min(64 * 1024, maxBytes - total + 1)
    const chunk = Buffer.allocUnsafe(capacity)
    const { bytesRead } = await handle.read(chunk, 0, capacity, position)
    if (bytesRead === 0) break
    total += bytesRead
    if (total > maxBytes) return fail('RESOURCE_LIMIT')
    chunks.push(chunk.subarray(0, bytesRead))
    position += bytesRead
  }
  return Buffer.concat(chunks, total)
}

async function secureReadFile(
  root: string,
  candidate: string,
  maxBytes: number,
  optional: boolean,
  hooks: LegacyDiscoveryHooks,
): Promise<Buffer | null> {
  const resolved = path.resolve(candidate)
  if (!isInside(root, resolved)) return fail('UNSAFE_PATH')
  const before = await statPath(resolved, optional)
  if (before === null) return null
  if (before.isSymbolicLink()) return fail('UNSAFE_PATH')
  if (!before.isFile()) return fail('INVALID_LAYOUT')
  if (!Number.isSafeInteger(before.size) || before.size > maxBytes) return fail('RESOURCE_LIMIT')

  let canonicalBefore: string
  try {
    canonicalBefore = await realpath(resolved)
  } catch {
    return fail('READ_FAILED')
  }
  if (!samePath(resolved, canonicalBefore) || !isInside(root, canonicalBefore)) return fail('UNSAFE_PATH')

  let handle
  try {
    handle = await open(canonicalBefore, 'r')
    const opened = await handle.stat()
    const canonicalAfter = await realpath(resolved)
    const after = await lstat(resolved)
    if (
      !opened.isFile() || after.isSymbolicLink() || !after.isFile() ||
      !samePath(canonicalBefore, canonicalAfter) || !sameIdentity(before, opened) ||
      !sameIdentity(opened, after) || opened.size > maxBytes
    ) return fail('UNSAFE_PATH')
    const bytes = await readFileHandleBounded(handle, maxBytes)
    await hooks.afterBoundedRead?.(resolved)

    // Re-resolve the caller-visible path after the bounded read. Checking only the
    // open handle would miss a path swapped to another inode (or a link) while the
    // original handle still points at safe bytes.
    const finalOpened = await handle.stat()
    let finalPathStats: Stats
    let canonicalFinal: string
    try {
      finalPathStats = await lstat(resolved)
      canonicalFinal = await realpath(resolved)
    } catch {
      return fail('UNSAFE_PATH')
    }
    if (
      !finalOpened.isFile() || finalPathStats.isSymbolicLink() || !finalPathStats.isFile() ||
      !samePath(canonicalBefore, canonicalFinal) || !isInside(root, canonicalFinal) ||
      !sameIdentity(opened, finalOpened) || !sameIdentity(finalOpened, finalPathStats) ||
      bytes.byteLength !== finalOpened.size
    ) return fail('UNSAFE_PATH')
    return bytes
  } catch (error) {
    if (error instanceof LegacyDiscoveryError) throw error
    return fail('READ_FAILED')
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

function decodeUtf8(bytes: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return fail('INVALID_SCHEMA')
  }
}

function parseJson(bytes: Buffer): unknown {
  try {
    return JSON.parse(decodeUtf8(bytes)) as unknown
  } catch (error) {
    if (error instanceof LegacyDiscoveryError) throw error
    return fail('INVALID_SCHEMA')
  }
}

function parseProgress(value: unknown, contentLength: number): Readonly<ReadingProgress> {
  if (!isRecord(value) || !hasExactKeys(value, PROGRESS_KEYS)) return fail('INVALID_SCHEMA')
  if (
    typeof value.anchorOffset !== 'number' || !Number.isSafeInteger(value.anchorOffset) ||
    value.anchorOffset < 0 || value.anchorOffset > contentLength ||
    typeof value.percentage !== 'number' || !Number.isFinite(value.percentage) ||
    value.percentage !== calculatePercentage(value.anchorOffset, contentLength) ||
    !(value.updatedAt === null || isIsoTimestamp(value.updatedAt))
  ) return fail('INVALID_SCHEMA')
  return Object.freeze({
    anchorOffset: value.anchorOffset,
    percentage: value.percentage,
    updatedAt: value.updatedAt,
  })
}

function parseBook(value: unknown): LegacyBookMetadata {
  if (!isRecord(value) || !hasExactKeys(value, BOOK_KEYS)) return fail('INVALID_SCHEMA')
  if (
    typeof value.id !== 'string' || !UUID_V4.test(value.id) ||
    typeof value.title !== 'string' || value.title.trim().length === 0 || value.title.length > 1000 ||
    typeof value.originalFileName !== 'string' || value.originalFileName.length === 0 ||
    value.originalFileName.length > 1000 || path.basename(value.originalFileName) !== value.originalFileName ||
    value.originalFileName.includes('/') || value.originalFileName.includes('\\') || value.originalFileName.includes('\0') ||
    path.extname(value.originalFileName).toLowerCase() !== '.txt' ||
    typeof value.originalPath !== 'string' || value.originalPath.length === 0 || value.originalPath.length > 32767 ||
    (value.sourceEncoding !== 'utf-8' && value.sourceEncoding !== 'gb18030') ||
    typeof value.contentHash !== 'string' || !SHA_256.test(value.contentHash) ||
    typeof value.contentLength !== 'number' || !Number.isSafeInteger(value.contentLength) ||
    value.contentLength <= 0 || value.contentLength > MAX_CANONICAL_TEXT_UNITS ||
    !isIsoTimestamp(value.importedAt) || !(value.lastReadAt === null || isIsoTimestamp(value.lastReadAt))
  ) return fail('INVALID_SCHEMA')
  const progress = parseProgress(value.progress, value.contentLength)
  return Object.freeze({
    id: value.id,
    title: value.title,
    originalFileName: value.originalFileName,
    originalPath: value.originalPath,
    sourceEncoding: value.sourceEncoding,
    contentHash: value.contentHash,
    contentLength: value.contentLength,
    importedAt: value.importedAt,
    lastReadAt: value.lastReadAt,
    progress,
  })
}

function parseLibrary(value: unknown): readonly LegacyBookMetadata[] {
  if (!isRecord(value) || !hasExactKeys(value, LIBRARY_KEYS) || value.schemaVersion !== LIBRARY_SCHEMA_VERSION || !Array.isArray(value.books)) {
    return fail('INVALID_SCHEMA')
  }
  if (value.books.length > MAX_LEGACY_BOOK_COUNT) return fail('RESOURCE_LIMIT')
  const books = value.books.map(parseBook)
  const ids = new Set(books.map(({ id }) => id))
  const hashes = new Set(books.map(({ contentHash }) => contentHash))
  if (ids.size !== books.length || hashes.size !== books.length) return fail('INVALID_SCHEMA')
  return Object.freeze(books)
}

function parseSettings(value: unknown): Readonly<ReaderSettings> {
  if (
    !isRecord(value) || !hasExactKeys(value, SETTINGS_KEYS) || value.schemaVersion !== SETTINGS_SCHEMA_VERSION ||
    !isRecord(value.reader) || Object.keys(value.reader).some((key) => !READER_KEYS.has(key)) ||
    typeof value.reader.fontSize !== 'number' || !Number.isSafeInteger(value.reader.fontSize) ||
    value.reader.fontSize < MIN_FONT_SIZE || value.reader.fontSize > MAX_FONT_SIZE
  ) return fail('INVALID_SCHEMA')
  const settings = parseSettingsData(value)
  if (!settings) return fail('INVALID_SCHEMA')
  return Object.freeze(settings.reader)
}

async function verifyBookContent(
  root: string,
  booksRoot: string,
  metadata: LegacyBookMetadata,
  hooks: LegacyDiscoveryHooks,
): Promise<Readonly<LegacyDiscoveredBook>> {
  const bookRoot = await secureDirectory(root, path.join(booksRoot, metadata.id), false)
  if (bookRoot === null) return fail('INVALID_LAYOUT')
  // A 0.1 source was capped at 20 MiB. UTF-8 needs at most three bytes per UTF-16 code unit,
  // so derive the read limit from the already validated legacy contentLength instead of reusing the source-byte cap.
  const maximumContentBytes = metadata.contentLength * 3
  const contentPath = path.join(bookRoot, 'content.txt')
  const bytes = await secureReadFile(root, contentPath, maximumContentBytes, false, hooks)
  if (bytes === null) return fail('INVALID_LAYOUT')
  const content = decodeUtf8(bytes)
  if (
    content.length !== metadata.contentLength || !content.trim() || content.includes('\r') ||
    !isProbablyReadableText(content)
  ) return fail('CONTENT_MISMATCH')
  const contentHash = createHash('sha256').update(content, 'utf8').digest('hex')
  if (contentHash !== metadata.contentHash) return fail('CONTENT_MISMATCH')
  return Object.freeze({
    metadata,
    contentRelativePath: path.join('books', metadata.id, 'content.txt'),
    contentByteLength: bytes.byteLength,
  })
}

export async function captureLegacyData(
  userDataPath: string,
  hooks: LegacyDiscoveryHooks = {},
): Promise<Readonly<CapturedLegacyData>> {
  try {
    const root = await establishRoot(userDataPath)
    const libraryBytes = await secureReadFile(root, path.join(root, 'library.json'), MAX_LEGACY_LIBRARY_BYTES, true, hooks)
    const settingsBytes = await secureReadFile(root, path.join(root, 'settings.json'), MAX_LEGACY_SETTINGS_BYTES, true, hooks)
    const books = libraryBytes === null ? Object.freeze([] as LegacyBookMetadata[]) : parseLibrary(parseJson(libraryBytes))
    const settings = settingsBytes === null
      ? Object.freeze({ fontSize: DEFAULT_FONT_SIZE, themeMode: DEFAULT_THEME_MODE })
      : parseSettings(parseJson(settingsBytes))
    const booksRoot = await secureDirectory(root, path.join(root, 'books'), true)
    if (books.length > 0 && booksRoot === null) return fail('INVALID_LAYOUT')
    const discovered: Readonly<LegacyDiscoveredBook>[] = []
    if (booksRoot !== null) {
      for (const metadata of books) discovered.push(await verifyBookContent(root, booksRoot, metadata, hooks))
    }
    const discovery = Object.freeze({
      schemaVersion: LIBRARY_SCHEMA_VERSION,
      books: Object.freeze(discovered),
      settings,
      libraryFound: libraryBytes !== null,
      settingsFound: settingsBytes !== null,
      booksDirectoryFound: booksRoot !== null,
    })
    return Object.freeze({
      discovery,
      libraryJson: libraryBytes === null ? null : Buffer.from(libraryBytes),
      settingsJson: settingsBytes === null ? null : Buffer.from(settingsBytes),
    })
  } catch (error) {
    if (error instanceof LegacyDiscoveryError) throw error
    return fail('READ_FAILED')
  }
}

export async function discoverLegacyData(
  userDataPath: string,
  hooks: LegacyDiscoveryHooks = {},
): Promise<Readonly<LegacyDiscovery>> {
  return (await captureLegacyData(userDataPath, hooks)).discovery
}
