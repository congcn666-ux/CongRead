// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { createDropBridge } from '../../src/preload/drop'

afterEach(() => { vi.restoreAllMocks() })

function setup() {
  const target = document.createElement('main')
  target.className = 'library-page'
  const pathForFile = vi.fn((file: File) => file.name ? '/private/' + file.name : '')
  const bridge = createDropBridge(pathForFile)
  const add = vi.spyOn(window, 'addEventListener')
  const listener = vi.fn()
  const off = bridge.subscribe(listener)
  const handle = add.mock.calls.find(([name]) => name === 'drop')![1] as (event: DragEvent) => void
  const event = { target, isTrusted: true, preventDefault: vi.fn(), dataTransfer: {
    files: [new File([], 'a.txt'), new File([], ''), new File([], 'folder')],
  } }
  return { listener, bridge, pathForFile, off, event, handle: () => handle(event as unknown as DragEvent) }
}

it('隔离路径仅在受信放下回调内可消费一次，页面只收到数量', () => {
  const { listener, bridge, off, event, handle } = setup()
  listener.mockImplementationOnce(() => {
    expect(bridge.consume()).toEqual(['/private/a.txt', '/private/folder'])
    expect(bridge.consume()).toBeUndefined()
  })
  handle()
  expect(listener.mock.calls).toEqual([[2]])
  expect(event.preventDefault).toHaveBeenCalledOnce()
  handle()
  expect(bridge.consume()).toBeUndefined()
  off()
})

it('脚本合成放下和书架外事件均不解析路径', () => {
  const { listener, pathForFile, off, event, handle } = setup()
  event.isTrusted = false
  handle()
  event.isTrusted = true
  event.target.className = 'reader'
  handle()
  expect(pathForFile).not.toHaveBeenCalled()
  expect(listener).not.toHaveBeenCalled()
  off()
})
