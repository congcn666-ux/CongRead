import type { DatabaseSync } from 'node:sqlite'
import { MAX_CANONICAL_TEXT_UNITS } from '../../shared/models'
import { createTxtLocator, type TxtLocator } from '../../shared/locator'
import { isTaskId } from '../../shared/domain'
import { chapterInteger, isChapterHash, isChapterTitle } from '../services/chapters/outline-validation'
import { StorageError } from './connection'

export const MAX_HIDDEN_CHAPTER_CHOICES = 100_000
export interface HiddenChapterChoice {
  readonly bookId: string; readonly contentHash: string; readonly contentLength: number
  readonly start: TxtLocator; readonly title: string; readonly createdAt: string
}
export interface ChapterHiddenState { readonly revision: number; readonly totalChoices: number }
export function hiddenState(database: DatabaseSync, bookId: string): ChapterHiddenState {
  const row = database.prepare('SELECT revision, choice_count AS totalChoices FROM chapter_hidden_state WHERE book_id = ?').get(bookId)
  const actual = database.prepare('SELECT count(*) AS n FROM (SELECT 1 FROM chapter_hidden_choices WHERE book_id = ? LIMIT ?)')
    .get(bookId, MAX_HIDDEN_CHAPTER_CHOICES + 1)?.n
  if (row === undefined) {
    if (actual !== 0) throw new StorageError('CORRUPT')
    return Object.freeze({ revision: 0, totalChoices: 0 })
  }
  if (!chapterInteger(row.revision, Number.MAX_SAFE_INTEGER, 1) || !chapterInteger(row.totalChoices, MAX_HIDDEN_CHAPTER_CHOICES)) {
    throw new StorageError('CORRUPT')
  }
  if (actual !== row.totalChoices) throw new StorageError('CORRUPT')
  return Object.freeze({ revision: row.revision, totalChoices: row.totalChoices })
}
export function hiddenChoice(row: Record<string, unknown>): HiddenChapterChoice {
  if (!isTaskId(row.bookId) || row.bookId.length > 128 || !isChapterHash(row.contentHash) || !isChapterTitle(row.title) ||
    !chapterInteger(row.contentLength, MAX_CANONICAL_TEXT_UNITS, 1) ||
    !chapterInteger(row.startOffset, row.contentLength - 1) || typeof row.createdAt !== 'string' ||
    row.createdAt.length > 32 || !Number.isFinite(Date.parse(row.createdAt)) || new Date(row.createdAt).toISOString() !== row.createdAt) {
    throw new StorageError('CORRUPT')
  }
  return Object.freeze({ bookId: row.bookId, contentHash: row.contentHash, contentLength: row.contentLength,
    start: Object.freeze(createTxtLocator(row.startOffset, row.contentLength)), title: row.title, createdAt: row.createdAt })
}
export const HIDDEN_CHOICE_SELECT = `SELECT book_id AS bookId, content_hash AS contentHash,
  content_length AS contentLength, start_offset AS startOffset, title, created_at AS createdAt FROM chapter_hidden_choices`
