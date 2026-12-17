const movement = { page: 'reader', focus: 'reading', repeat: true } as const
const action = { page: 'reader', focus: 'outside-input', repeat: false } as const

export const readerCommands = [
  { ...movement, id: 'lineUp', label: '向上滚动', keys: ['ArrowUp'] },
  { ...movement, id: 'lineDown', label: '向下滚动', keys: ['ArrowDown'] },
  { ...movement, id: 'previousPage', label: '上一页', keys: ['ArrowLeft', 'PageUp', 'Shift+Space'] },
  { ...movement, id: 'nextPage', label: '下一页', keys: ['ArrowRight', 'PageDown', 'Space'] },
  { ...action, id: 'search', label: '书内搜索', keys: ['Ctrl+F'] },
  { ...action, id: 'chapters', label: '目录', keys: ['Ctrl+J'] },
  { ...action, id: 'bookmarks', label: '书签列表', keys: ['Ctrl+B'] },
  { ...action, id: 'smaller', label: '缩小字号', keys: ['Alt+-'] },
  { ...action, id: 'larger', label: '放大字号', keys: ['Alt+='] },
  { ...action, id: 'immersive', label: '沉浸阅读', keys: ['Ctrl+I'] },
  { ...action, id: 'fullscreen', label: '全屏', keys: ['F11'] },
  { ...action, id: 'exit', label: '关闭面板或退出当前模式', keys: ['Escape'] },
  { ...action, id: 'help', label: '快捷键说明', keys: ['F1'] },
] as const

export type ReaderCommand = typeof readerCommands[number]
type Movement = Extract<ReaderCommand, { focus: 'reading' }>['id']
type ReadingView =
  | { mode: 'scroll', element: HTMLElement, lineHeight: number }
  | { mode: 'paged', next(): void, previous(): void }

export function moveReadingView(command: Movement, view: ReadingView) {
  const forward = command === 'lineDown' || command === 'nextPage'
  if (view.mode === 'paged') {
    if (forward) view.next()
    else view.previous()
    return
  }
  const { element, lineHeight } = view
  const step = command === 'lineUp' || command === 'lineDown'
    ? lineHeight : Math.max(lineHeight, element.clientHeight - lineHeight)
  const target = element.scrollTop + (forward ? step : -step)
  element.scrollTop = Math.max(0, Math.min(target, element.scrollHeight - element.clientHeight))
}

const bindings = new Map<string, ReaderCommand>()
for (const command of readerCommands) {
  for (const key of command.keys) bindings.set(key, command)
}

export function readerCommandFor(event: KeyboardEvent) {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return
  const target = event.target
  if (target instanceof Element && target.closest('input, textarea, select, [contenteditable], dialog')) return
  const key = event.key === ' ' ? 'Space' : event.key.length === 1 ? event.key.toUpperCase() : event.key
  const chord = (event.ctrlKey ? 'Ctrl+' : '') + (event.altKey ? 'Alt+' : '') +
    (event.shiftKey ? 'Shift+' : '') + (event.metaKey ? 'Meta+' : '') + key
  return bindings.get(chord)
}
