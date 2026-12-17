import { describe, expect, it } from 'vitest'
import { moveReadingView, readerCommandFor, readerCommands } from '../../src/renderer/features/shortcuts/reader-commands'

function match(key: string, modifiers: KeyboardEventInit = {}) {
  return readerCommandFor(new KeyboardEvent('keydown', { key, ...modifiers }))
}

describe('阅读命令注册表', () => {
  it('分页视图按方向调用上下一页，不使用正文像素步长', () => {
    let page = 0
    const view = {
      mode: 'paged' as const,
      next() { page = Math.min(2, page + 1) },
      previous() { page = Math.max(0, page - 1) },
    }
    for (const [key, expected, shiftKey = false] of [
      ['PageUp', 0], ['ArrowDown', 1], ['ArrowRight', 2], ['PageDown', 2],
      ['ArrowUp', 1], ['ArrowLeft', 0], [' ', 1], ['PageDown', 2], [' ', 1, true], ['PageUp', 0],
    ] as const) {
      const command = match(key, { shiftKey })
      if (command?.focus !== 'reading') throw new Error(key)
      moveReadingView(command.id, view)
      expect(page, key).toBe(expected)
    }
  })

  it('每个按键和命令唯一，所有按键都可由键盘事件解析', () => {
    const keys = new Set<string>()
    const ids = new Set<string>()
    for (const command of readerCommands) {
      expect(command.page).toBe('reader')
      expect(command.label).toBeTruthy()
      expect(ids.has(command.id)).toBe(false)
      ids.add(command.id)
      for (const chord of command.keys) {
        expect(keys.has(chord)).toBe(false)
        keys.add(chord)
        const key = chord.split('+').pop()!
        expect(match(key === 'Space' ? ' ' : key, {
          ctrlKey: chord.includes('Ctrl+'), altKey: chord.includes('Alt+'), shiftKey: chord.includes('Shift+'),
        })).toBe(command)
      }
    }
  })

  it('只有正文移动可长按，面板与窗口命令要求离开输入控件', () => {
    expect(readerCommands.filter(c => c.repeat).map(c => c.id))
      .toEqual(['lineUp', 'lineDown', 'previousPage', 'nextPage'])
    for (const command of readerCommands) {
      expect(command.focus).toBe(command.repeat ? 'reading' : 'outside-input')
    }
    expect(match(' ')?.id).toBe('nextPage')
    expect(match(' ', { shiftKey: true })?.id).toBe('previousPage')
    expect(match('f', { ctrlKey: true })?.id).toBe('search')
    expect(match('F11')?.id).toBe('fullscreen')
  })

  it('不吞掉额外修饰键或系统缩放', () => {
    expect(match('f', { ctrlKey: true, shiftKey: true })).toBeUndefined()
    expect(match('ArrowLeft', { metaKey: true })).toBeUndefined()
    expect(match('=', { ctrlKey: true })).toBeUndefined()
    expect(match('b', { ctrlKey: true, altKey: true })).toBeUndefined()
  })
})
