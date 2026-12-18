import { createHash } from 'node:crypto'
import { lstat, open, unlink, type FileHandle } from 'node:fs/promises'
import { crc32, createDeflateRaw } from 'node:zlib'
import {
  BACKUP_MAX_ARCHIVE_BYTES,
  BACKUP_MAX_COMPRESSION_RATIO,
  BACKUP_MAX_METADATA_BYTES,
  BACKUP_MAX_ENTRY_BYTES,
  BACKUP_MAX_ENTRY_COUNT,
  BACKUP_MAX_UNCOMPRESSED_BYTES,
  isSafeBackupEntryPath,
} from '../../../shared/backup'
import { AppError } from '../errors'

const LOCAL_FILE_HEADER_SIG = 0x04034b50
const CENTRAL_DIR_HEADER_SIG = 0x02014b50
const END_OF_CENTRAL_DIR_SIG = 0x06054b50
const METHOD_STORE = 0
const METHOD_DEFLATE = 8
const FLAG_UTF8 = 0x0800
const MAX_ZIP32 = 0xffffffff
const READ_CHUNK_BYTES = 64 * 1024

interface ZipRecord {
  readonly nameBytes: Buffer
  readonly method: number
  readonly crc: number
  readonly compressedSize: number
  readonly uncompressedSize: number
  readonly localHeaderOffset: number
}

export interface ZipEntryDigest {
  readonly byteLength: number
  readonly compressedSize: number
  readonly sha256: string
}

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new AppError('CANCELLED', '备份任务已取消。')
}

function writeFull(handle: FileHandle, buffer: Buffer, position: number): Promise<void> {
  return (async () => {
    let written = 0
    while (written < buffer.length) {
      const result = await handle.write(buffer, written, buffer.length - written, position + written)
      if (result.bytesWritten <= 0) throw new AppError('STORAGE_FAILED', '写入备份归档失败。')
      written += result.bytesWritten
    }
  })()
}

function buildLocalHeader(
  nameBytes: Buffer,
  method: number,
  crc: number,
  compressedSize: number,
  uncompressedSize: number,
): Buffer {
  const header = Buffer.alloc(30 + nameBytes.length)
  header.writeUInt32LE(LOCAL_FILE_HEADER_SIG, 0)
  header.writeUInt16LE(20, 4) // version needed: 2.0
  header.writeUInt16LE(FLAG_UTF8, 6)
  header.writeUInt16LE(method, 8)
  header.writeUInt16LE(0, 10) // mod time
  header.writeUInt16LE(0x21, 12) // mod date (1980-01-01)
  header.writeUInt32LE(crc >>> 0, 14)
  header.writeUInt32LE(compressedSize >>> 0, 18)
  header.writeUInt32LE(uncompressedSize >>> 0, 22)
  header.writeUInt16LE(nameBytes.length, 26)
  header.writeUInt16LE(0, 28) // extra length
  nameBytes.copy(header, 30)
  return header
}

function buildCentralHeader(record: ZipRecord): Buffer {
  const header = Buffer.alloc(46 + record.nameBytes.length)
  header.writeUInt32LE(CENTRAL_DIR_HEADER_SIG, 0)
  header.writeUInt16LE(0x0314, 4) // version made by: UNIX + 2.0
  header.writeUInt16LE(20, 6) // version needed: 2.0
  header.writeUInt16LE(FLAG_UTF8, 8)
  header.writeUInt16LE(record.method, 10)
  header.writeUInt16LE(0, 12)
  header.writeUInt16LE(0x21, 14)
  header.writeUInt32LE(record.crc >>> 0, 16)
  header.writeUInt32LE(record.compressedSize >>> 0, 20)
  header.writeUInt32LE(record.uncompressedSize >>> 0, 24)
  header.writeUInt16LE(record.nameBytes.length, 28)
  header.writeUInt16LE(0, 30) // extra length
  header.writeUInt16LE(0, 32) // comment length
  header.writeUInt16LE(0, 34) // disk number
  header.writeUInt16LE(0, 36) // internal attrs
  header.writeUInt32LE((0o100644 << 16) >>> 0, 38) // regular file, 0644
  header.writeUInt32LE(record.localHeaderOffset >>> 0, 42)
  record.nameBytes.copy(header, 46)
  return header
}

function buildEndOfCentralDir(entryCount: number, centralDirSize: number, centralDirOffset: number): Buffer {
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(END_OF_CENTRAL_DIR_SIG, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entryCount, 8)
  eocd.writeUInt16LE(entryCount, 10)
  eocd.writeUInt32LE(centralDirSize >>> 0, 12)
  eocd.writeUInt32LE(centralDirOffset >>> 0, 16)
  eocd.writeUInt16LE(0, 20)
  return eocd
}

/** Single-pass streaming ZIP writer with exact Local + Central headers and bounded size enforcement. */
export class StreamingZipWriter {
  private readonly records: ZipRecord[] = []
  private readonly seenPaths = new Set<string>()
  private offset = 0
  private totalUncompressed = 0
  private closed = false

  private constructor(
    private readonly filePath: string,
    private readonly handle: FileHandle,
  ) {}

  static async open(filePath: string): Promise<StreamingZipWriter> {
    const handle = await open(filePath, 'wx', 0o600)
    return new StreamingZipWriter(filePath, handle)
  }

  private assertWritable(entryPath: string): Buffer {
    if (this.closed) throw new AppError('STORAGE_FAILED', '备份归档写入器已关闭。')
    if (!isSafeBackupEntryPath(entryPath) || this.seenPaths.has(entryPath)) {
      throw new AppError('INVALID_REQUEST', '备份归档条目路径无效或重复。')
    }
    if (this.records.length >= BACKUP_MAX_ENTRY_COUNT + 2) {
      throw new AppError('STORAGE_FAILED', '备份条目数量超出上限。')
    }
    const nameBytes = Buffer.from(entryPath, 'utf8')
    if (nameBytes.length > 0xffff) throw new AppError('INVALID_REQUEST', '备份条目路径过长。')
    return nameBytes
  }

  private assertBounds(extraArchiveBytes: number, extraUncompressedBytes: number): void {
    const nextOffset = this.offset + extraArchiveBytes
    const nextUncompressed = this.totalUncompressed + extraUncompressedBytes
    if (nextOffset > BACKUP_MAX_ARCHIVE_BYTES || nextOffset > MAX_ZIP32 ||
      nextUncompressed > BACKUP_MAX_UNCOMPRESSED_BYTES) {
      throw new AppError('STORAGE_FAILED', '备份体积超出允许上限。')
    }
  }

  async addFile(
    entryPath: string,
    sourceFilePath: string,
    options: { readonly compress?: boolean; readonly signal?: AbortSignal } = {},
  ): Promise<ZipEntryDigest> {
    checkAbort(options.signal)
    const nameBytes = this.assertWritable(entryPath)
    const stats = await lstat(sourceFilePath, { bigint: true })
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new AppError('STORAGE_FAILED', '备份源文件必须是常规文件。')
    }
    if (stats.size > BigInt(BACKUP_MAX_ENTRY_BYTES)) {
      throw new AppError('STORAGE_FAILED', '单个备份文件超出大小上限。')
    }

    const method = options.compress === false ? METHOD_STORE : METHOD_DEFLATE
    const localHeaderOffset = this.offset
    const placeholder = buildLocalHeader(nameBytes, method, 0, 0, 0)
    this.assertBounds(placeholder.length, 0)
    await writeFull(this.handle, placeholder, localHeaderOffset)
    this.offset += placeholder.length

    const hash = createHash('sha256')
    let crc = 0
    let uncompressedSize = 0
    let compressedSize = 0

    const sourceHandle = await open(sourceFilePath, 'r')
    try {
      const readBuffer = Buffer.allocUnsafe(READ_CHUNK_BYTES)
      if (method === METHOD_STORE) {
        for (;;) {
          checkAbort(options.signal)
          const { bytesRead } = await sourceHandle.read(readBuffer, 0, readBuffer.length, null)
          if (bytesRead === 0) break
          const slice = readBuffer.subarray(0, bytesRead)
          uncompressedSize += bytesRead
          if (uncompressedSize > BACKUP_MAX_ENTRY_BYTES) {
            throw new AppError('STORAGE_FAILED', '单个备份文件超出大小上限。')
          }
          this.assertBounds(bytesRead, bytesRead)
          hash.update(slice)
          crc = crc32(slice, crc)
          await writeFull(this.handle, slice, this.offset)
          this.offset += bytesRead
          this.totalUncompressed += bytesRead
          compressedSize += bytesRead
        }
      } else {
        const deflater = createDeflateRaw({ level: 6 })
        const pendingChunks: Buffer[] = []
        let deflateError: Error | null = null
        let ended = false
        deflater.on('data', (chunk: Buffer) => { pendingChunks.push(chunk) })
        deflater.on('error', (err: Error) => { deflateError = err })
        deflater.on('end', () => { ended = true })

        const flushPending = async () => {
          if (deflateError) throw deflateError
          while (pendingChunks.length > 0) {
            const out = pendingChunks.shift()!
            this.assertBounds(out.length, 0)
            await writeFull(this.handle, out, this.offset)
            this.offset += out.length
            compressedSize += out.length
          }
        }

        try {
          for (;;) {
            checkAbort(options.signal)
            const { bytesRead } = await sourceHandle.read(readBuffer, 0, readBuffer.length, null)
            if (bytesRead === 0) break
            const slice = Buffer.from(readBuffer.subarray(0, bytesRead))
            uncompressedSize += bytesRead
            if (uncompressedSize > BACKUP_MAX_ENTRY_BYTES) {
              throw new AppError('STORAGE_FAILED', '单个备份文件超出大小上限。')
            }
            this.assertBounds(0, bytesRead)
            hash.update(slice)
            crc = crc32(slice, crc)
            this.totalUncompressed += bytesRead
            await new Promise<void>((resolve, reject) => {
              const onErr = (err: Error) => reject(err)
              deflater.once('error', onErr)
              deflater.write(slice, () => {
                deflater.removeListener('error', onErr)
                resolve()
              })
            })
            await flushPending()
          }
          checkAbort(options.signal)
          if (!ended) {
            await new Promise<void>((resolve, reject) => {
              const onErr = (err: Error) => reject(err)
              deflater.once('error', onErr)
              deflater.once('end', () => {
                deflater.removeListener('error', onErr)
                resolve()
              })
              deflater.end()
            })
          }
          await flushPending()
        } finally {
          deflater.destroy()
        }
      }
    } finally {
      await sourceHandle.close()
    }

    if (method === METHOD_DEFLATE && uncompressedSize > compressedSize * BACKUP_MAX_COMPRESSION_RATIO) {
      await this.handle.truncate(localHeaderOffset)
      this.offset = localHeaderOffset
      this.totalUncompressed -= uncompressedSize
      return this.addFile(entryPath, sourceFilePath, { ...options, compress: false })
    }
    const finalHeader = buildLocalHeader(nameBytes, method, crc, compressedSize, uncompressedSize)
    await writeFull(this.handle, finalHeader, localHeaderOffset)
    this.seenPaths.add(entryPath)
    this.records.push({
      nameBytes,
      method,
      crc: crc >>> 0,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    })

    return {
      byteLength: uncompressedSize,
      compressedSize,
      sha256: hash.digest('hex'),
    }
  }

  async addBuffer(
    entryPath: string,
    data: Buffer,
    options: { readonly compress?: boolean } = {},
  ): Promise<ZipEntryDigest> {
    const nameBytes = this.assertWritable(entryPath)
    if (data.length > BACKUP_MAX_METADATA_BYTES) {
      throw new AppError('STORAGE_FAILED', '单个备份文件超出大小上限。')
    }
    const method = options.compress === false ? METHOD_STORE : METHOD_DEFLATE
    const sha256 = createHash('sha256').update(data).digest('hex')
    const crc = crc32(data) >>> 0
    const payload = method === METHOD_STORE
      ? data
      : await new Promise<Buffer>((resolve, reject) => {
          const deflater = createDeflateRaw({ level: 6 })
          const chunks: Buffer[] = []
          deflater.on('data', (chunk: Buffer) => chunks.push(chunk))
          deflater.on('error', reject)
          deflater.on('end', () => resolve(Buffer.concat(chunks)))
          deflater.end(data)
        })

    if (data.length > payload.length * BACKUP_MAX_COMPRESSION_RATIO) {
      return this.addBuffer(entryPath, data, { compress: false })
    }
    const localHeaderOffset = this.offset
    const header = buildLocalHeader(nameBytes, method, crc, payload.length, data.length)
    this.assertBounds(header.length + payload.length, data.length)
    await writeFull(this.handle, header, localHeaderOffset)
    this.offset += header.length
    if (payload.length > 0) {
      await writeFull(this.handle, payload, this.offset)
      this.offset += payload.length
    }
    this.totalUncompressed += data.length
    this.seenPaths.add(entryPath)
    this.records.push({
      nameBytes,
      method,
      crc,
      compressedSize: payload.length,
      uncompressedSize: data.length,
      localHeaderOffset,
    })
    return { byteLength: data.length, compressedSize: payload.length, sha256 }
  }

  async finish(): Promise<{ readonly totalArchiveBytes: number }> {
    if (this.closed) throw new AppError('STORAGE_FAILED', '备份归档写入器已关闭。')
    const centralDirOffset = this.offset
    const centralBuffers = this.records.map(buildCentralHeader)
    const centralDirSize = centralBuffers.reduce((sum, buf) => sum + buf.length, 0)
    const eocd = buildEndOfCentralDir(this.records.length, centralDirSize, centralDirOffset)
    this.assertBounds(centralDirSize + eocd.length, 0)

    for (const buf of centralBuffers) {
      await writeFull(this.handle, buf, this.offset)
      this.offset += buf.length
    }
    await writeFull(this.handle, eocd, this.offset)
    this.offset += eocd.length
    await this.handle.datasync()
    await this.handle.close()
    this.closed = true
    return { totalArchiveBytes: this.offset }
  }

  async abort(): Promise<void> {
    if (!this.closed) {
      this.closed = true
      try { await this.handle.close() } catch { /* ignore */ }
    }
    await unlink(this.filePath).catch(() => undefined)
  }
}
