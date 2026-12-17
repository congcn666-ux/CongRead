import { describe, expect, it } from 'vitest'
import { ReadingActivity } from '../../src/main/services/reading-stats/activity'

describe('有效阅读时间', () => {
  it('打开或重获焦点不自动计时，后台交互不续期', () => {
    const activity = new ReadingActivity(false, false)
    for (const [index, event] of (['interact', 'show', 'interact', 'focus', 'tick'] as const).entries()) {
      expect(activity.advance(event, index * 1000)).toBeUndefined()
      expect(activity.active).toBe(false)
    }
    activity.advance('interact', 5000)
    expect(activity.advance('tick', 6100)).toEqual({ start: 5000, end: 6100 })
    expect(activity.advance('tick', 6100)).toBeUndefined()
  })

  it.each([['blur', 'focus'], ['hide', 'show'], ['suspend', 'resume']] as const)(
    '%s 前结算，%s 后需要新交互', (pause, resume) => {
      const activity = new ReadingActivity(true, true)
      activity.advance('interact', 0)
      expect(activity.advance(pause, 1300)).toEqual({ start: 0, end: 1300 })
      activity.advance('interact', 2000)
      expect(activity.advance(resume, 3600000)).toBeUndefined()
      expect(activity.active).toBe(false)
      expect(activity.advance('interact', 3605000)).toBeUndefined()
      expect(activity.advance('end', 3606000)).toEqual({ start: 3605000, end: 3606000 })
      activity.advance('interact', 3607000)
      expect(activity.active).toBe(false)
    })

  it('交互刷新时间，心跳不续期，恰好 90 秒即暂停', () => {
    const activity = new ReadingActivity(true, true)
    activity.advance('interact', 0)
    expect(activity.advance('interact', 85000)).toEqual({ start: 0, end: 85000 })
    expect(activity.advance('tick', 174999)).toEqual({ start: 85000, end: 174999 })
    expect(activity.active).toBe(true)
    expect(activity.advance('tick', 175000)).toEqual({ start: 174999, end: 175000 })
    expect(activity.active).toBe(false)
  })

  it('延迟到达的交互只补足空闲截止点，不追计空白时间', () => {
    const activity = new ReadingActivity(true, true)
    activity.advance('interact', 0)
    expect(activity.advance('interact', 180000)).toEqual({ start: 0, end: 90000 })
    expect(activity.advance('tick', 181000)).toEqual({ start: 180000, end: 181000 })
    expect(activity.advance('tick', 150000)).toBeUndefined()
    expect(activity.active).toBe(false)
  })
})
