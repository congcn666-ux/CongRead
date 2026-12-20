import type { EpubLocator } from './locator'

export const EPUB_ASSET_SCHEME = 'congread-epub' as const
export const EPUB_ASSET_HOST = 'book' as const

export const EPUB_RASTER_IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
])

export interface EpubRenderedChapter {
  readonly spineIndex: number
  readonly path: string
  readonly lang: string | null
  readonly html: string
  readonly css: string
  readonly visibleText: string
  readonly textOffset: number
  readonly rootCfi: string
  readonly missingResources: readonly string[]
  readonly blockedCount: number
}

export interface EpubNavigationItem {
  readonly id: string
  readonly parentId: string | null
  readonly title: string
  readonly level: number
  readonly order: number
  readonly fragment: string
  readonly locator: EpubLocator
}

export interface EpubRenderPayload {
  readonly bookId: string
  readonly version: 2 | 3
  readonly language: string
  readonly chapters: readonly EpubRenderedChapter[]
  readonly navigation: readonly EpubNavigationItem[]
  readonly missingResources: readonly string[]
  readonly blockedCount: number
}

const EPUB_BOOK_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const FORBIDDEN_ASSET_CHARS = /[\\:\u0000-\u001f\u007f?#]|%(?:2e|2f|5c|00|25|3a)/i

export function isEpubAssetUrl(value: string, expectedBookId?: string): boolean {
  if (!value.startsWith(`${EPUB_ASSET_SCHEME}://${EPUB_ASSET_HOST}/`)) return false
  const rawTail = value.slice(`${EPUB_ASSET_SCHEME}://${EPUB_ASSET_HOST}/`.length)
  if (!rawTail || FORBIDDEN_ASSET_CHARS.test(rawTail)) return false
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return false
  }
  if (
    parsed.protocol !== `${EPUB_ASSET_SCHEME}:` ||
    parsed.hostname !== EPUB_ASSET_HOST ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    return false
  }
  const rawSegments = rawTail.split('/')
  if (rawSegments.length < 2) return false
  const [bookId, ...rest] = rawSegments
  if (!EPUB_BOOK_ID_PATTERN.test(bookId!)) return false
  if (expectedBookId !== undefined && bookId !== expectedBookId) return false
  const firstResource = rest[0]?.toLowerCase()
  if (firstResource === 'meta-inf' || (rest.length === 1 && firstResource === 'mimetype')) return false
  return rest.every(segment => segment.length > 0 && segment !== '.' && segment !== '..')
}
