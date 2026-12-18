import { EPUB_ASSET_HOST, EPUB_ASSET_SCHEME, EPUB_RASTER_IMAGE_TYPES } from '../../../shared/epub'
import { MAX_BOOK_BYTES } from '../../../shared/models'
import { ImportError } from '../../services/import/errors'
import { IMPORT_DIRECTORY_ID } from '../../services/import/workspace'
import { safeEpubPath } from './archive'
import { resolveEpubReference } from './resources'

export { EPUB_ASSET_HOST, EPUB_ASSET_SCHEME }

export interface EpubAssetTarget {
  readonly bookId: string
  readonly path: string
}

export interface EpubAssetData {
  readonly bytes: Buffer
  readonly mediaType: string
}

export function formatEpubAssetUrl(bookId: string, manifestPath: string): string {
  if (!IMPORT_DIRECTORY_ID.test(bookId) || !safeEpubPath(manifestPath)) {
    throw new ImportError('PATH_NOT_ALLOWED')
  }
  const encoded = manifestPath.split('/').map(segment => encodeURIComponent(segment)).join('/')
  return `${EPUB_ASSET_SCHEME}://${EPUB_ASSET_HOST}/${bookId}/${encoded}`
}

export function parseEpubAssetUrl(rawUrl: string): EpubAssetTarget | null {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > 4096) return null
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return null
  }
  if (
    parsed.protocol !== `${EPUB_ASSET_SCHEME}:` ||
    parsed.hostname !== EPUB_ASSET_HOST ||
    parsed.username || parsed.password || parsed.port || parsed.search || parsed.hash
  ) {
    return null
  }
  const rawPathname = parsed.pathname
  if (!rawPathname.startsWith('/')) return null
  const slash = rawPathname.indexOf('/', 1)
  if (slash <= 1) return null
  const bookId = rawPathname.slice(1, slash)
  const rawRelative = rawPathname.slice(slash + 1)
  if (!IMPORT_DIRECTORY_ID.test(bookId) || !rawRelative) return null
  try {
    const { path, fragment } = resolveEpubReference('', rawRelative)
    if (fragment || path === 'mimetype' || /^META-INF\//i.test(path)) return null
    return Object.freeze({ bookId, path })
  } catch {
    return null
  }
}

function emptyResponse(status: number): Response {
  return new Response(null, {
    status,
    headers: {
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'X-Content-Type-Options': 'nosniff',
    },
  })
}

export async function handleEpubAssetRequest(
  request: { readonly method: string; readonly url: string },
  loadAsset: (bookId: string, manifestPath: string) => Promise<EpubAssetData | null>,
): Promise<Response> {
  if (request.method.toUpperCase() !== 'GET') return emptyResponse(405)
  const target = parseEpubAssetUrl(request.url)
  if (!target) return emptyResponse(403)
  let asset: EpubAssetData | null
  try {
    asset = await loadAsset(target.bookId, target.path)
  } catch (error) {
    if (error instanceof ImportError && error.code === 'PATH_NOT_ALLOWED') return emptyResponse(403)
    return emptyResponse(404)
  }
  if (!asset) return emptyResponse(404)
  if (!EPUB_RASTER_IMAGE_TYPES.has(asset.mediaType) || asset.bytes.byteLength === 0 || asset.bytes.byteLength > MAX_BOOK_BYTES) {
    return emptyResponse(403)
  }
  const payload = new Uint8Array(asset.bytes.byteLength)
  payload.set(asset.bytes)
  return new Response(payload, {
    status: 200,
    headers: {
      'Content-Type': asset.mediaType,
      'Content-Length': String(payload.byteLength),
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cache-Control': 'private, max-age=300',
    },
  })
}
