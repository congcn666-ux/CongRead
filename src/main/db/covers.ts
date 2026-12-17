import type { DatabaseSync } from 'node:sqlite'
import type { BookMetadata } from '../../shared/domain'
import { AppError } from '../services/errors'
import { type DatabaseConnection, StorageError } from './connection'

type CoverAsset = { bytes: number; hash: string }

export type CoverPair = {
  id: string
  mediaType: 'image/png' | 'image/jpeg'
  original: CoverAsset
  thumbnail: CoverAsset
}

function isCoverId(value: unknown): value is string {
  return typeof value === 'string' && value.length === 36 &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
}

function isCoverMediaType(value: unknown): value is CoverPair['mediaType'] {
  return value === 'image/png' || value === 'image/jpeg'
}

function coverAsset(bytes: unknown, hash: unknown): CoverAsset | null {
  return typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes > 0 &&
    typeof hash === 'string' && hash.length === 64 && /^[0-9a-f]{64}$/.test(hash) ? { bytes, hash } : null
}

export function coverPaths({ id, mediaType }: Pick<CoverPair, 'id' | 'mediaType'>): { original: string; thumbnail: string } {
  if (!isCoverId(id) || !isCoverMediaType(mediaType)) throw new AppError('INVALID_REQUEST', '封面标识或图片格式无效。')
  return {
    original: `covers/${id}.${mediaType === 'image/png' ? 'png' : 'jpg'}`,
    thumbnail: `covers/${id}-thumb.png`,
  }
}

function currentCover(db: DatabaseSync, bookId: string): CoverPair | null {
  const row = db.prepare(`SELECT b.cover_asset_id AS id, a.media_type AS mediaType,
    a.relative_path AS originalPath, a.byte_length AS originalBytes, a.content_hash AS originalHash,
    t.relative_path AS thumbnailPath, t.media_type AS thumbnailType, t.byte_length AS thumbnailBytes, t.content_hash AS thumbnailHash
    FROM books b
    LEFT JOIN assets a ON a.id = b.cover_asset_id AND a.book_id = b.id AND a.kind = 'cover'
    LEFT JOIN assets t ON t.id = b.cover_asset_id || '-thumb' AND t.book_id = b.id AND t.kind = 'thumbnail'
    WHERE b.id = ? AND b.deleted_at IS NULL`).get(bookId)
  if (!row) throw new AppError('BOOK_NOT_FOUND', '这本书已不在书架中。')

  const { id, mediaType, originalPath, thumbnailPath, thumbnailType } = row
  // An imported asset may be referenced as the cover without belonging to this repository.
  if (!isCoverId(id) || (originalPath !== `covers/${id}.png` && originalPath !== `covers/${id}.jpg`)) return null

  const original = coverAsset(row.originalBytes, row.originalHash)
  const thumbnail = coverAsset(row.thumbnailBytes, row.thumbnailHash)
  if (!isCoverMediaType(mediaType) || !original || !thumbnail || thumbnailType !== 'image/png') throw new StorageError('CORRUPT')
  const paths = coverPaths({ id, mediaType })
  if (originalPath !== paths.original || thumbnailPath !== paths.thumbnail) throw new StorageError('CORRUPT')
  return { id, mediaType, original, thumbnail }
}

export class SqliteCovers {
  constructor(private readonly connection: DatabaseConnection, private readonly now: () => string) {}

  current(bookId: string): CoverPair | null {
    return this.connection.run(db => currentCover(db, bookId))
  }

  replace(bookId: string, next: CoverPair | null, metadata?: BookMetadata): CoverPair | null {
    return this.connection.transaction(db => {
      const previous = currentCover(db, bookId)
      if (next) {
        const paths = coverPaths(next)
        if (next.id === previous?.id || !coverAsset(next.original?.bytes, next.original?.hash) ||
          !coverAsset(next.thumbnail?.bytes, next.thumbnail?.hash)) {
          throw new AppError('INVALID_REQUEST', '封面资产信息无效。')
        }
        const now = this.now()
        const insert = db.prepare(`INSERT INTO assets
          (id, book_id, kind, relative_path, media_type, byte_length, content_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        const original = insert.run(next.id, bookId, 'cover', paths.original, next.mediaType, next.original.bytes, next.original.hash, now)
        const thumbnail = insert.run(`${next.id}-thumb`, bookId, 'thumbnail', paths.thumbnail, 'image/png', next.thumbnail.bytes, next.thumbnail.hash, now)
        if (original.changes !== 1 || thumbnail.changes !== 1) throw new StorageError('FAILED')
      }

      const coverId = next?.id ?? null
      const changed = metadata
        ? db.prepare('UPDATE books SET cover_asset_id = ?, title = ?, author = ?, description = ? WHERE id = ? AND deleted_at IS NULL')
          .run(coverId, metadata.title, metadata.author, metadata.description, bookId)
        : db.prepare('UPDATE books SET cover_asset_id = ? WHERE id = ? AND deleted_at IS NULL').run(coverId, bookId)
      if (changed.changes !== 1) throw new StorageError('FAILED')

      if (previous) {
        const removed = db.prepare(`DELETE FROM assets WHERE book_id = ?
          AND ((id = ? AND kind = 'cover') OR (id = ? AND kind = 'thumbnail'))
          AND NOT EXISTS (SELECT 1 FROM books WHERE cover_asset_id = assets.id)`)
          .run(bookId, previous.id, `${previous.id}-thumb`)
        if (removed.changes !== 2) throw new StorageError('FAILED')
      }
      return previous
    })
  }
}
