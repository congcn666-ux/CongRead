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

export function isEpubAssetUrl(value: string): boolean {
  return value.startsWith(`${EPUB_ASSET_SCHEME}://${EPUB_ASSET_HOST}/`)
}
