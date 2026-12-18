/// <reference lib="es2024.string" />

import { createEpubLocator, isEpubLocator, LocatorValidationError, relocateTextQuote, type EpubLocator, type TextQuote } from '../../../shared/locator'
import { isSearchIdentifier } from '../../../shared/search'
import { ImportError } from '../../services/import/errors'
import type { Chapter, SearchDocument } from '../contracts'
import { formatEpubCfi, parseEpubCfi, spineRootCfi } from './cfi'
import type { EpubPackage } from './package'
import type { SanitizedChapter, SanitizedElement, SanitizedNode } from './sanitize'

const BLOCK_TAGS = new Set([
  'div', 'section', 'article', 'aside', 'header', 'footer', 'main', 'nav', 'figure', 'figcaption',
  'blockquote', 'pre', 'hr', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'address', 'details', 'summary',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'table', 'caption', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
])
const HEADING_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6'])
const HIDDEN_STYLE = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i
const QUOTE_CONTEXT = 24
const MAX_QUOTE_EXACT = 120

export interface EpubTextRun {
  readonly textStart: number
  readonly textEnd: number
  readonly elementSteps: readonly number[]
  readonly elementId: string | null
  readonly textStep: number
  /** Maps each UTF-16 offset in this visible run back to the character offset in the sanitized text node. */
  readonly rawOffsets: readonly number[]
  readonly rawLength: number
}

export interface EpubAnchorTarget {
  readonly id: string
  readonly elementSteps: readonly number[]
  readonly cfi: string
  readonly textOffset: number
  readonly excerpt: string
}

export interface EpubChapterIndex {
  readonly spineIndex: number
  readonly path: string
  readonly rootCfi: string
  readonly visibleText: string
  readonly firstHeading: string | null
  readonly runs: readonly EpubTextRun[]
  readonly idLocations: ReadonlyMap<string, EpubAnchorTarget>
  readonly elementNodes: ReadonlyMap<string, { readonly id: string | null; readonly textOffset: number }>
}

export interface EpubChapterNode extends Chapter<'epub'> {
  readonly parentId: string | null
  readonly fragment: string
}

export interface ResolvedEpubPosition {
  readonly locator: EpubLocator
  readonly spineIndex: number
  readonly textOffset: number
  readonly elementId: string | null
  readonly matchMode: 'exact' | 'id' | 'quote' | 'chapter-fallback'
}

function isHiddenElement(el: SanitizedElement): boolean {
  if (el.attrs['data-epub-missing-src'] !== undefined) return true
  return el.attrs.style !== undefined && HIDDEN_STYLE.test(el.attrs.style)
}

function safeSlice(text: string, rawStart: number, rawEnd: number): string {
  let start = Math.max(0, Math.min(text.length, rawStart))
  let end = Math.max(start, Math.min(text.length, rawEnd))
  if (start < end) {
    const first = text.charCodeAt(start)
    if (first >= 0xdc00 && first <= 0xdfff) start++
  }
  if (end > start && end < text.length) {
    const last = text.charCodeAt(end - 1)
    if (last >= 0xd800 && last <= 0xdbff) end--
  }
  return text.slice(start, end).toWellFormed()
}

function buildTextQuote(text: string, offset: number, length = 0): TextQuote | undefined {
  if (!text.length) return undefined
  let actualStart = Math.max(0, Math.min(text.length, offset))
  if (actualStart < text.length && text.charCodeAt(actualStart) >= 0xdc00 && text.charCodeAt(actualStart) <= 0xdfff) {
    actualStart--
  }
  let actualEnd = length > 0
    ? Math.min(text.length, actualStart + Math.min(length, MAX_QUOTE_EXACT))
    : Math.min(text.length, actualStart + 32)
  let exact = safeSlice(text, actualStart, actualEnd)
  if (!exact && actualStart > 0) {
    actualEnd = actualStart
    actualStart = Math.max(0, actualEnd - 32)
    if (actualStart < actualEnd && text.charCodeAt(actualStart) >= 0xdc00 && text.charCodeAt(actualStart) <= 0xdfff) {
      actualStart++
    }
    exact = safeSlice(text, actualStart, actualEnd)
  } else {
    actualEnd = actualStart + exact.length
  }
  if (!exact) return undefined
  const prefix = safeSlice(text, Math.max(0, actualStart - QUOTE_CONTEXT), actualStart)
  const suffix = safeSlice(text, actualEnd, Math.min(text.length, actualEnd + QUOTE_CONTEXT))
  return Object.freeze({
    exact,
    ...(prefix ? { prefix } : {}),
    ...(suffix ? { suffix } : {}),
  })
}

function stepsKey(steps: readonly number[]): string {
  return steps.join('/')
}

export function indexSanitizedChapter(chapter: SanitizedChapter): EpubChapterIndex {
  const parts: string[] = []
  let length = 0
  let pendingNewline = false
  let pendingSpace = false
  const runs: EpubTextRun[] = []
  const idLocations = new Map<string, EpubAnchorTarget>()
  const elementNodes = new Map<string, { readonly id: string | null; readonly textOffset: number }>()
  let firstHeading: string | null = null

  const emitSeparator = () => {
    if (length === 0) {
      pendingNewline = false
      pendingSpace = false
      return
    }
    if (pendingNewline) {
      parts.push('\n')
      length += 1
      pendingNewline = false
      pendingSpace = false
    } else if (pendingSpace) {
      parts.push(' ')
      length += 1
      pendingSpace = false
    }
  }

  const visitChildren = (
    nodes: readonly SanitizedNode[],
    elementSteps: readonly number[],
    elementId: string | null,
    preserveWhitespace: boolean,
  ) => {
    let elementCount = 0
    let textSegmentIndex = 1

    for (let idx = 0; idx < nodes.length; idx++) {
      const node = nodes[idx]
      if (typeof node === 'string') {
        let merged = node
        while (idx + 1 < nodes.length && typeof nodes[idx + 1] === 'string') {
          merged += nodes[++idx] as string
        }
        const wellFormed = merged.toWellFormed()
        const chars: string[] = []
        const rawOffsets: number[] = []

        if (preserveWhitespace) {
          for (let i = 0; i < wellFormed.length; i++) {
            chars.push(wellFormed[i])
            rawOffsets.push(i)
          }
        } else {
          let i = 0
          while (i < wellFormed.length) {
            if (/\s/u.test(wellFormed[i])) {
              const wsStart = i
              while (i < wellFormed.length && /\s/u.test(wellFormed[i])) i++
              if (chars.length > 0) {
                if (i < wellFormed.length) {
                  chars.push(' ')
                  rawOffsets.push(wsStart)
                } else {
                  pendingSpace = true
                }
              } else if (length > 0 && !pendingNewline) {
                pendingSpace = true
              }
            } else {
              chars.push(wellFormed[i])
              rawOffsets.push(i)
              i++
            }
          }
        }

        if (chars.length > 0) {
          emitSeparator()
          const segment = chars.join('')
          const textStart = length
          parts.push(segment)
          length += segment.length
          runs.push(Object.freeze({
            textStart,
            textEnd: length,
            elementSteps: Object.freeze([...elementSteps]),
            elementId,
            textStep: textSegmentIndex,
            rawOffsets: Object.freeze(rawOffsets),
            rawLength: wellFormed.length,
          }))
        }
        continue
      }

      elementCount++
      const childSteps = [...elementSteps, elementCount * 2]
      const childId = node.attrs['data-epub-id'] ?? null
      const hidden = isHiddenElement(node)
      const isBlock = BLOCK_TAGS.has(node.tag)

      if (isBlock && length > 0) {
        pendingNewline = true
        pendingSpace = false
      }

      const startOffset = length + (pendingNewline && length > 0 ? 1 : 0)
      elementNodes.set(stepsKey(childSteps), Object.freeze({ id: childId, textOffset: startOffset }))

      if (node.tag === 'br') {
        if (length > 0) {
          pendingNewline = true
          pendingSpace = false
        }
      } else if (!hidden) {
        const headingStart = !firstHeading && HEADING_TAGS.has(node.tag) ? parts.length : -1
        visitChildren(node.children, childSteps, childId, preserveWhitespace || node.tag === 'pre')
        if (headingStart >= 0) {
          const text = parts.slice(headingStart).join('').replace(/\s+/gu, ' ').trim()
          if (text) firstHeading = text.slice(0, 200)
        }
      }

      if (childId && !idLocations.has(childId)) {
        const actualOffset = Math.min(startOffset, length)
        idLocations.set(childId, Object.freeze({
          id: childId,
          elementSteps: Object.freeze(childSteps),
          cfi: formatEpubCfi({ spineIndex: chapter.spineIndex, elementSteps: childSteps, elementId: childId }),
          textOffset: actualOffset,
          excerpt: '',
        }))
      }

      if (isBlock && length > 0) {
        pendingNewline = true
        pendingSpace = false
      }

      textSegmentIndex = elementCount * 2 + 1
    }
  }

  visitChildren(chapter.nodes, [], null, false)
  const visibleText = parts.join('').toWellFormed()

  for (const [key, entry] of elementNodes) {
    if (entry.textOffset > visibleText.length) {
      elementNodes.set(key, Object.freeze({ ...entry, textOffset: visibleText.length }))
    }
  }

  const finalizedIds = new Map<string, EpubAnchorTarget>()
  for (const [id, entry] of idLocations) {
    const excerpt = safeSlice(visibleText, entry.textOffset, entry.textOffset + 80).replace(/\s+/gu, ' ').trim()
    finalizedIds.set(id, Object.freeze({ ...entry, excerpt }))
  }

  return Object.freeze({
    spineIndex: chapter.spineIndex,
    path: chapter.path,
    rootCfi: spineRootCfi(chapter.spineIndex),
    visibleText,
    firstHeading,
    runs: Object.freeze(runs),
    idLocations: finalizedIds,
    elementNodes,
  })
}

function findRunForOffset(runs: readonly EpubTextRun[], offset: number): EpubTextRun | null {
  if (!runs.length) return null
  let low = 0
  let high = runs.length - 1
  while (low <= high) {
    const mid = (low + high) >> 1
    const run = runs[mid]
    if (offset < run.textStart) high = mid - 1
    else if (offset >= run.textEnd) low = mid + 1
    else return run
  }
  return runs[Math.min(low, runs.length - 1)]
}

export function locatorForChapterOffset(chapter: EpubChapterIndex, offset: number, matchLength = 0): EpubLocator {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new LocatorValidationError('Invalid EPUB chapter offset')
  }
  const clamped = Math.min(offset, chapter.visibleText.length)
  const run = findRunForOffset(chapter.runs, clamped)
  if (!run) return Object.freeze(createEpubLocator(chapter.rootCfi, chapter.spineIndex))
  const localIndex = Math.max(0, Math.min(run.rawOffsets.length - 1, clamped - run.textStart))
  const charOffset = clamped >= run.textEnd ? run.rawLength : run.rawOffsets[localIndex]
  const cfi = formatEpubCfi({
    spineIndex: chapter.spineIndex,
    elementSteps: run.elementSteps,
    elementId: run.elementId,
    textStep: run.textStep,
    charOffset,
  })
  const quote = buildTextQuote(chapter.visibleText, clamped, matchLength)
  return Object.freeze(createEpubLocator(cfi, chapter.spineIndex, quote))
}

export function buildEpubSearchDocuments(
  bookId: string,
  chapters: readonly EpubChapterIndex[],
): readonly SearchDocument<'epub'>[] {
  if (!isSearchIdentifier(bookId)) throw new ImportError('INVALID_REQUEST')
  const documents: SearchDocument<'epub'>[] = []
  for (const chapter of chapters) {
    if (!chapter.visibleText.trim()) continue
    documents.push(Object.freeze({
      id: `${bookId}:spine:${chapter.spineIndex}`,
      bookId,
      text: chapter.visibleText,
      locator: Object.freeze(createEpubLocator(chapter.rootCfi, chapter.spineIndex)),
    }))
  }
  return Object.freeze(documents)
}

export function buildEpubNavigation(
  bookId: string,
  book: EpubPackage,
  chapters: readonly EpubChapterIndex[],
): readonly EpubChapterNode[] {
  if (!isSearchIdentifier(bookId)) throw new ImportError('INVALID_REQUEST')
  const bySpine = new Map<number, EpubChapterIndex>()
  for (const chapter of chapters) bySpine.set(chapter.spineIndex, chapter)

  const result: EpubChapterNode[] = []
  const stack: { readonly level: number; readonly id: string }[] = []

  for (const entry of book.navigation) {
    const chapter = bySpine.get(entry.spineIndex)
    if (!chapter) continue
    const id = `${bookId}:toc:${result.length}`
    while (stack.length && stack.at(-1)!.level >= entry.level) stack.pop()
    const parentId = stack.at(-1)?.id ?? null
    const anchor = entry.fragment ? chapter.idLocations.get(entry.fragment) : undefined
    const cfi = anchor?.cfi ?? chapter.rootCfi
    const quote = anchor?.excerpt ? Object.freeze({ exact: anchor.excerpt }) : buildTextQuote(chapter.visibleText, 0)
    const locator = Object.freeze(createEpubLocator(cfi, entry.spineIndex, quote))
    result.push(Object.freeze({
      id,
      parentId,
      title: entry.title.toWellFormed(),
      level: entry.level,
      order: result.length,
      fragment: entry.fragment,
      locator,
    }))
    stack.push({ level: entry.level, id })
  }

  if (result.length > 0) return Object.freeze(result)

  return Object.freeze(chapters.map((chapter, order) => Object.freeze({
    id: `${bookId}:toc:${order}`,
    parentId: null,
    title: chapter.firstHeading ?? `第 ${order + 1} 节`,
    level: 0,
    order,
    fragment: '',
    locator: Object.freeze(createEpubLocator(chapter.rootCfi, chapter.spineIndex, buildTextQuote(chapter.visibleText, 0))),
  })))
}

function relocateByQuote(
  chapters: readonly EpubChapterIndex[],
  preferredSpine: number,
  quote: TextQuote,
): ResolvedEpubPosition | null {
  const preferred = chapters[preferredSpine]
  if (preferred) {
    const local = relocateTextQuote(preferred.visibleText, quote, 2)
    if (local.status === 'found') {
      return Object.freeze({
        locator: locatorForChapterOffset(preferred, local.offset, quote.exact.length),
        spineIndex: preferred.spineIndex,
        textOffset: local.offset,
        elementId: null,
        matchMode: 'quote',
      })
    }
  }
  let match: { chapter: EpubChapterIndex; offset: number } | null = null
  for (const chapter of chapters) {
    if (chapter.spineIndex === preferredSpine) continue
    const found = relocateTextQuote(chapter.visibleText, quote, 2)
    if (found.status === 'ambiguous') return null
    if (found.status === 'found') {
      if (match) return null
      match = { chapter, offset: found.offset }
    }
  }
  if (!match) return null
  return Object.freeze({
    locator: locatorForChapterOffset(match.chapter, match.offset, quote.exact.length),
    spineIndex: match.chapter.spineIndex,
    textOffset: match.offset,
    elementId: null,
    matchMode: 'quote',
  })
}

export function locateEpubPosition(
  chapters: readonly EpubChapterIndex[],
  locator: EpubLocator,
): ResolvedEpubPosition {
  if (!isEpubLocator(locator)) throw new LocatorValidationError('Invalid EPUB locator')
  const parsed = parseEpubCfi(locator.cfi)
  if (parsed.spineIndex !== locator.spineIndex || locator.spineIndex >= chapters.length) {
    throw new LocatorValidationError('EPUB locator spine index out of bounds')
  }
  const chapter = chapters[locator.spineIndex]
  const quote = locator.quote === undefined ? undefined : Object.freeze({ ...locator.quote })

  if (parsed.elementSteps.length === 0 && parsed.textStep === null) {
    return Object.freeze({
      locator: Object.freeze(createEpubLocator(chapter.rootCfi, chapter.spineIndex, quote)),
      spineIndex: chapter.spineIndex,
      textOffset: 0,
      elementId: null,
      matchMode: 'exact',
    })
  }

  const key = stepsKey(parsed.elementSteps)
  if (parsed.textStep !== null) {
    const run = chapter.runs.find(item => stepsKey(item.elementSteps) === key && item.textStep === parsed.textStep)
    if (run && (!parsed.elementId || run.elementId === parsed.elementId)) {
      const targetRaw = parsed.charOffset ?? 0
      if (targetRaw <= run.rawLength) {
        let idx = run.rawOffsets.findIndex(raw => raw >= targetRaw)
        if (idx < 0) idx = run.rawOffsets.length - 1
        const textOffset = run.textStart + Math.max(0, idx)
        const canonical = formatEpubCfi({
          spineIndex: chapter.spineIndex,
          elementSteps: run.elementSteps,
          elementId: run.elementId,
          textStep: run.textStep,
          charOffset: targetRaw,
        })
        return Object.freeze({
          locator: Object.freeze(createEpubLocator(canonical, chapter.spineIndex, quote ?? buildTextQuote(chapter.visibleText, textOffset))),
          spineIndex: chapter.spineIndex,
          textOffset,
          elementId: run.elementId,
          matchMode: 'exact',
        })
      }
    }
  } else {
    const exactElement = chapter.elementNodes.get(key)
    if (exactElement && (!parsed.elementId || exactElement.id === parsed.elementId)) {
      const canonical = formatEpubCfi({
        spineIndex: chapter.spineIndex,
        elementSteps: parsed.elementSteps,
        elementId: exactElement.id,
      })
      return Object.freeze({
        locator: Object.freeze(createEpubLocator(canonical, chapter.spineIndex, quote ?? buildTextQuote(chapter.visibleText, exactElement.textOffset))),
        spineIndex: chapter.spineIndex,
        textOffset: exactElement.textOffset,
        elementId: exactElement.id,
        matchMode: 'exact',
      })
    }
  }

  if (parsed.elementId) {
    const anchor = chapter.idLocations.get(parsed.elementId)
    if (anchor) {
      return Object.freeze({
        locator: Object.freeze(createEpubLocator(anchor.cfi, chapter.spineIndex, quote ?? buildTextQuote(chapter.visibleText, anchor.textOffset))),
        spineIndex: chapter.spineIndex,
        textOffset: anchor.textOffset,
        elementId: anchor.id,
        matchMode: 'id',
      })
    }
  }

  if (quote) {
    const relocated = relocateByQuote(chapters, chapter.spineIndex, quote)
    if (relocated) return relocated
  }

  return Object.freeze({
    locator: Object.freeze(createEpubLocator(chapter.rootCfi, chapter.spineIndex, quote)),
    spineIndex: chapter.spineIndex,
    textOffset: 0,
    elementId: null,
    matchMode: 'chapter-fallback',
  })
}

export function resolveEpubLocator(chapters: readonly EpubChapterIndex[], locator: EpubLocator): EpubLocator {
  return locateEpubPosition(chapters, locator).locator
}
