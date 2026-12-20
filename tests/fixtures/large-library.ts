import { createHash } from 'node:crypto'
import type { BookFormat, BookStatus } from '../../src/shared/domain'
import { LOCATOR_SCHEMA_VERSION, type Locator } from '../../src/shared/locator'
import type { DatabaseConnection } from '../../src/main/db/connection'

export const DEFAULT_LARGE_LIBRARY_SEED = 20261220

const FORMATS: readonly BookFormat[] = ['txt', 'txt', 'txt', 'txt', 'txt', 'txt', 'epub', 'epub', 'epub', 'pdf']
const STATUSES: readonly BookStatus[] = ['unread', 'reading', 'finished']
const TAG_NAMES = [
  '古典文学', '历史传记', '建筑设计', '自然科学', '散文随笔', '哲学思辨',
  '长篇小说', '诗集精选', '海港札记', '技术参考', '地理图志', '精选典藏',
] as const
const TITLE_PREFIXES = ['雾海', '星河', '长堤', '灯塔', '松风', '云岭', '石桥', '竹影', '青岚', '潮声'] as const
const TITLE_SUFFIXES = ['手记', '志略', '考辨', '漫谈', '集录', '编年', '拾遗', '通览', '纪行', '札记'] as const
const AUTHORS = ['沈清川', '林海舟', '周明远', '陆知微', '陈望舒', '苏景行', '许安澜', '江临渊', null] as const

export interface SimulatedTag {
  readonly id: string
  readonly name: string
  readonly createdAt: string
}

export interface SimulatedBookEntry {
  readonly id: string
  readonly format: BookFormat
  readonly title: string
  readonly author: string | null
  readonly description: string | null
  readonly contentHash: string
  readonly sourceEncoding: 'utf-8' | null
  readonly originalFileName: string
  readonly contentLength: number
  readonly status: BookStatus
  readonly importedAt: string
  readonly lastReadAt: string | null
  readonly deletedAt: string | null
  readonly locator: Locator
  readonly percentage: number
  readonly tagIds: readonly string[]
  readonly bodyText: string
}

export interface LargeLibraryTruth {
  readonly seed: number
  readonly activeCount: number
  readonly deletedCount: number
  readonly byStatus: Record<BookStatus, number>
  readonly byFormat: Record<BookFormat, number>
  readonly byTag: ReadonlyMap<string, number>
  readonly untaggedActiveCount: number
  readonly sentinelBooks: ReadonlyMap<string, readonly string[]>
}

export interface SimulatedLibraryPlan {
  readonly seed: number
  readonly tags: readonly SimulatedTag[]
  readonly books: readonly SimulatedBookEntry[]
  readonly truth: LargeLibraryTruth
  readonly fingerprint: string
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function deterministicUuid(prefixHex: string, index: number): string {
  const seq = index.toString(16).padStart(12, '0')
  return `${prefixHex}-4000-8000-${seq.slice(0, 4)}-${seq.slice(4, 12)}`
}

function deterministicHash(seed: number, index: number): string {
  return createHash('sha256').update(`congread-scale:${seed}:${index}`).digest('hex')
}

export function generateSimulatedLibrary(options: {
  readonly seed?: number
  readonly activeCount: number
  readonly deletedCount?: number
  readonly tagCount?: number
}): SimulatedLibraryPlan {
  const seed = options.seed ?? DEFAULT_LARGE_LIBRARY_SEED
  const activeCount = options.activeCount
  const deletedCount = options.deletedCount ?? 0
  const tagCount = Math.min(TAG_NAMES.length, Math.max(0, options.tagCount ?? TAG_NAMES.length))
  const rng = mulberry32(seed)
  const baseEpoch = Date.UTC(2026, 0, 1, 0, 0, 0)
  const seedPrefix = (seed >>> 0).toString(16).padStart(8, '0')

  const tags: SimulatedTag[] = Array.from({ length: tagCount }, (_, index) => ({
    id: deterministicUuid(seedPrefix, 900_000 + index),
    name: TAG_NAMES[index]!,
    createdAt: new Date(baseEpoch + index * 1000).toISOString(),
  }))

  const byStatus: Record<BookStatus, number> = { unread: 0, reading: 0, finished: 0 }
  const byFormat: Record<BookFormat, number> = { txt: 0, epub: 0, pdf: 0 }
  const byTag = new Map<string, number>(tags.map(tag => [tag.id, 0]))
  const sentinelBuckets = new Map<string, string[]>([
    ['星穹观测哨', []],
    ['琥珀港灯标', []],
    ['霜雪松林径', []],
  ])
  const sentinelKeywords = [...sentinelBuckets.keys()]
  let untaggedActiveCount = 0

  const total = activeCount + deletedCount
  const books: SimulatedBookEntry[] = []

  for (let i = 0; i < total; i += 1) {
    const deleted = i >= activeCount
    const format = FORMATS[Math.floor(rng() * FORMATS.length)]!
    const status = STATUSES[Math.floor(rng() * STATUSES.length)]!
    const prefix = TITLE_PREFIXES[Math.floor(rng() * TITLE_PREFIXES.length)]!
    const suffix = TITLE_SUFFIXES[Math.floor(rng() * TITLE_SUFFIXES.length)]!
    const author = AUTHORS[Math.floor(rng() * AUTHORS.length)]!
    const id = deterministicUuid(seedPrefix, i + 1)

    // Inject deterministic sentinel phrases into ~1.5% of active TXT books for exact search validation.
    let sentinel: string | null = null
    if (!deleted && format === 'txt' && i % 67 === 0) {
      sentinel = sentinelKeywords[(i / 67) % sentinelKeywords.length]!
      sentinelBuckets.get(sentinel)!.push(id)
    }

    const title = `${prefix}${suffix}·卷${String(i + 1).padStart(5, '0')}`
    const bodyText = sentinel
      ? `第一章 ${prefix}记录\n\n第 ${i + 1} 卷正文提及${sentinel}，用于验证大规模全库检索精确命中。\n`
      : `第一章 ${prefix}记录\n\n第 ${i + 1} 卷常规模拟正文内容。\n`
    const contentLength = format === 'txt' ? bodyText.length : 1024 + (i % 4096)
    const importedAt = new Date(baseEpoch + (i + 1) * 60_000).toISOString()
    const lastReadAt = status === 'unread' ? null : new Date(baseEpoch + (total + i + 1) * 60_000).toISOString()
    const deletedAt = deleted ? new Date(baseEpoch + (total * 2 + i + 1) * 60_000).toISOString() : null

    const percentage = status === 'unread' ? 0 : status === 'finished' ? 100 : Math.round(((i % 90) + 5) * 10) / 10
    let locator: Locator
    let storedPercentage = percentage
    if (format === 'txt') {
      const offset = status === 'unread' ? 0 : status === 'finished' ? contentLength : Math.min(contentLength, Math.floor(contentLength * percentage / 100))
      locator = { schemaVersion: LOCATOR_SCHEMA_VERSION, format: 'txt', offset }
      storedPercentage = contentLength > 0 ? Math.round((offset / contentLength) * 10_000) / 100 : 0
    } else if (format === 'epub') {
      locator = { schemaVersion: LOCATOR_SCHEMA_VERSION, format: 'epub', cfi: 'epubcfi(/6/2!/4)', spineIndex: 0 }
    } else {
      locator = { schemaVersion: LOCATOR_SCHEMA_VERSION, format: 'pdf', pageIndex: status === 'unread' ? 0 : (i % 5) }
    }

    // Assign 0 to 3 distinct tags per book deterministically.
    const assignedTagCount = tagCount === 0 ? 0 : Math.floor(rng() * Math.min(4, tagCount + 1))
    const chosenTags = new Set<string>()
    while (chosenTags.size < assignedTagCount) {
      chosenTags.add(tags[Math.floor(rng() * tagCount)]!.id)
    }
    const tagIds = [...chosenTags].sort()

    if (!deleted) {
      byStatus[status] += 1
      byFormat[format] += 1
      if (tagIds.length === 0) untaggedActiveCount += 1
      for (const tagId of tagIds) byTag.set(tagId, (byTag.get(tagId) ?? 0) + 1)
    }

    books.push({
      id,
      format,
      title,
      author,
      description: sentinel ? `包含哨兵词：${sentinel}` : null,
      contentHash: deterministicHash(seed, i),
      sourceEncoding: format === 'txt' ? 'utf-8' : null,
      originalFileName: `sim-${i + 1}.${format}`,
      contentLength,
      status,
      importedAt,
      lastReadAt,
      deletedAt,
      locator,
      percentage: storedPercentage,
      tagIds,
      bodyText,
    })
  }

  const fingerprint = createHash('sha256')
    .update(JSON.stringify({
      seed,
      activeCount,
      deletedCount,
      byStatus,
      byFormat,
      byTag: [...byTag.entries()],
      untaggedActiveCount,
      first: books[0]?.id ?? null,
      last: books.at(-1)?.id ?? null,
    }))
    .digest('hex')

  return {
    seed,
    tags,
    books,
    truth: {
      seed,
      activeCount,
      deletedCount,
      byStatus,
      byFormat,
      byTag,
      untaggedActiveCount,
      sentinelBooks: sentinelBuckets,
    },
    fingerprint,
  }
}

export function seedLargeLibraryDatabase(
  connection: DatabaseConnection,
  plan: SimulatedLibraryPlan,
): { readonly elapsedMs: number } {
  const started = performance.now()
  connection.transaction((db) => {
    const insertTag = db.prepare('INSERT INTO tags (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
    for (const tag of plan.tags) {
      insertTag.run(tag.id, tag.name, tag.createdAt, tag.createdAt)
    }
    const insertBook = db.prepare(`INSERT INTO books (
      id, format, title, author, description, imported_title, imported_author, imported_description,
      content_hash, source_encoding, original_file_name, original_path, content_length, cover_asset_id,
      status, imported_at, last_read_at, deleted_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?, ?, ?)`)
    const insertProgress = db.prepare(`INSERT INTO reading_progress (
      book_id, locator_schema_version, locator_format, locator_json, percentage, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?)`)
    const insertBookTag = db.prepare('INSERT INTO book_tags (book_id, tag_id, created_at) VALUES (?, ?, ?)')

    for (const book of plan.books) {
      insertBook.run(
        book.id, book.format, book.title, book.author, book.description,
        book.title, book.author, book.description,
        book.contentHash, book.sourceEncoding, book.originalFileName, book.contentLength,
        book.status, book.importedAt, book.lastReadAt, book.deletedAt,
      )
      insertProgress.run(
        book.id, book.locator.schemaVersion, book.locator.format,
        JSON.stringify(book.locator), book.percentage, book.lastReadAt,
      )
      for (const tagId of book.tagIds) {
        insertBookTag.run(book.id, tagId, book.importedAt)
      }
    }
  })
  return { elapsedMs: Math.round((performance.now() - started) * 100) / 100 }
}
