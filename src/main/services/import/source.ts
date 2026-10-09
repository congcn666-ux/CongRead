import { constants, type Stats } from 'node:fs'
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { isBookFormat, type BookFormat } from '../../../shared/domain'
import { MAX_BOOK_BYTES } from '../../../shared/models'
import { MAX_IMPORT_HEADER_BYTES, type ImportSource } from '../../formats/contracts'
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

function samePath(left: string, right: string): boolean {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

function inside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

function sameIdentity(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size &&
    left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs
}

function fileSize(stats: Stats): void {
  if (!Number.isSafeInteger(stats.size) || stats.size < 0 || stats.size > MAX_BOOK_BYTES) {
    throw new ImportError('CONTENT_TOO_LARGE')
  }
  if (stats.size === 0) throw new ImportError('EMPTY_FILE')
}

function sourceError(error: unknown): ImportError {
  try {
    if (error instanceof ImportError) return error
    const code = error && typeof error === 'object' && 'code' in error ? error.code : null
    if (code === 'ELOOP') return new ImportError('PATH_NOT_ALLOWED')
    if (code === 'ENOENT') return new ImportError('FILE_NOT_FOUND')
  } catch { /* Filesystem failures and foreign error objects never become product text. */ }
  return new ImportError('FILE_NOT_READABLE')
}

export async function inspectImportPath(candidate: string, kind: 'file' | 'directory'): Promise<{ stats: Stats; canonical: string }> {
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
  if (kind === 'file' ? !stats.isFile() : !stats.isDirectory()) throw new ImportError('FILE_NOT_READABLE')
  const canonical = await realpath(candidate)
  if (!samePath(candidate, canonical)) throw new ImportError('PATH_NOT_ALLOWED')
  return { stats, canonical }
}

/** Acquires one read-only file capability. The caller owns its lifetime through commit/cleanup. */
export async function openImportSource(filePath: string, options: ImportSourceOptions = {}): Promise<OpenedImportSource> {
  let handle: FileHandle | undefined
  try {
    const resolved = normalizeImportPath(filePath)
    const formats = options.formats ?? ['txt']
    if (!Array.isArray(formats) || formats.length === 0 || !formats.every(isBookFormat)) throw new ImportError('INVALID_REQUEST')
    const format = EXTENSIONS[path.extname(resolved).toLowerCase()]
    if (!format || !formats.includes(format)) throw new ImportError('UNSUPPORTED_FORMAT')
    const allowedRoot = options.allowedRoot === undefined ? undefined : normalizeImportPath(options.allowedRoot)
    if (allowedRoot !== undefined) {
      if (!inside(allowedRoot, resolved)) throw new ImportError('PATH_NOT_ALLOWED')
      await inspectImportPath(allowedRoot, 'directory')
    }
    const { stats: before, canonical } = await inspectImportPath(resolved, 'file')
    fileSize(before)
    const flags = constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK)
    handle = await open(canonical, flags)
    const opened = await handle.stat(), ownedHandle = handle
    if (!opened.isFile() || !sameIdentity(before, opened)) throw new ImportError('PATH_NOT_ALLOWED')
    let closed = false
    const assertUnchanged = async (): Promise<void> => {
      if (closed) throw new ImportError('FILE_NOT_READABLE')
      try {
        if (allowedRoot !== undefined) await inspectImportPath(allowedRoot, 'directory')
        const { stats: current } = await inspectImportPath(resolved, 'file'), actual = await ownedHandle.stat()
        if (!actual.isFile() || !sameIdentity(opened, current) || !sameIdentity(opened, actual)) {
          throw new ImportError('PATH_NOT_ALLOWED')
        }
      } catch {
        throw new ImportError('PATH_NOT_ALLOWED')
      }
    }
    await assertUnchanged()
    const header = Buffer.alloc(Math.min(opened.size, MAX_IMPORT_HEADER_BYTES))
    let headerLength = 0
    while (headerLength < header.length) {
      const { bytesRead } = await ownedHandle.read(header, headerLength, header.length - headerLength, headerLength)
      if (bytesRead === 0) throw new ImportError('FILE_NOT_READABLE')
      headerLength += bytesRead
    }
    await assertUnchanged()
    const result: OpenedImportSource = Object.freeze({
      filePath: canonical, fileName: path.basename(canonical), format, byteLength: opened.size,
      header: header.subarray(0, headerLength), assertUnchanged,
      async *readChunks(signal: AbortSignal): AsyncIterable<Uint8Array> {
        let position = 0
        try {
          if (signal.aborted) throw new ImportError('CANCELLED')
          await assertUnchanged()
          while (true) {
            if (signal.aborted) throw new ImportError('CANCELLED')
            const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, opened.size - position + 1))
            const read = await ownedHandle.read(buffer, 0, buffer.length, position)
            if (signal.aborted) throw new ImportError('CANCELLED')
            if (read.bytesRead === 0) break
            position += read.bytesRead
            if (position > MAX_BOOK_BYTES) throw new ImportError('CONTENT_TOO_LARGE')
            if (position > opened.size) throw new ImportError('PATH_NOT_ALLOWED')
            yield buffer.subarray(0, read.bytesRead)
          }
          if (position !== opened.size) throw new ImportError('PATH_NOT_ALLOWED')
          await assertUnchanged()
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
