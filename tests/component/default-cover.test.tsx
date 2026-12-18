import type { Book } from '../../src/shared/models'
import { BookCover } from '../../src/renderer/features/library/BookCover'
import { fireEvent, render, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { DefaultCover } from '../../src/renderer/features/library/DefaultCover'

it('封面由内容摘要和书名确定，切换书籍再恢复时图案与颜色不变', () => {
  const first = <DefaultCover title=" 𠮷野" contentHash={'a'.repeat(64)} />
  const { container, rerender } = render(first)
  const original = container.innerHTML
  expect(container.textContent).toBe('𠮷')
  expect(container.firstElementChild).toHaveAttribute('aria-hidden', 'true')
  rerender(<DefaultCover title="𠮷野" contentHash={'b'.repeat(64)} />)
  expect(container.innerHTML).not.toEqual(original)
  rerender(first)
  expect(container.innerHTML).toEqual(original)
})

it('完整保留组合字符且不将标题解释为 SVG 或 HTML', () => {
  const { container, rerender } = render(<DefaultCover title="écho" contentHash={'0'.repeat(64)} />)
  expect(container.textContent).toBe('é')
  rerender(<DefaultCover title="<img src=x>" contentHash={'0'.repeat(64)} />)
  expect(container.textContent).toBe('<')
  expect(container.querySelector('img')).toBeNull()
})

it('没有封面时不请求图片，缓存损坏或图片无法解码时回到默认封面', async () => {
  const book = { title: '星河', id: 'book', contentHash: 'a'.repeat(64) } as Book
  const cover = vi.fn().mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce({ ok: true, value: 'data:image/png;base64,AAAA' })
  vi.stubGlobal('congRead', { library: { cover } })
  try {
    const { container, rerender } = render(<BookCover book={book} />)
    expect(cover).not.toHaveBeenCalled()
    rerender(<BookCover key="first" book={book} assetId="first" />)
    await waitFor(() => expect(cover).toHaveBeenCalledOnce())
    expect(container.textContent).toBe('星')
    rerender(<BookCover key="second" book={book} assetId="second" />)
    await waitFor(() => expect(container.querySelector('img')).not.toBeNull())
    fireEvent.error(container.querySelector('img')!)
    expect(container.textContent).toBe('星')
    cover.mockRejectedValueOnce(new Error('IPC unavailable'))
    rerender(<BookCover key="third" book={book} assetId="third" />)
    await waitFor(() => expect(cover).toHaveBeenCalledTimes(3))
    expect(container.textContent).toBe('星')
  } finally { vi.unstubAllGlobals() }
})
