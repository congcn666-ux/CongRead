import { ImportError } from '../../services/import/errors'
import { safeEpubPath, type EpubArchive } from './archive'
import type { EpubPackage } from './package'

function reject(): never { throw new ImportError('PATH_NOT_ALLOWED') }

function decode(value: string) {
  try { return decodeURIComponent(value).normalize('NFC') } catch { return reject() }
}

/** Resolve only archive keys. The empty base represents the container root. */
export function resolveEpubReference(base: string, href: string) {
  if ((base && !safeEpubPath(base)) || !href || href.length > 4096 || href.trim() !== href ||
      /[\\\u0000-\u001f\u007f]/u.test(href)) reject()
  const hash = href.indexOf('#')
  const resource = hash < 0 ? href : href.slice(0, hash)
  const fragment = hash < 0 ? '' : decode(href.slice(hash + 1))
  if (/[\u0000-\u001f\u007f]/u.test(fragment)) reject()
  if (!resource && base) return { path: base, fragment }
  if (!resource || resource.startsWith('/') || resource.includes('?')) reject()
  const segments = base.split('/').slice(0, -1)
  for (const part of resource.split('/')) {
    if (!part) reject()
    if (part === '.') continue
    if (part === '..') {
      if (!segments.length) reject()
      segments.pop()
      continue
    }
    const decoded = decode(part)
    // Never reinterpret an encoded separator, dot segment or secondary escape.
    if (!safeEpubPath(decoded) || decoded.includes('/') || /%[a-f\d]{2}/i.test(decoded)) reject()
    segments.push(decoded)
  }
  const path = segments.join('/')
  if (!safeEpubPath(path)) reject()
  return { path, fragment }
}

export function epubResourceLookup(files: EpubArchive, book: EpubPackage) {
  const declared = new Map([...book.manifest.values()].map(item => [item.path, item]))
  return (base: string, href: string) => {
    if (!declared.has(base)) reject()
    const { path, fragment } = resolveEpubReference(base, href)
    const item = declared.get(path)
    if (!item || path === 'mimetype' || /^META-INF\//i.test(path) || path === book.packagePath) reject()
    const bytes = files.get(path)
    if (!bytes) throw new ImportError('FILE_NOT_FOUND')
    return { item, bytes, fragment }
  }
}
