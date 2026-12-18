import { nativeImage } from 'electron'
import { inspectCover } from './select'
import { prepareCover, type PreparedCover } from './store'

export function extractEpubCover(bytes: Buffer, mediaType: string): PreparedCover | null {
  const ext = mediaType === 'image/png' ? '.png'
    : mediaType === 'image/jpeg' ? '.jpg'
      : null
  if (!ext) return null
  try {
    const { width, height, mediaType: verified } = inspectCover(bytes, ext)
    const image = nativeImage.createFromBuffer(bytes)
    const size = image.getSize()
    if (image.isEmpty() || size.width !== width || size.height !== height) return null
    return prepareCover({ bytes, mediaType: verified, image })
  } catch {
    return null
  }
}
