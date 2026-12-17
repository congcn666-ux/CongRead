import { render } from '@testing-library/react'
import { expect, it } from 'vitest'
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
