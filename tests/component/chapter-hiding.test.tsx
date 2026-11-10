import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ChapterPanel } from '../../src/renderer/features/chapters/ChapterPanel'
import type { ChapterHiddenChoice, ChapterHiddenPageResponse, ChapterHiddenStatusResponse, ChapterItem, ChapterMutationResponse, ChapterStatusResponse } from '../../src/shared/chapters/contracts'
import type { CongReadApi } from '../../src/shared/ipc-contract'

vi.mock('@tanstack/react-virtual', async (importOriginal) => ({
  ...await importOriginal<typeof import('@tanstack/react-virtual')>(),
  useVirtualizer: (options: { count: number; rangeExtractor(range: { startIndex: number; endIndex: number; overscan: number; count: number }): number[] }) => ({
    scrollToIndex: vi.fn(), getTotalSize: () => options.count * 64,
    getVirtualItems: () => options.count ? options.rangeExtractor({ startIndex: 0, endIndex: Math.min(7, options.count - 1), overscan: 0, count: options.count })
      .map((index) => ({ index, start: index * 64 })) : [],
  }),
}))
const bookId = '11111111-1111-4111-8111-111111111111', second = '22222222-2222-4222-8222-222222222222'
const identity = { contentHash: 'a'.repeat(64), contentLength: 400_000 }
const chapter = (order: number): ChapterItem => ({ id: `chapter-${order}`, order, title: order ? `第${order}章 夜航` : '第一卷 夜航',
  level: order ? 1 : 0, parentId: order ? 'chapter-0' : null,
  start: { schemaVersion: 1, format: 'txt', offset: order * 20 }, end: { schemaVersion: 1, format: 'txt', offset: (order + 1) * 20 } })
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done }); return { promise, resolve } }
let chapters: ChapterItem[], choices: ChapterHiddenChoice[], hiddenGeneration: number
let api: CongReadApi['chapters']
const visible = () => chapters.filter((item) => !choices.some((choice) => choice.startOffset === item.start.offset))
const revision = () => `visible-${visible().map((item) => item.id).join(',')}`
const hiddenRevision = () => `hidden-${hiddenGeneration}`
const hiddenValue = (id = bookId) => ({ schemaVersion: 1 as const, bookId: id, ...identity, revision: hiddenRevision(), count: choices.length })
const ack: ChapterMutationResponse = { ok: true, value: { schemaVersion: 1, bookId, accepted: true } }
const conflict: ChapterMutationResponse = { ok: false, error: { code: 'CONFLICT', message: 'internal revision detail' } }
const statusValue = (id = bookId): ChapterStatusResponse => ({ ok: true, value: { schemaVersion: 1, bookId: id, task: null,
  facts: { state: 'ready', ...identity, revision: revision(), visibleCount: visible().length } } })
beforeEach(() => {
  chapters = [chapter(0), chapter(1), chapter(2)]; choices = []; hiddenGeneration = 0
  api = {
    status: vi.fn(async ({ bookId: id }) => statusValue(id)),
    page: vi.fn<CongReadApi['chapters']['page']>(async ({ bookId: id, cursor }) => ({ ok: true, value: { schemaVersion: 1, bookId: id, revision: revision(),
      items: visible().slice(Number(cursor ?? 0), Number(cursor ?? 0) + 128), nextCursor: visible().length > Number(cursor ?? 0) + 128 ? String(Number(cursor ?? 0) + 128) : null } })),
    locate: vi.fn<CongReadApi['chapters']['locate']>(async () => ({ ok: true, value: { schemaVersion: 1, bookId, revision: revision(), chapter: visible()[0] ?? null } })),
    hiddenStatus: vi.fn<CongReadApi['chapters']['hiddenStatus']>(async ({ bookId: id }) => ({ ok: true, value: hiddenValue(id) })),
    hiddenPage: vi.fn<CongReadApi['chapters']['hiddenPage']>(async ({ bookId: id, cursor }) => ({ ok: true, value: { schemaVersion: 1, bookId: id, revision: hiddenRevision(),
      items: choices.slice(Number(cursor ?? 0), Number(cursor ?? 0) + 128), nextCursor: choices.length > Number(cursor ?? 0) + 128 ? String(Number(cursor ?? 0) + 128) : null } })),
    hide: vi.fn(async (request) => {
      if (request.hiddenRevision !== hiddenRevision() || request.revision !== revision()) return conflict
      const item = chapters.find((candidate) => candidate.id === request.chapterId)!
      choices = [...choices, { startOffset: item.start.offset, title: item.title, recognized: true }]; ++hiddenGeneration
      return ack
    }),
    restore: vi.fn(async (request) => {
      if (request.revision !== hiddenRevision()) return conflict
      choices = choices.filter((choice) => choice.startOffset !== request.startOffset); ++hiddenGeneration
      return ack
    }),
  }
  window.congRead = { chapters: api, tasks: { subscribe: vi.fn(() => () => undefined) } } as unknown as CongReadApi
})
async function open(id = bookId) {
  const view = render(<ChapterPanel bookId={id} contentIdentity={identity} onClose={vi.fn()} onNavigate={vi.fn()} />)
  await screen.findByRole('button', { name: chapter(0).title })
  return view
}
async function hide(order = 0) {
  fireEvent.click(screen.getByRole('button', { name: `隐藏 ${chapter(order).title}` }))
  await screen.findByRole('button', { name: '撤销隐藏' })
  await waitFor(() => expect(screen.queryByRole('button', { name: chapter(order).title })).not.toBeInTheDocument())
}
async function manage() {
  fireEvent.click(screen.getByRole('button', { name: '管理已隐藏章节' }))
  return screen.findByRole('region', { name: '已隐藏章节管理' })
}

describe('隐藏章节和即时撤销', () => {
  it('隐藏父卷只写该项的双修订，保留子章；撤销用写后新修订并强制重读原样目录', async () => {
    await open(); const initial = revision()
    await hide()
    expect(api.hide).toHaveBeenCalledExactlyOnceWith({ schemaVersion: 1, bookId, contentHash: identity.contentHash,
      revision: initial, hiddenRevision: 'hidden-0', chapterId: 'chapter-0' })
    expect(screen.getByRole('button', { name: chapter(1).title })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '撤销隐藏' }))
    await screen.findByRole('button', { name: chapter(0).title })
    expect(api.restore).toHaveBeenCalledExactlyOnceWith({ schemaVersion: 1, bookId, revision: 'hidden-1', startOffset: 0 })
    expect(revision()).toBe(initial); expect(api.page).toHaveBeenCalledTimes(3)
    expect(screen.queryByRole('button', { name: '撤销隐藏' })).not.toBeInTheDocument()
  })

  it('键盘Tab/Enter隐藏、移除行后焦点到相邻章；Space撤销后焦点回管理入口', async () => {
    await open(); const user = userEvent.setup()
    screen.getByRole('button', { name: chapter(0).title }).focus()
    await user.tab(); expect(screen.getByRole('button', { name: `隐藏 ${chapter(0).title}` })).toHaveFocus()
    await user.keyboard('{Enter}')
    await waitFor(() => expect(screen.getByRole('button', { name: chapter(1).title })).toHaveFocus())
    const undo = screen.getByRole('button', { name: '撤销隐藏' }); undo.focus(); await user.keyboard(' ')
    await screen.findByRole('button', { name: chapter(0).title })
    expect(screen.getByRole('button', { name: '管理已隐藏章节' })).toHaveFocus()
  })

  it('等待写入时重复操作只发一次请求，用户移走焦点后完成不抢回', async () => {
    const pending = deferred<ChapterMutationResponse>()
    vi.mocked(api.hide).mockReturnValueOnce(pending.promise)
    await open(); const button = screen.getByRole('button', { name: `隐藏 ${chapter(0).title}` })
    button.focus(); fireEvent.click(button); fireEvent.click(button)
    await waitFor(() => expect(api.hide).toHaveBeenCalledOnce())
    const close = screen.getByRole('button', { name: '关闭目录' }); close.focus()
    choices = [{ startOffset: 0, title: chapter(0).title, recognized: true }]; ++hiddenGeneration
    await act(async () => pending.resolve(ack))
    await waitFor(() => expect(screen.queryByRole('button', { name: chapter(0).title })).not.toBeInTheDocument())
    expect(close).toHaveFocus()
  })

  it('全部隐藏仍能打开管理并逐项恢复', async () => {
    await open(); await hide(0); await hide(1); await hide(2)
    const manager = await manage()
    await within(manager).findByRole('button', { name: `恢复 ${chapter(1).title}` })
    fireEvent.click(within(manager).getByRole('button', { name: `恢复 ${chapter(1).title}` }))
    await waitFor(() => expect(within(manager).queryByRole('button', { name: `恢复 ${chapter(1).title}` })).not.toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '返回目录' }))
    expect(await screen.findByRole('button', { name: chapter(1).title })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: chapter(0).title })).not.toBeInTheDocument()
  })

  it('冲突刷新两种状态并说明本次未完成，不泄漏内部错误且不显示撤销', async () => {
    vi.mocked(api.hide).mockResolvedValueOnce(conflict)
    await open(); fireEvent.click(screen.getByRole('button', { name: `隐藏 ${chapter(0).title}` }))
    await screen.findByText('目录已变化，本次操作未完成。已重新加载，请再试一次。')
    expect(screen.queryByText('internal revision detail')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '撤销隐藏' })).not.toBeInTheDocument()
    expect(api.status).toHaveBeenCalledTimes(2); expect(api.hiddenStatus).toHaveBeenCalledTimes(2)
    await hide(); expect(api.hide).toHaveBeenCalledTimes(2)
  })

  it.each(['reject', 'error'] as const)('写入%s保留章节且允许重试', async (kind) => {
    if (kind === 'reject') vi.mocked(api.hide).mockRejectedValueOnce(new Error('private'))
    else vi.mocked(api.hide).mockResolvedValueOnce({ ok: false, error: { code: 'STORAGE_FAILED', message: 'private' } })
    await open(); fireEvent.click(screen.getByRole('button', { name: `隐藏 ${chapter(0).title}` }))
    await screen.findByRole('alert')
    expect(screen.getByRole('button', { name: chapter(0).title })).toBeInTheDocument()
    expect(screen.queryByText('private')).not.toBeInTheDocument(); await hide()
  })

  it('正文摘要或长度变化不把新的隐藏状态用于旧Reader写入', async () => {
    await open()
    vi.mocked(api.hiddenStatus).mockResolvedValueOnce({ ok: true, value: { ...hiddenValue(), contentLength: identity.contentLength + 1 } })
    fireEvent.click(screen.getByRole('button', { name: `隐藏 ${chapter(0).title}` }))
    await screen.findByText('书籍内容已变化，请关闭阅读器后重新打开。')
    expect(api.hide).not.toHaveBeenCalled()
  })
})

describe('已隐藏章节管理', () => {
  it('隐藏状态读取失败后，管理页重读成功清除旧错误并恢复操作', async () => {
    vi.mocked(api.hiddenStatus).mockRejectedValueOnce(new Error('private'))
    await open(); fireEvent.click(screen.getByRole('button', { name: `隐藏 ${chapter(0).title}` }))
    await screen.findByText('无法读取已隐藏章节，请重试。')
    expect(api.hide).not.toHaveBeenCalled()
    await manage(); await screen.findByText('没有已隐藏章节。')
    expect(screen.queryByText('无法读取已隐藏章节，请重试。')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '返回目录' }))
    await hide()
  })

  it('历史未识别项可以取消隐藏，强制刷新但不制造目录项', async () => {
    choices = [{ startOffset: 900, title: '旧标题', recognized: false }]
    await open(); const manager = await manage()
    const restore = await within(manager).findByRole('button', { name: '恢复 旧标题' })
    expect(within(manager).getByText('目前未识别为章节')).toBeInTheDocument()
    restore.focus(); fireEvent.click(restore)
    await within(manager).findByText('没有已隐藏章节。')
    expect(screen.getByRole('button', { name: '返回目录' })).toHaveFocus()
    expect(screen.getByText('已取消隐藏；此项目前未被识别为章节。')).toBeInTheDocument()
    expect(api.page).toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getByRole('button', { name: '返回目录' }))
    expect(screen.queryByRole('button', { name: '旧标题' })).not.toBeInTheDocument()
  })

  it('2万项管理只取128项，按需分页，End/方向键保留虚拟焦点行和Space恢复', async () => {
    choices = Array.from({ length: 20_000 }, (_, index) => ({ startOffset: 1000 + index, title: `历史章节${index}`, recognized: false }))
    await open(); const manager = await manage(), user = userEvent.setup()
    const first = await within(manager).findByRole('button', { name: '恢复 历史章节0' })
    expect(api.hiddenPage).toHaveBeenCalledExactlyOnceWith({ schemaVersion: 1, bookId, revision: 'hidden-0', cursor: null, pageSize: 128 })
    expect(within(manager).getAllByRole('listitem')).toHaveLength(8)
    first.focus(); await user.keyboard('{End}')
    expect(screen.getByRole('button', { name: '恢复 历史章节127' })).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(await screen.findByRole('button', { name: '恢复 历史章节128' })).toHaveFocus()
    expect(api.hiddenPage).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: '128', pageSize: 128 }))
    expect(within(manager).getAllByRole('listitem').length).toBeLessThanOrEqual(9)
    await user.keyboard(' ')
    await waitFor(() => expect(api.restore).toHaveBeenCalledWith(expect.objectContaining({ startOffset: 1128 })))
  })

  it('关闭管理后迟到分页不重开列表，Escape回管理入口再Escape关闭目录', async () => {
    choices = [{ startOffset: 900, title: '旧标题', recognized: false }]
    const pending = deferred<ChapterHiddenPageResponse>(); vi.mocked(api.hiddenPage).mockReturnValueOnce(pending.promise)
    await open(); await manage()
    await waitFor(() => expect(api.hiddenPage).toHaveBeenCalledOnce())
    const user = userEvent.setup(); await user.keyboard('{Escape}')
    expect(screen.getByRole('button', { name: '管理已隐藏章节' })).toHaveFocus()
    await act(async () => pending.resolve({ ok: true, value: { schemaVersion: 1, bookId, revision: 'hidden-0', items: choices, nextCursor: null } }))
    expect(screen.queryByRole('region', { name: '已隐藏章节管理' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '恢复 旧标题' })).not.toBeInTheDocument()
  })

  it('管理分页冲突可安全重读同修订首屏，恢复失败可重试', async () => {
    choices = [{ startOffset: 900, title: '旧标题', recognized: false }]
    vi.mocked(api.hiddenPage).mockResolvedValueOnce({ ok: false, error: { code: 'CONFLICT', message: 'private' } })
    await open(); await manage(); await screen.findByText('已隐藏章节已变化，请重新加载。')
    fireEvent.click(screen.getByRole('button', { name: '重新加载已隐藏章节' }))
    const restore = await screen.findByRole('button', { name: '恢复 旧标题' })
    vi.mocked(api.restore).mockResolvedValueOnce({ ok: false, error: { code: 'STORAGE_FAILED', message: 'private' } })
    fireEvent.click(restore); await screen.findByText('恢复章节失败，请重试。')
    fireEvent.click(restore); await screen.findByText('没有已隐藏章节。')
  })
})

describe('隐藏请求会话隔离', () => {
  it('隐藏后外部恢复再隐藏，管理刷新后的旧撤销仍绑定原token，不能撤销新的选择', async () => {
    await open(); await hide()
    // An independent writer restores and hides the same item; the visible directory returns unchanged.
    hiddenGeneration += 2
    await manage(); await screen.findByRole('button', { name: `恢复 ${chapter(0).title}` })
    fireEvent.click(screen.getByRole('button', { name: '撤销隐藏' }))
    await screen.findByText('目录已变化，本次操作未完成。已重新加载，请再试一次。')
    expect(api.restore).toHaveBeenCalledExactlyOnceWith({ schemaVersion: 1, bookId, revision: 'hidden-1', startOffset: 0 })
    expect(choices).toHaveLength(1)
    expect(screen.queryByRole('button', { name: '撤销隐藏' })).not.toBeInTheDocument()
  })

  it('管理刷新时旧页不能借新的token写入，迟到页也不覆盖新页', async () => {
    choices = [{ startOffset: 900, title: '旧标题', recognized: false }]
    await open(); await manage()
    const oldButton = await screen.findByRole('button', { name: '恢复 旧标题' })
    const pending = deferred<ChapterHiddenPageResponse>()
    vi.mocked(api.hiddenPage).mockReturnValueOnce(pending.promise)
    ++hiddenGeneration
    fireEvent.click(screen.getByRole('button', { name: '重新加载已隐藏章节' }))
    await waitFor(() => expect(api.hiddenPage).toHaveBeenCalledTimes(2))
    fireEvent.click(oldButton)
    expect(api.restore).not.toHaveBeenCalled()
    ++hiddenGeneration
    fireEvent.click(screen.getByRole('button', { name: '重新加载已隐藏章节' }))
    const currentButton = await screen.findByRole('button', { name: '恢复 旧标题' })
    await act(async () => pending.resolve({ ok: true, value: { schemaVersion: 1, bookId, revision: 'hidden-1',
      items: [{ startOffset: 901, title: '迟到的旧页', recognized: false }], nextCursor: null } }))
    expect(screen.queryByRole('button', { name: '恢复 迟到的旧页' })).not.toBeInTheDocument()
    fireEvent.click(currentButton)
    await screen.findByText('没有已隐藏章节。')
    expect(api.restore).toHaveBeenCalledExactlyOnceWith({ schemaVersion: 1, bookId, revision: 'hidden-2', startOffset: 900 })
  })

  it.each(['close', 'book', 'aba'] as const)('%s后迟到写入不刷新新会话、不制造撤销或移动焦点', async (action) => {
    const pending = deferred<ChapterMutationResponse>(); vi.mocked(api.hide).mockReturnValueOnce(pending.promise)
    const view = await open(); fireEvent.click(screen.getByRole('button', { name: `隐藏 ${chapter(0).title}` }))
    await waitFor(() => expect(api.hide).toHaveBeenCalledOnce())
    if (action === 'close') view.unmount()
    else {
      view.rerender(<ChapterPanel bookId={second} contentIdentity={identity} onClose={vi.fn()} onNavigate={vi.fn()} />)
      await screen.findByRole('button', { name: chapter(0).title })
      if (action === 'aba') {
        view.rerender(<ChapterPanel bookId={bookId} contentIdentity={identity} onClose={vi.fn()} onNavigate={vi.fn()} />)
        await screen.findByRole('button', { name: chapter(0).title })
      }
    }
    const statusCalls = vi.mocked(api.status).mock.calls.length, hiddenCalls = vi.mocked(api.hiddenStatus).mock.calls.length
    await act(async () => pending.resolve(ack))
    expect(api.status).toHaveBeenCalledTimes(statusCalls); expect(api.hiddenStatus).toHaveBeenCalledTimes(hiddenCalls)
    expect(screen.queryByRole('button', { name: '撤销隐藏' })).not.toBeInTheDocument()
  })

  it('关闭后迟到的写前隐藏状态绝不继续发写请求', async () => {
    const pending = deferred<ChapterHiddenStatusResponse>(); vi.mocked(api.hiddenStatus).mockReturnValueOnce(pending.promise)
    const view = await open(); fireEvent.click(screen.getByRole('button', { name: `隐藏 ${chapter(0).title}` })); view.unmount()
    await act(async () => pending.resolve({ ok: true, value: hiddenValue() }))
    expect(api.hide).not.toHaveBeenCalled()
  })

  it('写后强制刷新使在途旧status失效，即使恢复后的可见token与旧值相同也重读页', async () => {
    choices = [{ startOffset: 900, title: '旧标题', recognized: false }]
    await open(); await manage(); await screen.findByRole('button', { name: '恢复 旧标题' })
    const pending = deferred<ChapterStatusResponse>()
    vi.mocked(api.status).mockReturnValueOnce(pending.promise)
    fireEvent.click(screen.getByRole('button', { name: '返回目录' }))
    fireEvent.click(screen.getByRole('button', { name: '重新加载目录' }))
    await manage(); fireEvent.click(await screen.findByRole('button', { name: '恢复 旧标题' }))
    await screen.findByText('没有已隐藏章节。')
    await act(async () => pending.resolve(statusValue()))
    await waitFor(() => expect(api.page).toHaveBeenCalledTimes(2))
    expect(api.status).toHaveBeenCalledTimes(3)
  })
})
