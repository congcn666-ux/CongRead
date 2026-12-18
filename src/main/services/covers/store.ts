import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, open, unlink } from 'node:fs/promises'
import path from 'node:path'
import type { NativeImage } from 'electron'
import { MAX_COVER_THUMBNAIL_BYTES } from '../../../shared/validation'
import type { BookMetadata } from '../../../shared/domain'
import { coverPaths, type CoverPair, type SqliteCovers } from '../../db/covers'
import { inspectImportPath } from '../import/source'
import { inspectCover } from './select'

const width = 222, height = 294
export interface PreparedCover {
  bytes: Buffer
  mediaType: CoverPair['mediaType']
  thumbnail: Buffer
}

export function prepareCover({ bytes, mediaType, image }: Omit<PreparedCover, 'thumbnail'> & { image: NativeImage }): PreparedCover {
  const size = image.getSize()
  const w = Math.min(size.width, Math.max(1, Math.round(size.height * width / height)))
  const h = Math.min(size.height, Math.max(1, Math.round(size.width * height / width)))
  const thumbnail = image.crop({
    x: Math.floor((size.width - w) / 2), y: Math.floor((size.height - h) / 2), width: w, height: h,
  }).resize({ width, height, quality: 'best' }).toPNG()
  checkThumbnail(thumbnail)
  return { bytes, mediaType, thumbnail }
}

function checkThumbnail(bytes: Buffer) {
  if (bytes.length > MAX_COVER_THUMBNAIL_BYTES) throw new Error('Invalid thumbnail size')
  const size = inspectCover(bytes, '.png')
  if (size.width !== width || size.height !== height) throw new Error('Invalid thumbnail dimensions')
}

function digest(bytes: Buffer) {
  return { bytes: bytes.length, hash: createHash('sha256').update(bytes).digest('hex') }
}

export class CoverStore {
  private readonly root: string
  constructor(private readonly profile: string, private readonly covers: Pick<SqliteCovers, 'current' | 'replace'>) {
    this.root = path.join(profile, 'covers')
  }

  private files(pair: CoverPair) {
    const names = coverPaths(pair)
    return [path.join(this.profile, names.original), path.join(this.profile, names.thumbnail)] as const
  }

  async thumbnail(bookId: string) {
    const pair = this.covers.current(bookId)
    if (!pair) return null
    const [, file] = this.files(pair)
    const { stats } = await inspectImportPath(file, 'file')
    if (stats.size !== pair.thumbnail.bytes || stats.size > MAX_COVER_THUMBNAIL_BYTES) throw new Error('Invalid cover cache')
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const bytes = Buffer.alloc(stats.size)
      const { bytesRead } = await handle.read(bytes)
      if (bytesRead !== stats.size || digest(bytes).hash !== pair.thumbnail.hash) throw new Error('Invalid cover cache')
      checkThumbnail(bytes)
      return bytes
    } finally { await handle.close() }
  }

  async replace(bookId: string, cover: PreparedCover | null, metadata?: BookMetadata) {
    await mkdir(this.root, { recursive: true })
    const { stats } = await inspectImportPath(this.root, 'directory')
    const checkDirectory = async () => {
      const current = await inspectImportPath(this.root, 'directory')
      if (current.stats.dev !== stats.dev || current.stats.ino !== stats.ino) throw new Error('Cover directory changed')
    }
    const cleanup = async (paths: readonly string[]) => {
      await checkDirectory()
      await Promise.allSettled(paths.map(file => unlink(file)))
    }
    const created: string[] = []
    let previous: CoverPair | null
    try {
      let next: CoverPair | null = null
      if (cover) {
        next = { id: randomUUID(), mediaType: cover.mediaType,
          original: digest(cover.bytes), thumbnail: digest(cover.thumbnail) }
        const [original, thumb] = this.files(next)
        for (const [file, bytes] of [[original, cover.bytes], [thumb, cover.thumbnail]] as const) {
          await checkDirectory()
          const handle = await open(file, 'wx', 0o600)
          created.push(file)
          try {
            await handle.writeFile(bytes)
            await handle.sync()
          } finally { await handle.close() }
        }
      }
      await checkDirectory()
      previous = this.covers.replace(bookId, next, metadata)
    } catch (error) {
      await cleanup(created).catch(() => undefined)
      throw error
    }
    // The new pair is already committed. A locked old file must not roll it back.
    if (previous) await cleanup(this.files(previous)).catch(() => undefined)
  }
}
