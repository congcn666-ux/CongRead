import { createHash } from 'node:crypto'
import { constants, type BigIntStats, type Stats } from 'node:fs'
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { isBookFormat, type BookFormat } from '../../../shared/domain'
import { MAX_BOOK_BYTES, MAX_CANONICAL_TEXT_BYTES } from '../../../shared/models'
import { MAX_IMPORT_HEADER_BYTES, type ImportSource } from '../../formats/contracts'
import { matchesCanonicalPath } from '../../fs/canonical-path'
import { ImportError } from './errors'

export interface ImportSourceOptions {
  readonly allowedRoot?: string
  readonly formats?: readonly BookFormat[]
}

export interface OpenedImportSource extends ImportSource {
  readonly format: BookFormat
  readonly readChunks: (signal: AbortSignal) => AsyncIterable<Uint8Array>
  readonly assertUnchanged: () => Promise<void>
  readonly close: () => Promise<void>
}

const EXTENSIONS: Readonly<Record<string, BookFormat | undefined>> = Object.freeze({
  '.txt': 'txt', '.epub': 'epub', '.pdf': 'pdf',
})
const MAX_PATH_LENGTH = 32767
const MAX_PATH_DEPTH = 128

export function importFormat(filePath: string): BookFormat | undefined {
  return EXTENSIONS[path.extname(filePath).toLowerCase()]
}

export function normalizeImportPath(value: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_PATH_LENGTH ||
    value.includes('\0') || !path.isAbsolute(value)) throw new ImportError('INVALID_REQUEST')
  const resolved = path.resolve(value), root = path.parse(resolved).root
  if (process.platform === 'win32' && (/^\\\\[?.]\\/u.test(value) ||
    path.parse(value).root.length <= 1 || resolved.slice(root.length).includes(':'))) {
    throw new ImportError('PATH_NOT_ALLOWED')
  }
  if (resolved.slice(root.length).split(path.sep).length > MAX_PATH_DEPTH) throw new ImportError('PATH_NOT_ALLOWED')
  return resolved
}

function inside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

function sameIdentity(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size &&
    left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs
}

function fileSize(stats: Stats, maximumBytes: number): void {
  if (!Number.isSafeInteger(stats.size) || stats.size < 0 || stats.size > maximumBytes) {
    throw new ImportError('CONTENT_TOO_LARGE')
  }
  if (stats.size === 0) throw new ImportError('EMPTY_FILE')
}

export function sourceError(error: unknown): ImportError {
  try {
    if (error instanceof ImportError) return error
    const code = error && typeof error === 'object' && 'code' in error ? error.code : null
    if (code === 'ELOOP') return new ImportError('PATH_NOT_ALLOWED')
    if (code === 'ENOENT') return new ImportError('FILE_NOT_FOUND')
  } catch { /* Filesystem failures and foreign error objects never become product text. */ }
  return new ImportError('FILE_NOT_READABLE')
}

export async function inspectImportPath(candidate: string, kind: 'file' | 'directory' | 'either'): Promise<{ stats: Stats; canonical: string }> {
  const root = path.parse(candidate).root
  const parts = candidate.slice(root.length).split(path.sep).filter(Boolean)
  let current = root, stats = await lstat(root)
  if (stats.isSymbolicLink() || !stats.isDirectory()) throw new ImportError('PATH_NOT_ALLOWED')
  for (let index = 0; index < parts.length; index += 1) {
    current = path.join(current, parts[index]!)
    stats = await lstat(current)
    if (stats.isSymbolicLink()) throw new ImportError('PATH_NOT_ALLOWED')
    if (index < parts.length - 1 && !stats.isDirectory()) throw new ImportError('PATH_NOT_ALLOWED')
  }
  const allowed = (kind !== 'directory' && stats.isFile()) || (kind !== 'file' && stats.isDirectory())
  if (!allowed) throw new ImportError('FILE_NOT_READABLE')
  const canonical = await realpath(candidate)
  if (!await matchesCanonicalPath(candidate, canonical)) throw new ImportError('PATH_NOT_ALLOWED')
  return { stats, canonical }
}

/** Acquires one read-only file capability. The caller owns its lifetime through commit/cleanup. */
export async function openImportSource(filePath: string, options: ImportSourceOptions = {}): Promise<OpenedImportSource> {
  return openSource(filePath, options, MAX_BOOK_BYTES)
}

/** Internal stored TXT capability; the ordinary user-selected source limit remains 20 MiB. */
export async function openCanonicalTextSource(filePath: string, allowedRoot: string): Promise<OpenedImportSource> {
  return openSource(filePath, { allowedRoot, formats: ['txt'] }, MAX_CANONICAL_TEXT_BYTES)
}

/** Only the fixed internal copy is a TXT despite its .bin extension. */
export function openStoredTxtSource(directory: string): Promise<OpenedImportSource> {
  return openSource(path.join(directory, 'source.bin'), { allowedRoot: directory }, MAX_BOOK_BYTES, 'txt')
}

async function openSource(filePath: string, options: ImportSourceOptions, maximumBytes: number, storedFormat?: 'txt'): Promise<OpenedImportSource> {
  let handle: FileHandle | undefined
  try {
    const resolved = normalizeImportPath(filePath)
    const formats = options.formats ?? ['txt']
    if (!Array.isArray(formats) || formats.length === 0 || !formats.every(isBookFormat)) throw new ImportError('INVALID_REQUEST')
    const format = storedFormat ?? importFormat(resolved)
    if (!format || !formats.includes(format)) throw new ImportError('UNSUPPORTED_FORMAT')
    const allowedRoot = options.allowedRoot === undefined ? undefined : normalizeImportPath(options.allowedRoot)
    if (allowedRoot !== undefined) {
      if (inside(allowedRoot, resolved)) await inspectImportPath(allowedRoot, 'directory')
      else {
        try {
          const rootCanonical = (await inspectImportPath(allowedRoot, 'directory')).canonical
          const fileCanonical = (await inspectImportPath(resolved, 'file')).canonical
          if (!inside(rootCanonical, fileCanonical)) throw new ImportError('PATH_NOT_ALLOWED')
        } catch (error) {
          if (error instanceof ImportError && error.code === 'PATH_NOT_ALLOWED') throw error
          throw new ImportError('PATH_NOT_ALLOWED')
        }
      }
    }
    const { stats, canonical } = await inspectImportPath(resolved, 'file')
    fileSize(stats, maximumBytes)
    const before = await lstat(canonical, { bigint: true })
    if (storedFormat && before.nlink !== 1n) throw new ImportError('PATH_NOT_ALLOWED')
    const flags = constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK)
    handle = await open(canonical, flags)
    const opened = await handle.stat({ bigint: true }), ownedHandle = handle
    if (!opened.isFile() || !sameIdentity(before, opened)) throw new ImportError('PATH_NOT_ALLOWED')
    if (opened.size > BigInt(maximumBytes)) throw new ImportError('CONTENT_TOO_LARGE')
    if (opened.size === 0n) throw new ImportError('EMPTY_FILE')
    const byteLength = Number(opened.size)
    let closed = false
    const assertIdentity = async (): Promise<void> => {
      if (closed) throw new ImportError('FILE_NOT_READABLE')
      try {
        if (allowedRoot !== undefined) await inspectImportPath(allowedRoot, 'directory')
        await inspectImportPath(resolved, 'file')
        const current = await lstat(resolved, { bigint: true }), actual = await ownedHandle.stat({ bigint: true })
        if (!actual.isFile() || !sameIdentity(opened, current) || !sameIdentity(opened, actual)) {
          throw new ImportError('PATH_NOT_ALLOWED')
        }
      } catch {
        throw new ImportError('PATH_NOT_ALLOWED')
      }
    }
    await assertIdentity()
    const header = Buffer.alloc(Math.min(byteLength, MAX_IMPORT_HEADER_BYTES))
    const digest = async (captureHeader = false): Promise<string> => {
      const hash = createHash('sha256'), buffer = Buffer.alloc(64 * 1024)
      let position = 0
      while (position < byteLength) {
        const { bytesRead } = await ownedHandle.read(buffer, 0, Math.min(buffer.length, byteLength - position), position)
        if (bytesRead === 0) throw new ImportError('PATH_NOT_ALLOWED')
        if (captureHeader && position < header.length) buffer.copy(header, position, 0, Math.min(bytesRead, header.length - position))
        hash.update(buffer.subarray(0, bytesRead)); position += bytesRead
      }
      return hash.digest('hex')
    }
    // Filesystems may report identical timestamps for fast same-length rewrites. Pin bytes as well as identity.
    const openedDigest = await digest(true)
    await assertIdentity()
    const assertUnchanged = async (): Promise<void> => {
      try {
        await assertIdentity()
        const currentDigest = await digest()
        await assertIdentity()
        if (currentDigest !== openedDigest) throw new ImportError('PATH_NOT_ALLOWED')
      } catch (error) { throw sourceError(error) }
    }
    const result: OpenedImportSource = Object.freeze({
      filePath: canonical, fileName: path.basename(canonical), format, byteLength,
      header, assertUnchanged,
      async *readChunks(signal: AbortSignal): AsyncIterable<Uint8Array> {
        let position = 0
        const hash = createHash('sha256')
        try {
          if (signal.aborted) throw new ImportError('CANCELLED')
          await assertIdentity()
          while (true) {
            if (signal.aborted) throw new ImportError('CANCELLED')
            const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, byteLength - position + 1))
            const read = await ownedHandle.read(buffer, 0, buffer.length, position)
            if (signal.aborted) throw new ImportError('CANCELLED')
            if (read.bytesRead === 0) break
            position += read.bytesRead
            if (position > maximumBytes) throw new ImportError('CONTENT_TOO_LARGE')
            if (position > byteLength) throw new ImportError('PATH_NOT_ALLOWED')
            hash.update(buffer.subarray(0, read.bytesRead))
            yield buffer.subarray(0, read.bytesRead)
          }
          if (position !== byteLength || hash.digest('hex') !== openedDigest) throw new ImportError('PATH_NOT_ALLOWED')
          await assertIdentity()
        } catch (error) {
          if (signal.aborted) throw new ImportError('CANCELLED')
          throw sourceError(error)
        }
      },
      async close(): Promise<void> {
        if (closed) return
        closed = true
        await ownedHandle.close()
      },
    })
    return result
  } catch (error) {
    await handle?.close().catch(() => undefined)
    throw sourceError(error)
  }
}
