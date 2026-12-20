import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CongReadApi } from '../../src/shared/ipc-contract'
import type { Book } from '../../src/shared/models'
import { ReaderPage } from '../../src/renderer/pages/ReaderPage'
import { readerCommands } from '../../src/renderer/features/shortcuts/reader-commands'
import { useAppStore } from '../../src/renderer/stores/app-store'

const virtualizer = vi.hoisted(() => ({ scrollToIndex: vi.fn(), measure: vi.fn(), measureElement: vi.fn(),
  getVirtualItemForOffset: () => ({ index: 0, start: 0, end: 1000, key: 'first', size: 1000, lane: 0 }),
  getTotalSize: () => 2000, getVirtualItems: () => [{ index: 0, start: 0, end: 1000, key: 'first', size: 1000, lane: 0 }] }))
vi.mock('@tanstack/react-virtual', () => ({ useVirtualizer: () => virtualizer }))
const book: Book = { id: '11111111-1111-4111-8111-111111111111', title: '测试书', originalFileName: 'book.txt', originalPath: '',
  sourceEncoding: 'utf-8', contentHash: 'a'.repeat(64), contentLength: 4, importedAt: '2026-10-11T00:00:00.000Z', lastReadAt: null,
  progress: { anchorOffset: 0, percentage: 0, updatedAt: null } }
const originalSetFontSize = useAppStore.getState().setFontSize
let frames: Map<number, FrameRequestCallback>, nextFrame: number
beforeEach(() => {
  vi.clearAllMocks(); frames = new Map(); nextFrame = 0
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { const id = ++nextFrame; frames.set(id, callback); return id })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
  useAppStore.setState({ selectedBookId: book.id, fontSize: 20, error: null, books: [book],
    setFontSize: async (fontSize) => { useAppStore.setState({ fontSize }) } })
  window.congRead = { readBook: vi.fn().mockResolvedValue({ ok: true, value: { book, text: '原始正文' } }),
    onFullscreenChanged: () => () => undefined,
    updateProgress: vi.fn().mockResolvedValue({ ok: true, value: book }) } as unknown as CongReadApi
})
afterEach(() => { useAppStore.setState({ setFontSize: originalSetFontSize }); vi.restoreAllMocks(); vi.unstubAllGlobals() })
async function open() {
  render(<ReaderPage onOpenTheme={() => undefined} />)
  await screen.findByRole('heading', { name: book.title })
  // DOM presence alone does not mean React has flushed the passive restore effect.
  await waitFor(() => expect(frames.size).toBe(1))
  const reader = screen.getByTestId('reader-scroll')
  Object.defineProperties(reader, { scrollHeight: { configurable: true, value: 1000 }, clientHeight: { configurable: true, value: 200 },
    scrollTop: { configurable: true, writable: true, value: 0 } })
  return reader
}
async function flushFrames() {
  const callbacks = [...frames.values()]; frames.clear()
  await act(async () => { for (const callback of callbacks) callback(0) })
}
async function settleFrames() {
  for (let i = 0; frames.size && i < 20; ++i) await flushFrames()
  expect(frames.size).toBe(0)
}
function scroll(reader: HTMLElement) { reader.scrollTop = 400; fireEvent.scroll(reader) }
async function openExactPosition() {
  vi.mocked(window.congRead.readBook).mockResolvedValueOnce({ ok: true, value: {
    book: { ...book, progress: { ...book.progress, anchorOffset: 2, percentage: 50 } }, text: '　　原文',
  } })
  const reader = await open()
  await settleFrames()
  virtualizer.scrollToIndex.mockClear()
  return reader
}

async function openWrappedText() {
  const text = '甲🚀乙'.repeat(200)
  vi.mocked(window.congRead.readBook).mockResolvedValueOnce({ ok: true, value: {
    book: { ...book, contentLength: text.length }, text,
  } })
  const reader = await open()
  await settleFrames()
  virtualizer.scrollToIndex.mockClear()
  const layout = { unitsPerLine: 20, height: 20 }
  const createRange = document.createRange.bind(document)
  vi.spyOn(document, 'createRange').mockImplementation(() => {
    const range = createRange()
    range.getBoundingClientRect = () => {
      const y = Math.floor(range.startOffset / layout.unitsPerLine) * layout.height
      return new DOMRect(0, y - reader.scrollTop, 10, layout.height)
    }
    return range
  })
  reader.scrollTop = 201
  fireEvent.scroll(reader)
  return { reader, layout }
}

describe('正文键盘移动', () => {
  it('方向键按行或按页移动，翻页留一行，长按和边界都阻止原生滚动', async () => {
    const reader = await open()
    await settleFrames()
    for (const [key, top] of [
      ['ArrowUp', 0], ['ArrowDown', 36], ['ArrowRight', 200], ['ArrowLeft', 36],
      ['PageDown', 200], ['PageUp', 36], [' ', 200],
    ] as const) {
      expect(fireEvent.keyDown(reader, { key })).toBe(false)
      expect(reader.scrollTop).toBe(top)
    }
    expect(fireEvent.keyDown(reader, { key: ' ', shiftKey: true })).toBe(false)
    expect(reader.scrollTop).toBe(36)
    reader.scrollTop = 790
    expect(fireEvent.keyDown(reader, { key: 'PageDown', repeat: true })).toBe(false)
    expect(reader.scrollTop).toBe(800)
    expect(fireEvent.keyDown(reader, { key: 'ArrowDown', repeat: true })).toBe(false)
    expect(reader.scrollTop).toBe(800)
    Object.defineProperty(reader, 'scrollHeight', { value: 120 })
    fireEvent.keyDown(reader, { key: 'PageDown' })
    expect(reader.scrollTop).toBe(0)
  })

  it('刚进书可直接阅读，工具栏空格和组合键不移动正文', async () => {
    const reader = await open()
    await settleFrames()
    expect(fireEvent.keyDown(document.body, { key: 'ArrowDown' })).toBe(false)
    expect(fireEvent.keyDown(screen.getByRole('button', { name: '增大字号' }), { key: ' ' })).toBe(true)
    expect(fireEvent.keyDown(reader, { key: 'ArrowLeft', altKey: true })).toBe(true)
    expect(reader.scrollTop).toBe(36)
  })
})

describe('阅读操作快捷键', () => {
  it('Esc 先退全屏再退沉浸，长按或普通状态不重复操作', async () => {
    let report!: (value: boolean) => void
    window.congRead.onFullscreenChanged = fn => { report = fn; return () => undefined }
    const exit = vi.fn()
    window.congRead.exitFullscreen = exit
    const reader = await open()
    expect(fireEvent.keyDown(reader, { key: 'Escape' })).toBe(true)
    act(() => report(true))
    fireEvent.click(screen.getByRole('button', { name: '沉浸' }))
    expect(fireEvent.keyDown(reader, { key: 'Escape' })).toBe(false)
    expect(exit).toHaveBeenCalledOnce()
    act(() => report(false))
    fireEvent.keyDown(reader, { key: 'Escape', repeat: true })
    expect(screen.getByRole('button', { name: '退出沉浸，显示工具栏' })).toBeVisible()
    fireEvent.keyDown(reader, { key: 'Escape' })
    expect(screen.getByRole('button', { name: '沉浸' })).toHaveFocus()
    expect(exit).toHaveBeenCalledOnce()
  })

  it('只按窗口通知更新全屏，系统退出不唤回工具栏，离开阅读页取消订阅', async () => {
    let notify!: (value: boolean) => void
    const unsubscribe = vi.fn()
    window.congRead.onFullscreenChanged = callback => {
      notify = callback
      callback(true)
      return unsubscribe
    }
    const view = render(<ReaderPage onOpenTheme={() => undefined} />)
    const trigger = await screen.findByRole('button', { name: '沉浸' })
    const main = screen.getByRole('main')
    expect(main).toHaveAttribute('data-fullscreen', 'true')
    fireEvent.click(trigger)
    act(() => notify(false))
    expect(main).toHaveAttribute('data-fullscreen', 'false')
    expect(main).toHaveAttribute('data-immersive', 'true')
    view.unmount()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })

  it('沉浸与全屏独立，隐藏工具栏后仍能聚焦正文并唤回', async () => {
    const reader = await open()
    const fullscreen = vi.fn()
    window.congRead.toggleFullscreen = fullscreen
    const trigger = screen.getByRole('button', { name: '沉浸' })
    fireEvent.click(trigger)
    expect(reader).toHaveFocus()
    expect(trigger).not.toBeVisible()
    fireEvent.keyDown(reader, { key: 'i', ctrlKey: true, repeat: true })
    fireEvent.click(screen.getByRole('button', { name: '退出沉浸，显示工具栏' }))
    expect(trigger).toHaveFocus()
    fireEvent.keyDown(trigger, { key: 'i', ctrlKey: true })
    expect(reader).toHaveFocus()
    expect(fullscreen).not.toHaveBeenCalled()
  })

  it('反复进入和退出阅读页只保留一个按键监听，卸载后完全释放', async () => {
    const add = vi.spyOn(document, 'addEventListener')
    const remove = vi.spyOn(document, 'removeEventListener')
    const toggle = vi.fn()
    window.congRead.toggleFullscreen = toggle
    for (let visits = 1; visits <= 3; visits++) {
      const view = render(<ReaderPage onOpenTheme={() => undefined} />)
      await screen.findByRole('heading', { name: book.title })
      await settleFrames()
      fireEvent.keyDown(document.body, { key: 'F11' })
      expect(toggle).toHaveBeenCalledTimes(visits)
      view.unmount()
      expect(fireEvent.keyDown(document.body, { key: 'F11' })).toBe(true)
      expect(toggle).toHaveBeenCalledTimes(visits)
    }
    const registrations = add.mock.calls.filter(([type]) => type === 'keydown')
    expect(registrations).toHaveLength(3)
    expect(remove.mock.calls.filter(([type]) => type === 'keydown')).toEqual(registrations)
  })

  it('F1 与工具栏打开同一份说明，逐项展示注册表的名称及全部按键', async () => {
    const reader = await open()
    const dialog = document.querySelector<HTMLDialogElement>('#reader-shortcuts')!
    dialog.showModal = vi.fn(() => { dialog.open = true })
    dialog.close = () => { dialog.open = false }
    fireEvent.keyDown(reader, { key: 'F1' })
    expect(screen.getByRole('dialog', { name: '阅读快捷键' })).toBe(dialog)
    expect(Array.from(dialog.querySelectorAll('dt'), el => el.textContent)).toEqual(readerCommands.map(c => c.label))
    expect(dialog.querySelectorAll('kbd')).toHaveLength(readerCommands.flatMap(c => c.keys).length)
    expect(dialog).toHaveTextContent('Shift + 空格')
    expect(dialog).toHaveTextContent('Ctrl + F')
    fireEvent.click(screen.getByRole('button', { name: '关闭快捷键说明' }))
    expect(dialog.open).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: '快捷键说明' }))
    expect(dialog.showModal).toHaveBeenCalledTimes(2)
  })

  it.each(['input', 'textarea', 'select', 'contenteditable', 'dialog'])('%s 内不抢占快捷键或原生编辑操作', async (tag) => {
    const reader = await open()
    const host = document.createElement(tag === 'contenteditable' ? 'div' : tag)
    if (tag === 'contenteditable') host.setAttribute('contenteditable', 'plaintext-only')
    const target = tag === 'contenteditable' || tag === 'dialog'
      ? host.appendChild(document.createElement('span')) : host
    reader.appendChild(host)
    const toggle = vi.fn()
    window.congRead.toggleFullscreen = toggle
    expect(fireEvent.keyDown(target, { key: 'F11' })).toBe(true)
    expect(fireEvent.keyDown(target, { key: 'f', ctrlKey: true })).toBe(true)
    expect(fireEvent.keyDown(target, { key: ' ' })).toBe(true)
    expect(toggle).not.toHaveBeenCalled()
    expect(reader.scrollTop).toBe(0)
    expect(screen.queryByRole('region', { name: '书内搜索' })).toBeNull()
  })

  it('组合输入和输入法处理键不触发阅读操作，结束后立即恢复', async () => {
    const reader = await open()
    const toggle = vi.fn()
    window.congRead.toggleFullscreen = toggle
    for (const input of [{ isComposing: true }, { keyCode: 229 }]) {
      expect(fireEvent.keyDown(reader, { key: 'F11', ...input })).toBe(true)
      expect(fireEvent.keyDown(reader, { key: 'PageDown', ...input })).toBe(true)
    }
    expect(toggle).not.toHaveBeenCalled()
    expect(reader.scrollTop).toBe(0)
    fireEvent.keyDown(reader, { key: 'PageDown' })
    expect(reader.scrollTop).toBe(164)
  })

  it('长按全屏只切换一次，按键释放后可再次切换', async () => {
    const reader = await open()
    const toggle = vi.fn()
    window.congRead.toggleFullscreen = toggle
    expect(fireEvent.keyDown(reader, { key: 'F11' })).toBe(false)
    expect(fireEvent.keyDown(reader, { key: 'F11', repeat: true })).toBe(false)
    expect(toggle).toHaveBeenCalledTimes(1)
    fireEvent.keyUp(reader, { key: 'F11' })
    fireEvent.keyDown(reader, { key: 'F11' })
    expect(toggle).toHaveBeenCalledTimes(2)
  })

  it('字号快捷键复用按钮边界，预览中不会写入字号', async () => {
    const reader = await open()
    const save = vi.fn().mockResolvedValue(undefined)
    await act(async () => { useAppStore.setState({ setFontSize: save, fontSize: 34 }) })
    expect(screen.getByRole('button', { name: '增大字号' })).toBeDisabled()
    expect(fireEvent.keyDown(reader, { key: '=', altKey: true })).toBe(false)
    expect(save).not.toHaveBeenCalled()
    expect(fireEvent.keyDown(reader, { key: '-', altKey: true })).toBe(false)
    fireEvent.keyDown(reader, { key: '-', altKey: true, repeat: true })
    expect(save).toHaveBeenCalledExactlyOnceWith(32)
    fireEvent.click(screen.getByRole('button', { name: '排版' }))
    fireEvent.keyDown(reader, { key: '-', altKey: true })
    expect(save).toHaveBeenCalledTimes(1)
  })
})

describe('阅读排版重排', () => {
  it('切换工具栏未钳制时保留行内像素偏移', async () => {
    const { reader } = await openWrappedText()
    for (let i = 0; i < 2; i++) {
      fireEvent.keyDown(reader, { key: 'i', ctrlKey: true })
      await settleFrames()
      expect(reader.scrollTop).toBe(201)
    }
  })
  it('沉浸切换时高度变化造成的滚动钳制不覆盖段内位置，主动滚动优先', async () => {
    const { reader } = await openWrappedText()
    fireEvent.keyDown(reader, { key: 'i', ctrlKey: true })
    reader.scrollTop = 100
    fireEvent.scroll(reader)
    await settleFrames()
    expect(reader.scrollTop).toBe(200)
    fireEvent.blur(window)
    expect(window.congRead.updateProgress).toHaveBeenLastCalledWith({ bookId: book.id, anchorOffset: 200 })
    fireEvent.keyDown(reader, { key: 'i', ctrlKey: true })
    fireEvent.wheel(reader, { deltaY: 200 })
    scroll(reader)
    await settleFrames()
    expect(reader.scrollTop).toBe(400)
    fireEvent.blur(window)
    expect(window.congRead.updateProgress).toHaveBeenLastCalledWith({ bookId: book.id, anchorOffset: 400 })
  })

  it('系统全屏切换时书末仍在视口底部，退出后按新高度定位', async () => {
    let notify!: (value: boolean) => void
    window.congRead.onFullscreenChanged = fn => { notify = fn; return () => undefined }
    const reader = await open()
    await settleFrames()
    reader.scrollTop = 800
    fireEvent.scroll(reader)
    for (const height of [550, 200]) {
      Object.defineProperty(reader, 'clientHeight', { value: height })
      act(() => notify(height === 550))
      await settleFrames()
      expect(reader.scrollTop).toBe(1000 - height)
      fireEvent.blur(window)
      expect(window.congRead.updateProgress).toHaveBeenLastCalledWith({ bookId: book.id, anchorOffset: 4 })
    }
  })

  it('普通滚动记录长段可见行而非块首，六项预览和取消均恢复同一 UTF-16 字符', async () => {
    const { reader, layout } = await openWrappedText()
    const anchor = { bookId: book.id, anchorOffset: 200 }
    fireEvent.blur(window)
    expect(window.congRead.updateProgress).toHaveBeenLastCalledWith(anchor)
    fireEvent.click(screen.getByRole('button', { name: '排版' }))
    for (const [name, value] of [
      ['字体', 'Georgia'], ['字号', '22'], ['行高', '2.1'], ['段距', '2'], ['正文宽度', '500'], ['对齐方式', 'justify'],
    ]) {
      layout.height += 2
      layout.unitsPerLine = 16
      fireEvent.change(screen.getByLabelText(name), { target: { value } })
      await settleFrames()
      expect(reader.scrollTop).toBe(12 * layout.height)
      fireEvent.scroll(reader)
      fireEvent.blur(window)
      expect(window.congRead.updateProgress).toHaveBeenLastCalledWith(anchor)
    }
    layout.height = layout.unitsPerLine = 20
    fireEvent.click(screen.getByRole('button', { name: '关闭排版设置' }))
    await settleFrames()
    expect(reader.scrollTop).toBe(200)
    expect(virtualizer.measure).toHaveBeenCalledTimes(7)
  })

  it('合并正文宽度变化，忽略仅高度变化，并在新输入后停止精调', async () => {
    let resize!: () => void
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { resize = callback }
      observe() {}
      disconnect() {}
    })
    const { reader, layout } = await openWrappedText()
    const article = reader.querySelector('article')!
    Object.defineProperty(article, 'clientWidth', { configurable: true, value: 480 })
    resize()
    Object.defineProperty(article, 'clientWidth', { configurable: true, value: 320 })
    layout.unitsPerLine = 8
    resize()
    await settleFrames()
    expect(reader.scrollTop).toBe(500)
    resize()
    await settleFrames()
    expect(virtualizer.measure).toHaveBeenCalledOnce()
    Object.defineProperty(article, 'clientWidth', { configurable: true, value: 640 })
    layout.unitsPerLine = 16
    resize()
    await flushFrames()
    fireEvent.wheel(reader)
    scroll(reader)
    await settleFrames()
    expect(reader.scrollTop).toBe(400)
    fireEvent.blur(window)
    expect(window.congRead.updateProgress).toHaveBeenLastCalledWith({ bookId: book.id, anchorOffset: 320 })
  })
})

describe('阅读定位回调不能覆盖更晚滚动', () => {
  it('没有新滚动时仍恢复原定位', async () => {
    await open(); await flushFrames()
    expect(virtualizer.scrollToIndex).toHaveBeenCalledWith(0, { align: 'start' })
  })
  it('初始恢复帧执行前的新滚动使旧恢复失效', async () => {
    const reader = await open(); scroll(reader); await flushFrames()
    expect(virtualizer.scrollToIndex).not.toHaveBeenCalled()
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '50')
  })
  it.each(['awaiting-settings', 'queued-frame'] as const)('字号 %s 期间的新滚动不被旧锚点覆盖，仍重新测量', async (phase) => {
    const reader = await open(); await flushFrames(); virtualizer.scrollToIndex.mockClear()
    let resolve!: () => void
    const saving = new Promise<void>((done) => { resolve = done })
    useAppStore.setState({ setFontSize: async (fontSize) => { useAppStore.setState({ fontSize }); await saving } })
    fireEvent.click(screen.getByRole('button', { name: '增大字号' }))
    if (phase === 'awaiting-settings') scroll(reader)
    await act(async () => { resolve(); await saving })
    if (phase === 'queued-frame') scroll(reader)
    await flushFrames()
    expect(virtualizer.measure).toHaveBeenCalledOnce()
    expect(virtualizer.scrollToIndex).not.toHaveBeenCalled()
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '50')
  })
  it('没有新滚动时字号变化仍按锚点恢复', async () => {
    await open(); await flushFrames(); virtualizer.scrollToIndex.mockClear()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '增大字号' })) })
    await flushFrames()
    expect(virtualizer.measure).toHaveBeenCalledOnce()
    expect(virtualizer.scrollToIndex).toHaveBeenCalledWith(0, { align: 'start' })
  })
  it('字号重排和逐帧精调期间的原生scroll保留缩进锚点，稳定后辅助设备可直接滚动', async () => {
    const reader = await openExactPosition()
    const createRange = document.createRange.bind(document)
    vi.spyOn(document, 'createRange').mockImplementation(() => {
      const range = createRange()
      range.getBoundingClientRect = () => new DOMRect(0, 510 + range.startOffset - reader.scrollTop, 10, 20)
      return range
    })
    let finish!: () => void
    const saving = new Promise<void>((resolve) => { finish = resolve })
    useAppStore.setState({ setFontSize: async (fontSize) => { useAppStore.setState({ fontSize }); await saving } })
    fireEvent.click(screen.getByRole('button', { name: '增大字号' }))
    scroll(reader)
    await act(async () => { finish(); await saving })
    await flushFrames()
    expect(virtualizer.scrollToIndex).toHaveBeenCalledWith(0, { align: 'start' })
    reader.scrollTop = 700
    fireEvent.scroll(reader)
    await settleFrames()
    expect(reader.scrollTop).toBe(512)
    fireEvent.blur(window)
    expect(window.congRead.updateProgress).toHaveBeenLastCalledWith({ bookId: book.id, anchorOffset: 2 })
    reader.scrollTop = 800
    fireEvent.scroll(reader); fireEvent.blur(window)
    expect(window.congRead.updateProgress).toHaveBeenLastCalledWith({ bookId: book.id, anchorOffset: 4 })
  })
  it.each(['wheel', 'pointer', 'keyboard'])('字号精调期间 %s 输入同步交还滚动控制', async (input) => {
    const reader = await openExactPosition()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '增大字号' })) })
    await flushFrames()
    if (input === 'wheel') fireEvent.wheel(reader, { deltaY: 250 })
    if (input === 'pointer') fireEvent.pointerDown(reader)
    if (input === 'keyboard') fireEvent.keyDown(reader, { key: 'PageDown' })
    reader.scrollTop = 800
    fireEvent.scroll(reader); fireEvent.blur(window)
    expect(window.congRead.updateProgress).toHaveBeenLastCalledWith({ bookId: book.id, anchorOffset: 4 })
    await flushFrames()
    expect(reader.scrollTop).toBe(800)
  })
  it.each(['awaiting-settings', 'queued-frame'] as const)('字号 %s 后切到新书不测量或重定位新会话', async (phase) => {
    await open(); await flushFrames(); virtualizer.scrollToIndex.mockClear()
    let resolve!: () => void
    const saving = new Promise<void>((done) => { resolve = done })
    useAppStore.setState({ setFontSize: async (fontSize) => { useAppStore.setState({ fontSize }); await saving } })
    fireEvent.click(screen.getByRole('button', { name: '增大字号' }))
    if (phase === 'queued-frame') await act(async () => { resolve(); await saving })
    const nextBook = { ...book, id: '22222222-2222-4222-8222-222222222222', title: '新会话书籍' }
    const previousFrame = nextFrame
    vi.mocked(window.congRead.readBook).mockResolvedValue({ ok: true, value: { book: nextBook, text: '新书正文' } })
    act(() => useAppStore.setState({ selectedBookId: nextBook.id }))
    await screen.findByRole('heading', { name: nextBook.title })
    // The old typography frame may still be queued when the new heading mounts.
    await waitFor(() => expect([...frames.keys()].some(id => id > previousFrame)).toBe(true))
    if (phase === 'awaiting-settings') await act(async () => { resolve(); await saving })
    await flushFrames()
    expect(virtualizer.measure).not.toHaveBeenCalled()
    // Only the new book's initial restore is allowed to run.
    expect(virtualizer.scrollToIndex).toHaveBeenCalledExactlyOnceWith(0, { align: 'start' })
  })
})
