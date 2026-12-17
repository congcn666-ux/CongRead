import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ReadingStatsPage } from '../../src/renderer/pages/ReadingStatsPage'

const summary = vi.fn()
const clear = vi.fn()
const empty = { ok: true, value: { seconds: 0, characters: 0, streak: 0, days: [], books: [] } }
const days = Array.from({ length: 32 }, (_, i) => ({
  date: new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10), seconds: 60, characters: 25,
}))
const history = { ok: true, value: {
  days, seconds: 1920, characters: 800, streak: 32,
  books: [{ bookId: 'b', title: '书'.repeat(100), percentage: 12.3, seconds: 1920, characters: 800 }],
} }

beforeEach(() => {
  summary.mockReset()
  clear.mockReset()
  vi.stubGlobal('congRead', { stats: { summary, clear } })
})
afterEach(() => vi.unstubAllGlobals())

it('清除失败仍可查看原统计，确认重试成功后才刷新', async () => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true }
  HTMLDialogElement.prototype.close = function () { this.open = false }
  summary.mockResolvedValueOnce(history).mockResolvedValueOnce(empty)
  clear.mockResolvedValueOnce({ ok: false, error: { message: '写入失败' } }).mockResolvedValueOnce({ ok: true, value: true })
  render(<ReadingStatsPage onBack={vi.fn()} />)
  await screen.findByText('32 天')
  fireEvent.click(screen.getByText('清除统计'))
  fireEvent.click(screen.getByText('取消'))
  expect(clear).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('清除统计'))
  fireEvent.click(screen.getByText('确认清除'))
  expect(await screen.findByRole('alert')).toHaveTextContent('写入失败')
  expect(screen.getByText('32 天')).toBeVisible()
  expect(summary).toHaveBeenCalledOnce()
  fireEvent.click(screen.getByText('确认清除'))
  expect(await screen.findByText('这段时间还没有阅读记录')).toBeVisible()
  expect(clear).toHaveBeenLastCalledWith({ confirmed: true })
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('加载失败可重试，空数据展示阅读提示', async () => {
  summary.mockRejectedValueOnce(new Error('private file')).mockResolvedValueOnce(empty)
  render(<ReadingStatsPage onBack={vi.fn()} />)
  expect(screen.getByRole('status')).toHaveTextContent('正在读取统计')
  expect(await screen.findByRole('alert')).toHaveTextContent('无法读取阅读统计')
  expect(screen.queryByText('private file')).toBeNull()
  fireEvent.click(screen.getByText('重试'))
  expect(await screen.findByText('这段时间还没有阅读记录')).toBeVisible()
  expect(summary).toHaveBeenLastCalledWith({ range: 7 })
})

it('旧查询迟到不覆盖当前窗口，键盘能逐月查看并返回书架', async () => {
  let finish!: (result: typeof empty) => void
  summary.mockReturnValueOnce(new Promise(resolve => { finish = resolve })).mockResolvedValueOnce(history)
  const back = vi.fn()
  render(<ReadingStatsPage onBack={back} />)
  fireEvent.click(screen.getByText('全部时间'))
  const trend = await screen.findByRole('region', { name: '阅读趋势' })
  await act(async () => { finish(empty) })
  expect(screen.getByText('32 天')).toBeVisible()
  expect(screen.getByRole('progressbar')).toHaveAttribute('value', '12.3')
  const bars = within(trend).getAllByRole('button')
  expect(bars).toHaveLength(2)
  expect(bars[0]).toHaveAccessibleName('2026-01，31 分钟，775 字')
  fireEvent.keyDown(bars[1], { key: 'Home' })
  expect(bars[0]).toHaveFocus()
  fireEvent.keyDown(bars[0], { key: 'End' })
  expect(bars[1]).toHaveFocus()
  fireEvent.keyDown(bars[1], { key: 'Escape' })
  expect(back).toHaveBeenCalledOnce()
})
