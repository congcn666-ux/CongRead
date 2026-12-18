import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readFile, rm, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PassThrough, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { crc32, createInflateRaw } from 'node:zlib'
import {
  BACKUP_CHECKSUMS_PATH, BACKUP_DATABASE_PATH, BACKUP_FILE_EXTENSION, BACKUP_MANIFEST_PATH,
  BACKUP_MAX_ARCHIVE_BYTES, BACKUP_MAX_COMPRESSION_RATIO, BACKUP_MAX_ENTRY_BYTES,
  BACKUP_MAX_ENTRY_COUNT, BACKUP_MAX_METADATA_BYTES, BACKUP_MAX_PATH_LENGTH,
  BACKUP_MAX_UNCOMPRESSED_BYTES, isSafeBackupEntryPath, parseBackupChecksums,
  parseBackupManifest, validateBackupManifestChecksums,
} from '../../../shared/backup'

function requireValid(condition: unknown): asserts condition {
  if (!condition) throw new Error('备份格式、大小或校验信息无效。')
}

async function read(file: FileHandle, position: number, size: number) {
  const bytes = Buffer.allocUnsafe(size)
  for (let offset = 0; offset < size;) {
    const { bytesRead } = await file.read(bytes, offset, size - offset, position + offset)
    requireValid(bytesRead > 0)
    offset += bytesRead
  }
  return bytes
}

interface Entry {
  name: string
  start: number
  packed: number
  size: number
  crc: number
  deflated: boolean
}

// V1 emits contiguous ZIP32 records with UTF-8 names, no extras, descriptors or comments.
async function directory(file: FileHandle, signal?: AbortSignal) {
  const stat = await file.stat()
  requireValid(stat.isFile() && stat.size >= 22 && stat.size <= BACKUP_MAX_ARCHIVE_BYTES)
  const end = stat.size - 22
  const footer = await read(file, end, 22)
  const count = footer.readUInt16LE(10)
  const central = footer.readUInt32LE(16)
  requireValid(footer.readUInt32LE() === 0x06054b50 && footer.readUInt32LE(4) === 0 &&
    footer.readUInt16LE(8) === count && count >= 3 && count <= BACKUP_MAX_ENTRY_COUNT + 2 &&
    central + footer.readUInt32LE(12) === end && footer.readUInt16LE(20) === 0)

  const entries = new Map<string, Entry>()
  const names = new Set<string>()
  let cursor = central
  let local = 0
  let total = 0
  for (let i = 0; i < count; i++) {
    signal?.throwIfAborted()
    const header = await read(file, cursor, 46)
    const length = header.readUInt16LE(28)
    const method = header.readUInt16LE(10)
    requireValid(header.readUInt32LE() === 0x02014b50 && header.readUInt16LE(6) === 20 &&
      header.readUInt16LE(8) === 0x800 && (method === 0 || method === 8) &&
      length > 0 && length <= BACKUP_MAX_PATH_LENGTH && header.readUInt32LE(30) === 0 &&
      header.readUInt16LE(34) === 0 && header.readUInt32LE(38) >>> 28 === 8 &&
      header.readUInt32LE(42) === local && cursor + 46 + length <= end)
    const raw = await read(file, cursor + 46, length)
    const name = raw.toString('utf8')
    requireValid(isSafeBackupEntryPath(name) && !names.has(name.toLowerCase()))
    names.add(name.toLowerCase())
    const packed = header.readUInt32LE(20)
    const size = header.readUInt32LE(24)
    const start = local + 30 + length
    const metadata = name === BACKUP_MANIFEST_PATH || name === BACKUP_CHECKSUMS_PATH
    total += size
    requireValid(start + packed <= central && total <= BACKUP_MAX_UNCOMPRESSED_BYTES &&
      size <= (metadata ? BACKUP_MAX_METADATA_BYTES : BACKUP_MAX_ENTRY_BYTES) &&
      (method === 0 ? size === packed : packed > 0 && size <= packed * BACKUP_MAX_COMPRESSION_RATIO))
    const prefix = await read(file, local, 30 + length)
    requireValid(prefix.readUInt32LE() === 0x04034b50 && prefix.subarray(4, 30).equals(header.subarray(6, 32)) &&
      prefix.subarray(30).equals(raw))
    entries.set(name, { name, start, packed, size, crc: header.readUInt32LE(16), deflated: method === 8 })
    local = start + packed
    cursor += 46 + length
  }
  requireValid(local === central && cursor === end)
  return entries
}

async function extract(file: FileHandle, entry: Entry, root: string, signal?: AbortSignal) {
  const target = path.join(root, entry.name)
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 })
  async function* chunks() {
    for (let offset = 0; offset < entry.packed; offset += 65536) {
      signal?.throwIfAborted()
      yield await read(file, entry.start + offset, Math.min(65536, entry.packed - offset))
    }
  }
  const hash = createHash('sha256')
  let size = 0
  let crc = 0
  const inflater = entry.deflated ? createInflateRaw() : null
  const measure = new Transform({
    transform(chunk: Buffer, _, done) {
      size += chunk.length
      if (size > entry.size) return done(new Error('解压内容超出声明大小。'))
      crc = crc32(chunk, crc)
      hash.update(chunk)
      done(null, chunk)
    },
  })
  await pipeline(chunks(), inflater ?? new PassThrough(), measure,
    createWriteStream(target, { flags: 'wx', mode: 0o600 }), { signal })
  requireValid(size === entry.size && crc === entry.crc && (!inflater || inflater.bytesWritten === entry.packed))
  return hash.digest('hex')
}

export async function verifyBackupArchive(source: string, signal?: AbortSignal, parent = tmpdir()) {
  signal?.throwIfAborted()
  requireValid(path.extname(source).toLowerCase() === BACKUP_FILE_EXTENSION && (await lstat(source)).isFile())
  const root = await mkdtemp(path.join(parent, 'congread-restore-'))
  const cleanup = () => rm(root, { recursive: true, force: true })
  try {
    const file = await open(source, 'r')
    try {
      const entries = await directory(file, signal)
      async function metadata(name: string) {
        const entry = entries.get(name)
        requireValid(entry)
        const digest = await extract(file, entry, root, signal)
        const bytes = await readFile(path.join(root, name))
        return { digest, value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown }
      }
      const checksums = parseBackupChecksums((await metadata(BACKUP_CHECKSUMS_PATH)).value)
      const record = await metadata(BACKUP_MANIFEST_PATH)
      requireValid(checksums.files[BACKUP_MANIFEST_PATH] === record.digest)
      const manifest = parseBackupManifest(record.value)
      requireValid(validateBackupManifestChecksums(manifest, checksums).ok && entries.size === manifest.entries.length + 2)
      for (const item of manifest.entries) {
        const entry = entries.get(item.path)
        requireValid(entry && entry.size === item.byteLength)
        requireValid(await extract(file, entry, root, signal) === checksums.files[item.path])
      }
      signal?.throwIfAborted()
      return { root, databasePath: path.join(root, BACKUP_DATABASE_PATH), manifest, checksums, cleanup }
    } finally { await file.close() }
  } catch (error) {
    await cleanup()
    throw error
  }
}
