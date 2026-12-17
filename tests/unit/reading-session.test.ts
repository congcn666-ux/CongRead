import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { HEARTBEAT_MS, ReadingSession, type ReadingCheckpoint } from '../../src/main/services/reading-stats/session'

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(0) })
afterEach(() => { vi.useRealTimers() })

it('心跳保存完整区间，崩溃时至多丢失当前心跳，重开不会补算离线时间', () => {
  const rows = new Map<string, ReadingCheckpoint>()
  const save = (point: ReadingCheckpoint) => { rows.set(point.id, point); return true }
  const session = new ReadingSession('a', true, true, save)
  expect(vi.getTimerCount()).toBe(0)
  session.signal('interact')
  vi.advanceTimersByTime(3 * HEARTBEAT_MS - 1)
  expect(rows.size).toBe(1)
  const last = [...rows.values()][0]!
  expect(last).toMatchObject({ bookId: 'a', start: 0, end: HEARTBEAT_MS * 2 })
  expect(Date.now() - last.end).toBeLessThan(HEARTBEAT_MS)
  vi.clearAllTimers()
  vi.setSystemTime(86400000)
  const next = new ReadingSession('a', true, true, save)
  next.signal('interact')
  vi.advanceTimersByTime(3200)
  next.signal('end')
  expect([...rows.values()].map(row => row.end - row.start)).toEqual([30000, 3200])
  expect(vi.getTimerCount()).toBe(0)
})

it('频繁交互只在暂停和结束时提交，恢复另起区间，结束幂等', () => {
  const save = vi.fn().mockReturnValue(true)
  const session = new ReadingSession('a', true, true, save)
  for (let i = 0; i < 100; i++) {
    session.signal('interact')
    vi.advanceTimersByTime(10)
  }
  expect(save).not.toHaveBeenCalled()
  session.signal('blur')
  expect(save.mock.calls[0][0]).toMatchObject({ start: 0, end: 1000 })
  expect(vi.getTimerCount()).toBe(0)
  vi.advanceTimersByTime(5000)
  session.signal('focus')
  session.signal('interact')
  vi.advanceTimersByTime(2000)
  session.signal('end')
  session.signal('end')
  expect(save).toHaveBeenCalledTimes(2)
  expect(save.mock.calls[1][0]).toMatchObject({ start: 6000, end: 8000 })
  expect(save.mock.calls[1][0].id).not.toBe(save.mock.calls[0][0].id)
})

it('空闲时停掉计时器，延迟心跳与唤醒交互不合并两段时间', () => {
  const save = vi.fn().mockReturnValue(true)
  const session = new ReadingSession('b', true, true, save)
  session.signal('interact')
  vi.advanceTimersByTime(15000)
  vi.setSystemTime(200000)
  session.signal('interact')
  expect(save.mock.calls[1][0]).toMatchObject({ start: 0, end: 90000 })
  vi.advanceTimersByTime(100000)
  expect(save.mock.lastCall![0]).toMatchObject({ start: 200000, end: 290000 })
  expect(vi.getTimerCount()).toBe(0)
})

it('暂时写入失败会在下个心跳用同一标识补齐时间', () => {
  const save = vi.fn().mockReturnValueOnce(false).mockReturnValue(true)
  const session = new ReadingSession('c', true, true, save)
  session.signal('interact')
  vi.advanceTimersByTime(30000)
  expect(save.mock.calls[1][0]).toEqual({ ...save.mock.calls[0][0], end: 30000 })
  session.signal('end')
  expect(save).toHaveBeenCalledTimes(2)
})
