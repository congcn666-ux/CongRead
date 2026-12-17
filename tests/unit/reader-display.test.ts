import { describe, expect, it } from 'vitest'
import { initialDisplay, readerDisplay } from '../../src/renderer/features/reading-mode/reader-display'

describe('阅读窗口与工具栏状态', () => {
  it('进入沉浸、切换全屏和唤回工具栏互不覆盖', () => {
    const hidden = readerDisplay(initialDisplay, { type: 'toggleToolbar' })
    expect(hidden).toEqual({ immersive: true, fullscreen: false })
    const both = readerDisplay(hidden, { type: 'windowFullscreen', fullscreen: true })
    expect(both).toEqual({ immersive: true, fullscreen: true })
    expect(readerDisplay(both, { type: 'toggleToolbar' })).toEqual({ immersive: false, fullscreen: true })
    expect(readerDisplay(both, { type: 'windowFullscreen', fullscreen: false })).toEqual(hidden)
    expect(initialDisplay).toEqual({ immersive: false, fullscreen: false })
  })

  it('重复的系统全屏通知不反向切换窗口', () => {
    const entered = readerDisplay(initialDisplay, { type: 'windowFullscreen', fullscreen: true })
    expect(readerDisplay(entered, { type: 'windowFullscreen', fullscreen: true })).toEqual(entered)
    expect(readerDisplay(entered, { type: 'windowFullscreen', fullscreen: false })).toEqual(initialDisplay)
  })
})
