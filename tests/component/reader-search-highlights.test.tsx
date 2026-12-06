import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Book, BookContent } from '../../src/shared/models'
import { splitTextIntoBlocks } from '../../src/shared/text'
import type { SearchHighlightPage } from '../../src/renderer/features/search/search-highlight-ranges'
import { useReaderSearchHighlights } from '../../src/renderer/features/search/useReaderSearchHighlights'

const matchName = 'congread-search-match'
const currentName = 'congread-search-current'
const bookId = 'book-a'
const contentHash = 'hash-a'
const rect = (left: number, top: number, right: number, bottom: number) => new DOMRect(left, top, right - left, bottom - top)
const originalClientRects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects')

class MockHighlight extends Set<AbstractRange> {
  priority = 0
}

let registry: Map<string, MockHighlight>
let frames: Map<number, FrameRequestCallback>
let notifyResize: () => void
let fixtureScroll: HTMLDivElement | undefined

beforeEach(() => {
  registry = new Map()
  frames = new Map()
  let frameId = 0
  vi.stubGlobal('CSS', { highlights: registry })
  vi.stubGlobal('Highlight', MockHighlight)
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(++frameId, callback)
    return frameId
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { notifyResize = callback }
    observe() {}
    disconnect() {}
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  if (originalClientRects) Object.defineProperty(Range.prototype, 'getClientRects', originalClientRects)
  else Reflect.deleteProperty(Range.prototype, 'getClientRects')
  fixtureScroll?.remove()
  fixtureScroll = undefined
})

function flushFrames() {
  act(() => {
    for (const [id, run] of [...frames]) {
      frames.delete(id)
      run(0)
    }
  })
}

function fixture(text: string) {
  const blocks = splitTextIntoBlocks(text)
  const content = { book: { id: bookId, contentHash } as Book, text } as BookContent
  const scroll = document.createElement('div')
  fixtureScroll = scroll
  const scrollRef = { current: scroll }
  Object.defineProperties(scroll, {
    clientLeft: { value: 5 }, clientTop: { value: 10 },
    clientWidth: { value: 250 }, clientHeight: { value: 100 },
  })
  vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(rect(0, 0, 270, 120))
  const paragraphs = blocks.map((block, index) => {
    const paragraph = document.createElement('p')
    paragraph.className = 'text-block'
    paragraph.dataset.index = String(index)
    paragraph.textContent = block.text
    scroll.append(paragraph)
    return paragraph
  })
  const boxes = paragraphs.map((paragraph) => vi.spyOn(paragraph, 'getBoundingClientRect').mockReturnValue(rect(10, 15, 200, 40)))
  document.body.append(scroll)
  const subject = renderHook(({ book }) => useReaderSearchHighlights(scrollRef, book, blocks), { initialProps: { book: content } })
  return { ...subject, scroll, paragraphs, boxes, content }
}

function target(current: SearchHighlightPage['current'] = null, keyword = 'k'): SearchHighlightPage {
  return { page: Symbol(), bookId, contentHash, snapshotId: 'snapshot-a', keyword, current }
}

function painted(name: string) {
  return [...(registry.get(name) ?? [])].map((range) => [range.startContainer, range.startOffset, range.endOffset])
}

describe('阅读正文的搜索高亮绘制', () => {
  it('只绘制实际视口内的命中，部分可见长段先按行验证并保留原 Text 和选区', () => {
    const { result, paragraphs: [first, partial, overscan, wrong], boxes } = fixture('KKk k\nk k k\nk\nk')
    boxes[1].mockReturnValue(rect(10, 90, 200, 165))
    boxes[2].mockReturnValue(rect(10, 110, 200, 160))
    wrong.firstChild!.nodeValue = 'K'
    const measure = vi.fn(function (this: Range) {
      // Only the first K in the partial paragraph occupies a nonempty rectangle in the viewport.
      if (this.startOffset === 0) return [rect(20, 100, 30, 108)]
      if (this.startOffset === 2) return [rect(20, 116, 30, 125)]
      return [rect(20, 104, 20, 109)]
    })
    Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: measure })
    const firstText = first.firstChild!
    const partialText = partial.firstChild!
    const selection = window.getSelection()!
    selection.setBaseAndExtent(firstText, 1, firstText, 3)

    act(() => result.current.publish(Symbol(), target({ offset: 2, length: 1 })))
    flushFrames()
    expect(registry.get(currentName)?.priority).toBeGreaterThan(registry.get(matchName)!.priority)
    expect(painted(matchName)).toEqual([[firstText, 0, 1], [firstText, 4, 5], [partialText, 0, 1]])
    expect(painted(currentName)).toEqual([[firstText, 2, 3]])
    expect(measure).toHaveBeenCalledTimes(3)
    expect(measure.mock.contexts[0]).toBeInstanceOf(Range)
    expect(new Set(measure.mock.contexts).size).toBe(1)
    expect(overscan.textContent).toBe('k\n')
    expect(first.childNodes).toHaveLength(1)
    expect(first.firstChild).toBe(firstText)
    expect(partial.firstChild).toBe(partialText)
    expect(selection.anchorNode).toBe(firstText)
    expect(selection.focusNode).toBe(firstText)
    expect(selection.toString()).toBe('Kk')
  })

  it('滚动和尺寸变化合并为一帧，绘制新的可见段并移除旧参照', () => {
    const { result, scroll, paragraphs, boxes } = fixture('k\nK')
    boxes[1].mockReturnValue(rect(10, 130, 200, 170))
    act(() => result.current.publish(Symbol(), target()))
    flushFrames()
    expect(painted(matchName)).toEqual([[paragraphs[0].firstChild, 0, 1]])

    boxes[0].mockReturnValue(rect(10, -50, 200, 10))
    boxes[1].mockReturnValue(rect(10, 40, 200, 90))
    act(() => {
      scroll.dispatchEvent(new Event('scroll'))
      scroll.dispatchEvent(new Event('scroll'))
      notifyResize()
      result.current.schedule()
    })
    expect(frames.size).toBe(1)
    flushFrames()
    expect(painted(matchName)).toEqual([[paragraphs[1].firstChild, 0, 1]])
  })

  it('快速同词重开时旧 owner 和已取消帧不能回写或清除新高亮', () => {
    const { result } = fixture('k K')
    const firstOwner = Symbol()
    const secondOwner = Symbol()
    const firstPage = target()
    act(() => result.current.publish(firstOwner, firstPage))
    const stale = [...frames.values()][0]
    act(() => {
      result.current.publish(firstOwner, null)
      result.current.publish(secondOwner, target({ offset: 2, length: 1 }))
      result.current.publish(firstOwner, null)
      stale(0)
    })
    expect(registry.size).toBe(0)
    flushFrames()
    expect(registry.get(currentName)).toHaveProperty('size', 1)
    const current = registry.get(currentName)
    act(() => result.current.publish(firstOwner, null))
    expect(registry.get(currentName)).toBe(current)
  })

  it('切书或离开立即清理自身条目并拒绝旧正文发布，保留其他高亮', () => {
    const { result, content, rerender, unmount } = fixture('k K')
    const firstOwner = Symbol()
    const foreign = new MockHighlight()
    const replacement = new MockHighlight()
    registry.set('foreign', foreign)
    act(() => result.current.publish(firstOwner, target({ offset: 0, length: 1 })))
    flushFrames()
    registry.set(matchName, replacement)

    rerender({ book: { ...content, book: { ...content.book, id: 'book-b' } } })
    expect(registry.get(matchName)).toBe(replacement)
    expect(registry.has(currentName)).toBe(false)
    expect(registry.get('foreign')).toBe(foreign)
    act(() => result.current.publish(firstOwner, target()))
    expect(frames.size).toBe(0)

    const secondOwner = Symbol()
    act(() => result.current.publish(secondOwner, { ...target(), bookId: 'book-b', contentHash: 'outdated' }))
    expect(frames.size).toBe(0)
    act(() => result.current.publish(secondOwner, { ...target(), bookId: 'book-b' }))
    flushFrames()
    expect(registry.get(matchName)).not.toBe(replacement)
    act(() => result.current.stop())
    expect(registry.has(matchName)).toBe(false)
    act(() => result.current.publish(secondOwner, { ...target(), bookId: 'book-b' }))
    expect(frames.size).toBe(0)
    unmount()
    expect([...registry.values()]).toEqual([foreign])
  })

  it('缺少 CSS 高亮能力时跳过绘制', () => {
    const { result, boxes } = fixture('k')
    vi.stubGlobal('Highlight', undefined)
    act(() => result.current.publish(Symbol(), target()))
    expect(frames.size).toBe(0)
    expect(boxes[0]).not.toHaveBeenCalled()
    expect(registry.size).toBe(0)
  })
})
