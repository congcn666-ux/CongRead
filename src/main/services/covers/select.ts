import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import path from 'node:path'
import { dialog, nativeImage } from 'electron'
import { AppError } from '../errors'
import { inspectImportPath, normalizeImportPath } from '../import/source'

export const MAX_COVER_BYTES = 8 * 1024 * 1024
export const MAX_COVER_PIXELS = 8_000_000
const MAX_SIDE = 8192

function invalid(): never {
  throw new AppError('INVALID_REQUEST', '请选择有效的 PNG 或 JPEG 图片，最大 8 MiB、800 万像素，单边不超过 8192 像素。')
}

function dimensions(width: number, height: number) {
  if (!width || !height || width > MAX_SIDE || height > MAX_SIDE || width * height > MAX_COVER_PIXELS) invalid()
  return { width, height }
}

function jpegSize(bytes: Buffer) {
  if (bytes.readUInt16BE(0) !== 0xffd8 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) invalid()
  let offset = 2
  while (offset + 4 <= bytes.length) {
    if (bytes[offset++] !== 0xff) invalid()
    while (bytes[offset] === 0xff) offset++
    const marker = bytes[offset++]!
    if (offset + 2 > bytes.length) invalid()
    const length = bytes.readUInt16BE(offset)
    if (length < 2 || offset + length > bytes.length) invalid()
    if (marker === 0xc0 || marker === 0xc2) {
      if (length < 11 || bytes[offset + 2] !== 8) invalid()
      return dimensions(bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3))
    }
    if (marker !== 0xdb && marker !== 0xc4 && marker !== 0xdd && marker !== 0xfe &&
      (marker < 0xe0 || marker > 0xef)) invalid()
    offset += length
  }
  return invalid()
}

export function inspectCover(bytes: Buffer, extension: string) {
  if (bytes.length < 24 || bytes.length > MAX_COVER_BYTES) invalid()
  if (extension === '.jpg' || extension === '.jpeg') return { ...jpegSize(bytes), mediaType: 'image/jpeg' as const }
  if (extension !== '.png' || bytes.toString('hex', 0, 16) !== '89504e470d0a1a0a0000000d49484452') invalid()
  const size = dimensions(bytes.readUInt32BE(16), bytes.readUInt32BE(20))
  let data = false
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset)
    const type = bytes.toString('latin1', offset + 4, offset + 8)
    offset += length + 12
    if (offset > bytes.length || type === 'acTL' || (type === 'IHDR' && offset !== 33)) invalid()
    if (type === 'IDAT') data = true
    if (type === 'IEND') {
      if (!data || length || offset !== bytes.length) invalid()
      return { ...size, mediaType: 'image/png' as const }
    }
  }
  return invalid()
}

async function readBounded(file: string) {
  const { canonical, stats } = await inspectImportPath(normalizeImportPath(file), 'file')
  if (!stats.size || stats.size > MAX_COVER_BYTES) invalid()
  const handle = await open(canonical, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const current = await handle.stat()
    if (current.dev !== stats.dev || current.ino !== stats.ino || current.size !== stats.size) invalid()
    const bytes = Buffer.alloc(stats.size)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset)
      if (!bytesRead) invalid()
      offset += bytesRead
    }
    return bytes
  } finally { await handle.close() }
}

export async function selectCover(locale: 'zh-CN' | 'en' = 'zh-CN') {
  const { canceled, filePaths } = await dialog.showOpenDialog({
    title: locale === 'en' ? 'Choose Local Cover' : '选择本地封面', properties: ['openFile', 'dontAddToRecent'],
    filters: [{ name: locale === 'en' ? 'PNG or JPEG' : 'PNG 或 JPEG', extensions: ['png', 'jpg', 'jpeg'] }],
  })
  const file = filePaths[0]
  if (canceled || !file) return null
  const bytes = await readBounded(file)
  const { width, height, mediaType } = inspectCover(bytes, path.extname(file).toLowerCase())
  const image = nativeImage.createFromBuffer(bytes)
  const size = image.getSize()
  if (image.isEmpty() || size.width !== width || size.height !== height) invalid()
  return { bytes, mediaType, image }
}
