import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
} from 'react'
import type { EpubRenderPayload, EpubRenderedChapter } from '../../../shared/epub'
import { useLocale, useTr } from '../../i18n'
import type { AnnotationRecord } from '../../../shared/ipc/contracts'
import { createEpubLocator, type EpubLocator } from '../../../shared/locator'
import type { ReaderTypography } from '../../../shared/reader-typography'
import { buildSafeEpubFragment } from './safe-dom'
import './epub-view.css'

export interface EpubVisiblePosition {
  readonly locator: EpubLocator
  readonly percentage: number
  readonly spineIndex: number
  readonly quote: string | null
}

export interface EpubReflowHandle {
  scrollToSpine(spineIndex: number, fragment?: string): boolean
  scrollToLocator(locator: EpubLocator): boolean
  scrollToSearchHit(spineIndex: number, keyword: string, matchOffset?: number): boolean
  getCurrentLocator(): EpubLocator
  getVisiblePosition(): EpubVisiblePosition
}

export interface EpubReflowViewProps {
  readonly payload: EpubRenderPayload
  readonly typography: ReaderTypography
  readonly marks?: readonly AnnotationRecord[]
  readonly onNavigateInternal?: (spineIndex: number, fragment: string) => void
  readonly onVisibleLocatorChange?: (locator: EpubLocator, percentage: number) => void
}

function quoteFontFamily(fontFamily: string): string {
  const escaped = fontFamily.replace(/["\\\u0000-\u001f\u007f]/g, ch => `\\${ch.charCodeAt(0).toString(16)} `)
  return `"${escaped}"`
}

function cssAttrEscape(value: string): string {
  return value.replace(/["\\]/g, ch => `\\${ch}`)
}

function escapeCfiId(value: string): string {
  return value.replace(/[\[\](),;=^]/g, ch => `^${ch}`)
}

const SAFE_CSS_GUARD = /(?:url\s*\(|@import|@font-face|expression\s*\(|<\/style)/i

export function buildEpubCfiForElement(chapterEl: HTMLElement, spineIndex: number, target: Element): string {
  const steps: number[] = []
  let current: Element | null = target
  while (current && current !== chapterEl) {
    const parent: Element | null = current.parentElement
    if (!parent) break
    const index = Array.from(parent.children).indexOf(current)
    if (index < 0) break
    steps.unshift((index + 1) * 2)
    current = parent
  }
  const id = target.getAttribute('data-epub-id')
  const stepPath = steps.map(step => `/${step}`).join('')
  const assertion = id ? `[${escapeCfiId(id)}]` : ''
  return `epubcfi(/6/${(spineIndex + 1) * 2}!/4${stepPath}${assertion})`
}

export function buildEpubCfiForDomPoint(
  chapterEl: HTMLElement,
  spineIndex: number,
  container: Node,
  offset: number,
): string | null {
  if (!chapterEl.contains(container)) return null
  if (container.nodeType === Node.ELEMENT_NODE) {
    return buildEpubCfiForElement(chapterEl, spineIndex, container as Element)
  }
  if (container.nodeType !== Node.TEXT_NODE) return null
  const parent = container.parentElement
  if (!parent || !chapterEl.contains(parent)) return null
  let elementIndex = 0
  let charOffset = 0
  let found = false
  for (const child of Array.from(parent.childNodes)) {
    if (child === container) {
      charOffset += Math.max(0, Math.min((child.textContent ?? '').length, offset))
      found = true
      break
    }
    if (child.nodeType === Node.ELEMENT_NODE) {
      elementIndex++
      charOffset = 0
    } else if (child.nodeType === Node.TEXT_NODE) {
      charOffset += (child.textContent ?? '').length
    }
  }
  if (!found) return null
  const base = buildEpubCfiForElement(chapterEl, spineIndex, parent).slice(0, -1)
  return `${base}/${elementIndex * 2 + 1}:${charOffset})`
}

function resolveCfiElement(chapterEl: HTMLElement, cfi: string): HTMLElement | null {
  const idMatch = cfi.match(/\[((?:[^\]^]|\^.)+)\](?:\/\d+(?::\d+)?)?\)$/)
  if (idMatch) {
    const id = idMatch[1]!.replace(/\^(.)/g, '$1')
    return chapterEl.querySelector<HTMLElement>(`[data-epub-id="${cssAttrEscape(id)}"]`)
  }
  const pathMatch = cfi.match(/!\/4((?:\/\d+(?:\[(?:[^\]^]|\^.)+\])?)+)(?::\d+)?\)$/)
  if (!pathMatch) return null
  let current: Element = chapterEl
  for (const stepMatch of pathMatch[1]!.matchAll(/\/(\d+)/g)) {
    const step = Number.parseInt(stepMatch[1]!, 10)
    if (step % 2 !== 0) break
    const next = current.children[step / 2 - 1]
    if (!next) return null
    current = next
  }
  return current instanceof HTMLElement ? current : null
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/gu, ' ').trim()
}

function collectTextNodes(root: HTMLElement): Text[] {
  const doc = root.ownerDocument
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const nodes: Text[] = []
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node instanceof Text && node.data.length > 0) nodes.push(node)
  }
  return nodes
}

// An element CFI alone loses the page inside a paragraph spanning many screens.
function firstVisiblePoint(root: HTMLElement, edge: number) {
  const range = root.ownerDocument.createRange()
  if (!range.getBoundingClientRect) return null
  for (const node of collectTextNodes(root)) {
    range.selectNodeContents(node)
    if (range.getBoundingClientRect().bottom <= edge + 1) continue
    let low = 0
    let high = node.length
    while (low < high) {
      const mid = (low + high) >>> 1
      range.setStart(node, mid)
      range.setEnd(node, mid + 1)
      if (range.getBoundingClientRect().bottom <= edge + 1) low = mid + 1
      else high = mid
    }
    if (low < node.length) return { node, offset: low }
  }
  return null
}

function resolveTextPoint(parent: HTMLElement, cfi: string) {
  const match = cfi.match(/\/(\d+):(\d+)\)$/)
  if (!match || Number(match[1]) % 2 !== 1) return null
  let step = 1
  let offset = Number(match[2])
  for (const node of Array.from(parent.childNodes)) {
    if (node instanceof Element) step += 2
    if (!(node instanceof Text) || step !== Number(match[1])) continue
    if (offset < node.length) {
      const range = parent.ownerDocument.createRange()
      range.setStart(node, offset)
      range.setEnd(node, offset + 1)
      return range
    }
    offset -= node.length
  }
  return null
}

function alignTextRange(chapter: HTMLElement, range: Range | null) {
  const scroll = chapter.closest<HTMLElement>('.reader-scroll')
  const rect = range?.getBoundingClientRect?.()
  if (!scroll || !rect?.height) return false
  scroll.scrollTop += rect.top - scroll.getBoundingClientRect().top
  return true
}

function findTextRange(
  chapterEl: HTMLElement,
  needle: string,
  options: { readonly caseInsensitive?: boolean; readonly nearOffset?: number } = {},
): Range | null {
  if (!needle) return null
  const nodes = collectTextNodes(chapterEl)
  if (!nodes.length) return null
  let full = ''
  const starts: number[] = []
  for (const node of nodes) {
    starts.push(full.length)
    full += node.data
  }
  const fold = (value: string) => options.caseInsensitive ? value.replace(/[A-Z]/g, ch => ch.toLowerCase()) : value
  const hay = fold(full)
  const target = fold(needle)
  let matchIndex = -1
  if (options.nearOffset !== undefined) {
    let bestDistance = Infinity
    let from = 0
    while (from <= hay.length - target.length) {
      const idx = hay.indexOf(target, from)
      if (idx < 0) break
      const distance = Math.abs(idx - options.nearOffset)
      if (distance < bestDistance) {
        bestDistance = distance
        matchIndex = idx
      }
      from = idx + 1
    }
  } else {
    matchIndex = hay.indexOf(target)
  }
  if (matchIndex < 0) return null
  const matchEnd = matchIndex + target.length

  const locate = (globalOffset: number) => {
    let low = 0
    let high = starts.length - 1
    while (low <= high) {
      const mid = (low + high) >> 1
      const start = starts[mid]!
      const end = start + nodes[mid]!.data.length
      if (globalOffset < start) high = mid - 1
      else if (globalOffset > end) low = mid + 1
      else return { node: nodes[mid]!, offset: globalOffset - start }
    }
    const last = nodes.length - 1
    return { node: nodes[last]!, offset: nodes[last]!.data.length }
  }

  const startPos = locate(matchIndex)
  const endPos = locate(matchEnd)
  const range = chapterEl.ownerDocument.createRange()
  range.setStart(startPos.node, startPos.offset)
  range.setEnd(endPos.node, endPos.offset)
  return range
}

const EpubChapterBlock = memo(function EpubChapterBlock({
  bookId,
  chapter,
  registerRef,
  onImageError,
}: {
  readonly bookId: string
  readonly chapter: EpubRenderedChapter
  readonly registerRef: (spineIndex: number, element: HTMLElement | null) => void
  readonly onImageError: (resourcePath: string) => void
}) {
  const locale = useLocale()
  const missingImageText = locale === 'en' ? 'Image missing' : '图片资源缺失'
  const hostRef = useRef<HTMLElement | null>(null)

  const assignRef = useCallback((element: HTMLElement | null) => {
    hostRef.current = element
    registerRef(chapter.spineIndex, element)
  }, [chapter.spineIndex, registerRef])

  useLayoutEffect(() => {
    const host = hostRef.current
    if (!host) return
    const doc = host.ownerDocument
    const fragment = buildSafeEpubFragment(chapter.html, doc, bookId)
    host.replaceChildren(fragment)
    for (const placeholder of host.querySelectorAll<HTMLElement>('[data-epub-missing-src]')) {
      if (!placeholder.textContent?.trim()) {
        placeholder.textContent = missingImageText
      }
      placeholder.setAttribute('role', 'img')
      placeholder.setAttribute('aria-label', placeholder.textContent)
    }
    const cleanups: Array<() => void> = []
    for (const img of host.querySelectorAll<HTMLImageElement>('img')) {
      const resourcePath = img.getAttribute('data-epub-src') || img.getAttribute('src') || `spine-${chapter.spineIndex}-img`
      const handleError = () => {
        const placeholder = doc.createElement('span')
        placeholder.className = 'epub-missing-image'
        placeholder.setAttribute('data-epub-missing-src', resourcePath)
        const label = img.alt.trim() || missingImageText
        placeholder.textContent = label
        placeholder.setAttribute('role', 'img')
        placeholder.setAttribute('aria-label', label)
        img.replaceWith(placeholder)
        onImageError(resourcePath)
      }
      img.addEventListener('error', handleError, { once: true })
      cleanups.push(() => img.removeEventListener('error', handleError))
    }
    return () => {
      for (const cleanup of cleanups) cleanup()
      host.replaceChildren()
    }
  }, [bookId, chapter.html, chapter.spineIndex, missingImageText, onImageError])

  return (
    <section
      ref={assignRef}
      className="congread-epub-content"
      data-spine-index={chapter.spineIndex}
      lang={chapter.lang ?? undefined}
    />
  )
})

export const EpubReflowView = forwardRef<EpubReflowHandle, EpubReflowViewProps>(function EpubReflowView(
  { payload, typography, marks, onNavigateInternal, onVisibleLocatorChange },
  ref,
) {
  const locale = useLocale()
  const tr = useTr()
  const rootRef = useRef<HTMLDivElement>(null)
  const chapterRefs = useRef(new Map<number, HTMLElement>())
  const [noticeDismissed, setNoticeDismissed] = useState(false)
  const [runtimeMissing, setRuntimeMissing] = useState<readonly string[]>([])
  const [searchHitHighlight, setSearchHitHighlight] = useState<{ spineIndex: number; keyword: string; matchOffset?: number } | null>(null)

  useEffect(() => {
    setNoticeDismissed(false)
    setRuntimeMissing([])
    setSearchHitHighlight(null)
  }, [payload.bookId])

  const handleImageError = useCallback((resourcePath: string) => {
    setRuntimeMissing(prev => prev.includes(resourcePath) ? prev : [...prev, resourcePath])
  }, [])

  const totalMissingCount = useMemo(() => {
    const merged = new Set(payload.missingResources)
    for (const item of runtimeMissing) merged.add(item)
    return merged.size
  }, [payload.missingResources, runtimeMissing])

  const registerChapterRef = useCallback((spineIndex: number, element: HTMLElement | null) => {
    if (element) chapterRefs.current.set(spineIndex, element)
    else chapterRefs.current.delete(spineIndex)
  }, [])

  const combinedCss = useMemo(
    () => payload.chapters
      .map(chapter => chapter.css)
      .filter(css => css && !SAFE_CSS_GUARD.test(css))
      .join('\n'),
    [payload.chapters],
  )

  useLayoutEffect(() => {
    if (typeof CSS === 'undefined' || !('highlights' in CSS) || typeof Highlight === 'undefined') return
    const layers = { highlight: new Highlight(), underline: new Highlight(), note: new Highlight() }
    layers.highlight.priority = -3
    layers.underline.priority = -2
    layers.note.priority = -1
    for (const mark of marks ?? []) {
      if (mark.orphaned || mark.kind === 'bookmark' || mark.start.format !== 'epub' || !mark.quote) continue
      const chapterEl = chapterRefs.current.get(mark.start.spineIndex)
      if (!chapterEl) continue
      const range = findTextRange(chapterEl, mark.quote)
      if (range) layers[mark.kind].add(range)
    }
    for (const [kind, layer] of Object.entries(layers)) {
      if (layer.size) CSS.highlights.set(`congread-${kind}`, layer)
    }
    return () => {
      for (const [kind, layer] of Object.entries(layers)) {
        const key = `congread-${kind}`
        if (CSS.highlights.get(key) === layer) CSS.highlights.delete(key)
      }
    }
  }, [marks, payload])

  useLayoutEffect(() => {
    if (!searchHitHighlight || typeof CSS === 'undefined' || !('highlights' in CSS) || typeof Highlight === 'undefined') return
    const chapterEl = chapterRefs.current.get(searchHitHighlight.spineIndex)
    if (!chapterEl) return
    const range = findTextRange(chapterEl, searchHitHighlight.keyword, {
      caseInsensitive: true,
      nearOffset: searchHitHighlight.matchOffset,
    })
    if (!range) return
    const layer = new Highlight(range)
    layer.priority = 1
    CSS.highlights.set('congread-search-current', layer)
    return () => {
      if (CSS.highlights.get('congread-search-current') === layer) {
        CSS.highlights.delete('congread-search-current')
      }
    }
  }, [searchHitHighlight, payload])

  const getVisiblePosition = useCallback((): EpubVisiblePosition => {
    const first = payload.chapters[0]
    if (!first) {
      return { locator: createEpubLocator('epubcfi(/6/2!/4)', 0), percentage: 0, spineIndex: 0, quote: null }
    }
    const root = rootRef.current
    const scroll = root?.closest<HTMLElement>('.reader-scroll') ?? root?.parentElement ?? null
    const topEdge = scroll?.getBoundingClientRect?.().top ?? 0
    const scrollable = scroll ? Math.max(0, scroll.scrollHeight - scroll.clientHeight) : 0
    const scrollTop = scroll?.scrollTop ?? 0
    const percentage = scrollable > 0
      ? (scrollTop >= scrollable - 1 ? 100 : Math.min(100, Math.max(0, Math.round((scrollTop / scrollable) * 1000) / 10)))
      : 0

    let activeChapter = first
    let activeChapterEl: HTMLElement | null = chapterRefs.current.get(first.spineIndex) ?? null
    for (const chapter of payload.chapters) {
      const node = chapterRefs.current.get(chapter.spineIndex)
      if (!node) continue
      const rect = node.getBoundingClientRect()
      activeChapter = chapter
      activeChapterEl = node
      if (rect.bottom > topEdge + 1) break
    }

    let cfi = activeChapter.rootCfi
    let quoteText: string | null = null
    if (activeChapterEl) {
      for (const child of Array.from(activeChapterEl.children)) {
        const rect = child.getBoundingClientRect()
        if (rect.height > 0 && rect.bottom > topEdge + 1) {
          const point = rect.top < topEdge - 1 && child instanceof HTMLElement ? firstVisiblePoint(child, topEdge) : null
          cfi = (point && buildEpubCfiForDomPoint(activeChapterEl, activeChapter.spineIndex, point.node, point.offset))
            ?? buildEpubCfiForElement(activeChapterEl, activeChapter.spineIndex, child)
          const raw = (point ? point.node.data.slice(point.offset, point.offset + 160) : child.textContent ?? '').replace(/\s+/gu, ' ').trim()
          if (raw) quoteText = raw.slice(0, 80)
          break
        }
      }
    }
    if (!quoteText) {
      const fallback = activeChapter.visibleText.replace(/\s+/gu, ' ').trim().slice(0, 80)
      quoteText = fallback || null
    }
    const locator = createEpubLocator(
      cfi,
      activeChapter.spineIndex,
      quoteText ? { exact: quoteText.slice(0, 60) } : undefined,
    )
    return { locator, percentage, spineIndex: activeChapter.spineIndex, quote: quoteText }
  }, [payload.chapters])

  const getCurrentLocator = useCallback((): EpubLocator => getVisiblePosition().locator, [getVisiblePosition])

  const scrollToSpine = useCallback((spineIndex: number, fragment = ''): boolean => {
    const chapterEl = chapterRefs.current.get(spineIndex)
    if (!chapterEl) return false
    let target: HTMLElement = chapterEl
    if (fragment) {
      const anchored = chapterEl.querySelector<HTMLElement>(`[data-epub-id="${cssAttrEscape(fragment)}"]`)
      if (anchored) target = anchored
    }
    target.scrollIntoView?.({ block: 'start' })
    const chapter = payload.chapters.find(item => item.spineIndex === spineIndex)
    if (chapter && onVisibleLocatorChange) {
      const total = Math.max(1, payload.chapters.length)
      const percentage = Math.round((spineIndex / total) * 10_000) / 100
      const cfi = target === chapterEl ? chapter.rootCfi : buildEpubCfiForElement(chapterEl, spineIndex, target)
      onVisibleLocatorChange(createEpubLocator(cfi, spineIndex), percentage)
    }
    return true
  }, [onVisibleLocatorChange, payload.chapters])

  const scrollToLocator = useCallback((locator: EpubLocator): boolean => {
    const chapterEl = chapterRefs.current.get(locator.spineIndex)
    const chapter = payload.chapters.find(item => item.spineIndex === locator.spineIndex)
    if (!chapterEl || !chapter) return false

    const isRootCfi = locator.cfi === chapter.rootCfi
    const cfiElement = isRootCfi ? chapterEl : resolveCfiElement(chapterEl, locator.cfi)
    const hasTextStep = /\/\d+:\d+\)$/.test(locator.cfi)
    const cfiTextRange = cfiElement && hasTextStep ? resolveTextPoint(cfiElement, locator.cfi) : null
    const cfiValid = isRootCfi || (cfiElement !== null && (!hasTextStep || cfiTextRange !== null))

    let target: HTMLElement | null = cfiValid ? (cfiElement ?? chapterEl) : null
    let alignedRange: Range | null = cfiValid ? cfiTextRange : null

    const exactQuote = locator.quote?.exact
    if (exactQuote) {
      const normalizedNeedle = normalizeWhitespace(exactQuote)
      const targetText = target ? normalizeWhitespace(target.textContent ?? '') : ''
      const targetMatchesQuote = Boolean(normalizedNeedle) && targetText.includes(normalizedNeedle)
      if (!targetMatchesQuote) {
        const quoteRange = findTextRange(chapterEl, exactQuote)
        if (quoteRange) {
          const container = quoteRange.startContainer
          target = container instanceof HTMLElement ? container : container.parentElement
          alignedRange = quoteRange
        } else if (!cfiValid || !normalizeWhitespace(chapter.visibleText).includes(normalizedNeedle)) {
          return false
        }
      }
    } else if (!cfiValid) {
      return false
    }

    if (!alignedRange || !alignTextRange(chapterEl, alignedRange)) {
      (target ?? chapterEl).scrollIntoView?.({ block: 'start' })
    }
    if (onVisibleLocatorChange) {
      const total = Math.max(1, payload.chapters.length)
      const percentage = Math.round((locator.spineIndex / total) * 10_000) / 100
      onVisibleLocatorChange(locator, percentage)
    }
    return true
  }, [onVisibleLocatorChange, payload.chapters])

  const scrollToSearchHit = useCallback((spineIndex: number, keyword: string, matchOffset?: number): boolean => {
    const chapterEl = chapterRefs.current.get(spineIndex)
    if (!chapterEl) return false
    const range = findTextRange(chapterEl, keyword, { caseInsensitive: true, nearOffset: matchOffset })
    setSearchHitHighlight({ spineIndex, keyword, matchOffset })
    if (range) {
      const el = range.startContainer instanceof HTMLElement
        ? range.startContainer
        : range.startContainer.parentElement
      if (!alignTextRange(chapterEl, range)) el?.scrollIntoView?.({ block: 'center' })
      const cfi = buildEpubCfiForDomPoint(chapterEl, spineIndex, range.startContainer, range.startOffset)
        ?? payload.chapters.find(item => item.spineIndex === spineIndex)?.rootCfi
        ?? `epubcfi(/6/${(spineIndex + 1) * 2}!/4)`
      if (onVisibleLocatorChange) {
        const total = Math.max(1, payload.chapters.length)
        onVisibleLocatorChange(createEpubLocator(cfi, spineIndex, { exact: keyword.slice(0, 60) }), Math.round((spineIndex / total) * 10_000) / 100)
      }
      return true
    }
    return scrollToSpine(spineIndex)
  }, [onVisibleLocatorChange, payload.chapters, scrollToSpine])

  useImperativeHandle(ref, () => ({
    scrollToSpine,
    scrollToLocator,
    scrollToSearchHit,
    getCurrentLocator,
    getVisiblePosition,
  }), [getCurrentLocator, getVisiblePosition, scrollToLocator, scrollToSearchHit, scrollToSpine])

  const handleClick = useCallback((event: MouseEvent<HTMLDivElement>) => {
    const anchor = (event.target as Element | null)?.closest?.('a')
    if (!anchor) return
    event.preventDefault()
    const rawSpine = anchor.getAttribute('data-epub-spine')
    if (rawSpine === null || !/^\d+$/.test(rawSpine)) return
    const spineIndex = Number.parseInt(rawSpine, 10)
    const fragment = anchor.getAttribute('data-epub-fragment') ?? ''
    if (onNavigateInternal) onNavigateInternal(spineIndex, fragment)
    else scrollToSpine(spineIndex, fragment)
  }, [onNavigateInternal, scrollToSpine])

  const style = useMemo(() => ({
    '--epub-font-family': typography.fontFamily ? quoteFontFamily(typography.fontFamily) : 'inherit',
    '--epub-font-size': `${typography.fontSize}px`,
    '--epub-line-height': String(typography.lineHeight),
    '--epub-paragraph-spacing': String(typography.paragraphSpacing),
    '--epub-content-width': `${typography.contentWidth}px`,
    '--epub-text-align': typography.textAlign,
  }) as CSSProperties, [typography])

  const handleAuxClick = useCallback((event: MouseEvent<HTMLDivElement>) => {
    const anchor = (event.target as Element | null)?.closest?.('a')
    if (anchor) event.preventDefault()
  }, [])

  return (
    <div
      ref={rootRef}
      className="epub-reflow-shell"
      data-testid="epub-reflow-view"
      data-epub-book-id={payload.bookId}
      style={style}
      onClick={handleClick}
      onAuxClick={handleAuxClick}
    >
      {combinedCss ? <style data-epub-scoped-css="true">{combinedCss}</style> : null}
      {totalMissingCount > 0 && !noticeDismissed ? (
        <div className="epub-resource-notice" role="status">
          <span>{locale === 'en'
            ? `${totalMissingCount} embedded image or stylesheet resources are missing. You can keep reading the text.`
            : `本书有 ${totalMissingCount} 项插图或样式资源缺失，其余正文可继续阅读。`}</span>
          <button type="button" onClick={() => setNoticeDismissed(true)}>{tr('知道了', 'Dismiss')}</button>
        </div>
      ) : null}
      {payload.chapters.map(chapter => (
        <EpubChapterBlock
          key={chapter.spineIndex}
          bookId={payload.bookId}
          chapter={chapter}
          registerRef={registerChapterRef}
          onImageError={handleImageError}
        />
      ))}
    </div>
  )
})
