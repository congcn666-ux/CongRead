import { lstat } from 'node:fs/promises'
import path from 'node:path'
import { EPUB_RASTER_IMAGE_TYPES, type EpubRenderPayload, type EpubRenderedChapter } from '../../../shared/epub'
import { ImportError } from '../../services/import/errors'
import { openImportSource } from '../../services/import/source'
import { IMPORT_DIRECTORY_ID, IMPORT_INTENT_FILE, IMPORT_OWNER_FILE } from '../../services/import/workspace'
import { readEpubArchive, type EpubArchive } from './archive'
import { formatEpubAssetUrl, type EpubAssetData } from './asset-protocol'
import { buildEpubNavigation, buildEpubSearchDocuments, indexSanitizedChapter, locateEpubPosition, type EpubChapterIndex, type EpubChapterNode } from './content'
import { parseEpubPackage, type EpubPackage } from './package'
import { epubResourceLookup } from './resources'
import { DEFAULT_EPUB_CSS_SCOPE } from './css'
import { sanitizeEpubChapter, type SanitizedChapter } from './sanitize'

export interface LoadedEpubBook {
  readonly bookId: string
  readonly files: EpubArchive
  readonly pkg: EpubPackage
  readonly sanitized: readonly SanitizedChapter[]
  readonly chapters: readonly EpubChapterIndex[]
  readonly navigation: readonly EpubChapterNode[]
  readonly payload: EpubRenderPayload
}

const MAX_CACHED_EPUBS = 3

async function assertBookCommitted(directory: string): Promise<void> {
  for (const name of [IMPORT_OWNER_FILE, IMPORT_INTENT_FILE]) {
    try {
      await lstat(path.join(directory, name))
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue
      throw error
    }
    throw new ImportError('STORAGE_FAILED')
  }
}

export class EpubBookStore {
  private readonly cache = new Map<string, LoadedEpubBook>()

  constructor(private readonly userDataPath: string) {}

  evict(bookId: string): void {
    this.cache.delete(bookId)
  }

  clear(): void {
    this.cache.clear()
  }

  async open(bookId: string, signal: AbortSignal = new AbortController().signal): Promise<LoadedEpubBook> {
    if (!IMPORT_DIRECTORY_ID.test(bookId)) throw new ImportError('INVALID_REQUEST')
    if (signal.aborted) throw new ImportError('CANCELLED')
    const cached = this.cache.get(bookId)
    if (cached) {
      this.cache.delete(bookId)
      this.cache.set(bookId, cached)
      return cached
    }
    const bookDirectory = path.join(this.userDataPath, 'books', bookId)
    await assertBookCommitted(bookDirectory)
    const sourcePath = path.join(bookDirectory, 'source.epub')
    const source = await openImportSource(sourcePath, { allowedRoot: bookDirectory, formats: ['epub'] })
    let files: EpubArchive
    try {
      const stat = await lstat(source.filePath, { bigint: true })
      if (stat.nlink !== 1n) throw new ImportError('PATH_NOT_ALLOWED')
      files = await readEpubArchive(source, signal)
      await source.assertUnchanged()
    } finally {
      await source.close().catch(() => undefined)
    }

    if (signal.aborted) throw new ImportError('CANCELLED')
    const pkg = parseEpubPackage(files)
    const sanitized = pkg.spine.map((item, spineIndex) => sanitizeEpubChapter(files, pkg, item, {
      scopeSelector: `${DEFAULT_EPUB_CSS_SCOPE}[data-spine-index="${spineIndex}"]`,
      formatResourceUrl: resourcePath => formatEpubAssetUrl(bookId, resourcePath),
    }))
    const chapters = sanitized.map(indexSanitizedChapter)
    const navigation = buildEpubNavigation(bookId, pkg, chapters)
    const missingSet = new Set<string>(pkg.missing)
    let blockedCount = 0

    let textOffset = 0
    const renderedChapters: EpubRenderedChapter[] = sanitized.map((chapter, index) => {
      for (const missingPath of chapter.missingResources) missingSet.add(missingPath)
      blockedCount += chapter.blockedCount
      const chapterOffset = textOffset
      const visibleText = chapters[index]!.visibleText
      textOffset += visibleText.length + (visibleText.length > 0 ? 2 : 0)
      return Object.freeze({
        spineIndex: chapter.spineIndex,
        path: chapter.path,
        lang: chapter.lang,
        html: chapter.html,
        css: chapter.css,
        visibleText,
        textOffset: chapterOffset,
        rootCfi: chapters[index]!.rootCfi,
        missingResources: Object.freeze([...chapter.missingResources]),
        blockedCount: chapter.blockedCount,
      })
    })

    const payload: EpubRenderPayload = Object.freeze({
      bookId,
      version: pkg.version,
      language: pkg.language,
      chapters: Object.freeze(renderedChapters),
      navigation,
      missingResources: Object.freeze([...missingSet]),
      blockedCount,
    })

    const loaded: LoadedEpubBook = Object.freeze({
      bookId,
      files,
      pkg,
      sanitized: Object.freeze(sanitized),
      chapters: Object.freeze(chapters),
      navigation,
      payload,
    })

    if (this.cache.size >= MAX_CACHED_EPUBS) {
      const oldest = this.cache.keys().next().value
      if (oldest !== undefined) this.cache.delete(oldest)
    }
    this.cache.set(bookId, loaded)
    return loaded
  }

  async loadRenderPayload(bookId: string, signal?: AbortSignal): Promise<EpubRenderPayload> {
    return (await this.open(bookId, signal)).payload
  }

  async loadCover(bookId: string): Promise<EpubAssetData | null> {
    const loaded = await this.open(bookId)
    const cover = loaded.pkg.cover
    if (!cover || !EPUB_RASTER_IMAGE_TYPES.has(cover.mediaType)) return null
    const bytes = loaded.files.get(cover.path)
    if (!bytes?.length) return null
    return Object.freeze({ bytes, mediaType: cover.mediaType })
  }

  async loadImageAsset(bookId: string, manifestPath: string): Promise<EpubAssetData | null> {
    const loaded = await this.open(bookId)
    const anchor = loaded.pkg.spine[0]
    if (!anchor) return null
    const baseDir = path.posix.dirname(anchor.path)
    const relative = path.posix.relative(baseDir === '.' ? '' : baseDir, manifestPath)
    const relativeHref = relative.split('/').map(seg => seg === '..' || seg === '.' ? seg : encodeURIComponent(seg)).join('/')
    const lookup = epubResourceLookup(loaded.files, loaded.pkg)
    const resolved = lookup(anchor.path, relativeHref)
    if (!EPUB_RASTER_IMAGE_TYPES.has(resolved.item.mediaType)) {
      throw new ImportError('PATH_NOT_ALLOWED')
    }
    return Object.freeze({ bytes: resolved.bytes, mediaType: resolved.item.mediaType })
  }

  async getSearchDocuments(bookId: string) {
    const loaded = await this.open(bookId)
    return buildEpubSearchDocuments(bookId, loaded.chapters)
  }

  async getNavigation(bookId: string) {
    return (await this.open(bookId)).navigation
  }

  async resolveLocator(bookId: string, locator: Parameters<typeof locateEpubPosition>[1]) {
    const loaded = await this.open(bookId)
    return locateEpubPosition(loaded.chapters, locator).locator
  }
}
