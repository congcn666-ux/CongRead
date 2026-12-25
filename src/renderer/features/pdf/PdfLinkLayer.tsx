import { useEffect, useState } from 'react'
import { resolvePdfDestination } from '../../../shared/pdf/inspection'
import { useLocale } from '../../i18n'
import type { PdfDocumentLike, PdfPageRenderController, PdfViewportLike } from './renderer'

interface PageLink {
  pageIndex: number
  box: { left: string; top: string; width: string; height: string }
}

// PDF page rotations are multiples of 90°. Project opposite corners and clip to the crop box.
export function linkBox(rect: unknown, viewport: PdfViewportLike): PageLink['box'] | null {
  const { width, height, transform } = viewport
  if (!Array.isArray(rect) || rect.length !== 4 || !rect.every(Number.isFinite) ||
      !transform || transform.length !== 6 || !(width > 0 && height > 0)) return null
  const [a, b, c, d, e, f] = transform
  const x = (i: number) => Math.min(1, Math.max(0, (a * rect[i] + c * rect[i + 1] + e) / width))
  const y = (i: number) => Math.min(1, Math.max(0, (b * rect[i] + d * rect[i + 1] + f) / height))
  const left = Math.min(x(0), x(2)), top = Math.min(y(0), y(2))
  const w = Math.abs(x(0) - x(2)), h = Math.abs(y(0) - y(2))
  if (!(w > 0 && h > 0)) return null
  return { left: left * 100 + '%', top: top * 100 + '%', width: w * 100 + '%', height: h * 100 + '%' }
}

export function PdfLinkLayer<V extends PdfViewportLike>({ source, controller, pageIndex, onNavigate }: {
  source: PdfDocumentLike<V>
  controller: PdfPageRenderController<V>
  pageIndex: number
  onNavigate: (index: number) => void
}) {
  const locale = useLocale()
  const [links, setLinks] = useState<PageLink[]>([])
  useEffect(() => {
    let stale = false
    async function readLinks() {
      const result: PageLink[] = []
      if (!source.getDestination || !source.getPageIndex) return result
      const doc = {
        numPages: source.numPages,
        getDestination: source.getDestination.bind(source),
        getPageIndex: source.getPageIndex.bind(source),
      }
      const page = await controller.loadPage(pageIndex)
      if (stale || !page.getAnnotations) return result
      const viewport = page.getViewport({ scale: 1 })
      const annotations = await page.getAnnotations({ intent: 'display' })
      for (const item of annotations.slice(0, 512)) {
        if (stale) break
        if (!item || typeof item !== 'object' || !('subtype' in item) || item.subtype !== 'Link' ||
            !('rect' in item) || !('dest' in item) || 'action' in item || 'actions' in item ||
            'file' in item || 'attachment' in item) continue
        const box = linkBox(item.rect, viewport)
        if (!box) continue
        const target = await resolvePdfDestination(doc, item)
        if (target) result.push({ pageIndex: target.pageIndex, box })
      }
      return result
    }
    setLinks([])
    void readLinks().then(items => { if (!stale) setLinks(items) }).catch(() => {
      // An unreadable annotation must not prevent reading the underlying page.
    })
    return () => { stale = true }
  }, [source, controller, pageIndex])

  if (!links.length) return null
  return <div className="pdf-link-layer">
    {links.map((link, index) => (
      <button key={index} type="button" style={link.box}
        aria-label={locale === 'en' ? `Jump to page ${link.pageIndex + 1}` : `跳转到第 ${link.pageIndex + 1} 页`}
        onClick={() => onNavigate(link.pageIndex)} />
    ))}
  </div>
}
