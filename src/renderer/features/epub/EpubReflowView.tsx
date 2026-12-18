import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
} from 'react'
import type { EpubRenderPayload, EpubRenderedChapter } from '../../../shared/epub'
import { createEpubLocator, type EpubLocator } from '../../../shared/locator'
import type { ReaderTypography } from '../../../shared/reader-typography'
import { buildSafeEpubFragment } from './safe-dom'
import './epub-view.css'

export interface EpubReflowHandle {
  scrollToSpine(spineIndex: number, fragment?: string): boolean
  scrollToLocator(locator: EpubLocator): boolean
  getCurrentLocator(): EpubLocator
}

export interface EpubReflowViewProps {
  readonly payload: EpubRenderPayload
  readonly typography: ReaderTypography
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

const SAFE_CSS_GUARD = /(?:url\s*\(|@import|@font-face|expression\s*\(|<\/style)/i

function resolveCfiElement(chapterEl: HTMLElement, cfi: string): HTMLElement | null {
  const idMatch = cfi.match(/\[((?:[^\]^]|\^.)+)\](?:\/\d+(?::\d+)?)?\)$/)
  if (idMatch) {
    const id = idMatch[1]!.replace(/\^(.)/g, '$1')
    const byId = chapterEl.querySelector<HTMLElement>(`[data-epub-id="${cssAttrEscape(id)}"]`)
    if (byId) return byId
  }
  const pathMatch = cfi.match(/!\/4((?:\/\d+(?:\[(?:[^\]^]|\^.)+\])?)+)(?::\d+)?\)$/)
  if (!pathMatch) return null
  let current: Element = chapterEl
  for (const stepMatch of pathMatch[1]!.matchAll(/\/(\d+)/g)) {
    const step = Number.parseInt(stepMatch[1]!, 10)
    if (step % 2 !== 0) break
    const next = current.children[step / 2 - 1]
    if (!next) break
    current = next
  }
  return current instanceof HTMLElement ? current : null
}

const EpubChapterBlock = memo(function EpubChapterBlock({
  chapter,
  registerRef,
}: {
  readonly chapter: EpubRenderedChapter
  readonly registerRef: (spineIndex: number, element: HTMLElement | null) => void
}) {
  const hostRef = useRef<HTMLElement | null>(null)

  const assignRef = useCallback((element: HTMLElement | null) => {
    hostRef.current = element
    registerRef(chapter.spineIndex, element)
  }, [chapter.spineIndex, registerRef])

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const fragment = buildSafeEpubFragment(chapter.html, host.ownerDocument)
    host.replaceChildren(fragment)
    for (const placeholder of host.querySelectorAll<HTMLElement>('[data-epub-missing-src]')) {
      if (!placeholder.textContent?.trim()) {
        placeholder.textContent = '图片资源缺失'
      }
      placeholder.setAttribute('role', 'img')
      placeholder.setAttribute('aria-label', placeholder.textContent)
    }
    return () => {
      host.replaceChildren()
    }
  }, [chapter.html])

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
  { payload, typography, onNavigateInternal, onVisibleLocatorChange },
  ref,
) {
  const rootRef = useRef<HTMLDivElement>(null)
  const chapterRefs = useRef(new Map<number, HTMLElement>())
  const [noticeDismissed, setNoticeDismissed] = useState(false)

  useEffect(() => {
    setNoticeDismissed(false)
  }, [payload.bookId])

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

  const getCurrentLocator = useCallback((): EpubLocator => {
    const first = payload.chapters[0]
    if (!first) return createEpubLocator('epubcfi(/6/2!/4)', 0)
    const root = rootRef.current
    const topEdge = root?.parentElement?.getBoundingClientRect?.().top ?? 0
    let activeChapter = first
    for (const chapter of payload.chapters) {
      const node = chapterRefs.current.get(chapter.spineIndex)
      if (!node) continue
      const rect = node.getBoundingClientRect()
      if (rect.bottom > topEdge + 1) {
        activeChapter = chapter
        break
      }
      activeChapter = chapter
    }
    return createEpubLocator(activeChapter.rootCfi, activeChapter.spineIndex)
  }, [payload.chapters])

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
      onVisibleLocatorChange(createEpubLocator(chapter.rootCfi, spineIndex), percentage)
    }
    return true
  }, [onVisibleLocatorChange, payload.chapters])

  const scrollToLocator = useCallback((locator: EpubLocator): boolean => {
    const chapterEl = chapterRefs.current.get(locator.spineIndex)
    if (!chapterEl) return false
    const target = resolveCfiElement(chapterEl, locator.cfi) ?? chapterEl
    target.scrollIntoView?.({ block: 'start' })
    const chapter = payload.chapters.find(item => item.spineIndex === locator.spineIndex)
    if (chapter && onVisibleLocatorChange) {
      const total = Math.max(1, payload.chapters.length)
      const percentage = Math.round((locator.spineIndex / total) * 10_000) / 100
      onVisibleLocatorChange(locator, percentage)
    }
    return true
  }, [onVisibleLocatorChange, payload.chapters])

  useImperativeHandle(ref, () => ({
    scrollToSpine,
    scrollToLocator,
    getCurrentLocator,
  }), [getCurrentLocator, scrollToLocator, scrollToSpine])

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

  return (
    <div
      ref={rootRef}
      className="epub-reflow-shell"
      data-testid="epub-reflow-view"
      data-epub-book-id={payload.bookId}
      style={style}
      onClick={handleClick}
    >
      {combinedCss ? <style data-epub-scoped-css="true">{combinedCss}</style> : null}
      {payload.missingResources.length > 0 && !noticeDismissed ? (
        <div className="epub-resource-notice" role="status">
          <span>本书有 {payload.missingResources.length} 项插图或样式资源缺失，其余正文可继续阅读。</span>
          <button type="button" onClick={() => setNoticeDismissed(true)}>知道了</button>
        </div>
      ) : null}
      {payload.chapters.map(chapter => (
        <EpubChapterBlock
          key={chapter.spineIndex}
          chapter={chapter}
          registerRef={registerChapterRef}
        />
      ))}
    </div>
  )
})
