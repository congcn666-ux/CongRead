// @vitest-environment node
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import type { BrowserWindow } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { backgroundTestWindowOptions, backgroundTestWebPreferences, installBackgroundTestWindow } from '../../src/main/testing/background-window'

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })
function fixture(platform: NodeJS.Platform = 'win32', enabled = true) {
  const window = Object.assign(new EventEmitter(), { isDestroyed: vi.fn(() => false),
    getNativeWindowHandle: vi.fn(() => { const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(1234n); return bytes }),
    showInactive: vi.fn(), hide: vi.fn(), setOpacity: vi.fn(), setIgnoreMouseEvents: vi.fn() })
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stdin: new PassThrough(), kill: vi.fn(() => true) })
  const spawnHelper = vi.fn(() => child as unknown as ChildProcess)
  const options = { env: { CONGREAD_E2E_MODE: enabled ? '1' : '0', SystemRoot: 'C:\\Windows' }, platform, processId: 42, spawnHelper }
  return { window, child, spawnHelper, options, install: () => installBackgroundTestWindow(window as unknown as BrowserWindow, options) }
}
describe('测试窗口后台隔离', () => {
  it('只对精确E2E标记隐藏创建、禁用聚焦，普通启动保留默认行为', () => {
    for (const marker of [undefined, '', '0', 'true']) expect(backgroundTestWindowOptions({ CONGREAD_E2E_MODE: marker }, 'win32')).toEqual({})
    expect(backgroundTestWindowOptions({ CONGREAD_E2E_MODE: '1' }, 'win32')).toEqual({ show: false, focusable: false, opacity: 0 })
    expect(backgroundTestWindowOptions({ CONGREAD_E2E_MODE: '1' }, 'linux')).toEqual({ show: false })
    const f = fixture('win32', false), dispose = f.install()
    f.window.emit('ready-to-show'); dispose()
    expect(f.spawnHelper).not.toHaveBeenCalled(); expect(f.window.showInactive).not.toHaveBeenCalled()
    expect(f.window.eventNames()).toEqual([])
  })

  it('仅E2E关闭后台动画/计时器节流，不返回任何安全首选项覆盖', () => {
    for (const marker of [undefined, '', '0', 'true']) expect(backgroundTestWebPreferences({ CONGREAD_E2E_MODE: marker })).toEqual({})
    expect(backgroundTestWebPreferences({ CONGREAD_E2E_MODE: '1' })).toEqual({ backgroundThrottling: false })
  })

  it('Windows原生显示确认后才准备renderer，其他平台和普通启动立即准备', () => {
    const f = fixture(), onPrepared = vi.fn()
    const dispose = installBackgroundTestWindow(f.window as unknown as BrowserWindow, { ...f.options, onPrepared })
    expect(onPrepared).not.toHaveBeenCalled()
    expect(f.window.setOpacity).toHaveBeenLastCalledWith(0)
    expect(f.window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true)
    f.child.stdout.write('ready\n'); expect(onPrepared).not.toHaveBeenCalled()
    expect(f.window.showInactive).toHaveBeenCalledOnce()
    expect(f.window.setOpacity).not.toHaveBeenCalledWith(1)
    expect(f.window.setIgnoreMouseEvents).not.toHaveBeenCalledWith(false)
    expect(f.child.stdin.read()?.toString()).toBe('show\n')
    f.child.stdout.write('shown\n'); expect(onPrepared).toHaveBeenCalledOnce()
    expect(f.window.setOpacity).toHaveBeenLastCalledWith(1)
    expect(f.window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false)
    expect(f.window.setIgnoreMouseEvents.mock.invocationCallOrder.at(-1)).toBeLessThan(onPrepared.mock.invocationCallOrder[0])
    f.child.stdout.write('heartbeat\n'); expect(onPrepared).toHaveBeenCalledOnce()
    dispose()
    for (const other of [fixture('darwin'), fixture('win32', false)]) {
      const prepare = vi.fn()
      installBackgroundTestWindow(other.window as unknown as BrowserWindow, { ...other.options, onPrepared: prepare })()
      expect(prepare).toHaveBeenCalledOnce(); expect(other.spawnHelper).not.toHaveBeenCalled()
    }
  })

  it('辅助失败不加载renderer，避免失去保护的测试窗口被操作', () => {
    const f = fixture(), onPrepared = vi.fn()
    installBackgroundTestWindow(f.window as unknown as BrowserWindow, { ...f.options, onPrepared })
    f.child.emit('error', new Error('unavailable'))
    expect(onPrepared).not.toHaveBeenCalled()
  })

  it('其他平台仅在ready后showInactive且窗口关闭清理监听', () => {
    const f = fixture('darwin'); f.install()
    expect(f.window.showInactive).not.toHaveBeenCalled(); expect(f.spawnHelper).not.toHaveBeenCalled()
    f.window.emit('ready-to-show'); expect(f.window.showInactive).toHaveBeenCalledOnce()
    f.window.emit('closed'); expect(f.window.eventNames()).toEqual([])
  })

  it('Windows隐藏非交互辅助仅下沉测试窗到最底层，排除无前台/自身/同PID/销毁', () => {
    const f = fixture(), dispose = f.install(), [command, args, options] = f.spawnHelper.mock.calls[0] as unknown as [string, string[], object]
    expect(command).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
    expect(args.slice(0, 4)).toEqual(['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand'])
    expect(options).toEqual({ windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'] })
    const script = Buffer.from(args[4], 'base64').toString('utf16le')
    expect(script).toContain('0x0010 | 0x0002 | 0x0001 | 0x0200')
    expect(script).toContain('if (show) flags |= 0x0040')
    expect(script).toContain('if (!show && (next == IntPtr.Zero || next == GetShellWindow())) return 1')
    expect(script).toContain('(!IsWindow(foreground) || GetForegroundWindow() != foreground)) return 0')
    expect(script).toContain('SetWindowPos(target, HWND_BOTTOM,')
    expect(script).toContain('foreground == IntPtr.Zero || foreground == target')
    expect(script).toContain('foregroundOwner == owner')
    expect(script).toContain('actualOwner != owner')
    expect(script).toContain('!IsWindow(target)')
    expect(script).toContain('SetWinEventHook(0x0003, 0x0003, IntPtr.Zero, foregroundChanged, 0, 0, 0)')
    expect(script).toContain('private static readonly WinEvent foregroundChanged')
    expect(script).toContain('SetTimer(IntPtr.Zero, UIntPtr.Zero, 100, IntPtr.Zero)')
    expect(script).toContain('GetMessage(out message, IntPtr.Zero, 0, 0)')
    expect(script).toContain('if (!failed && shown && ++ticks % 5 == 0) Send("heartbeat")')
    expect(script).toContain('KillTimer(IntPtr.Zero, timer)')
    expect(script).toContain('UnhookWinEvent(hook)')
    expect(script).not.toMatch(/Thread\]|Task\.Run|System\.Threading\.Timer|SWP_ASYNCWINDOWPOS/)
    expect(script).not.toMatch(/SetForegroundWindow|GetWindowText|ShowWindow|EnumWindows|SetWindowPos\(foreground|new IntPtr\(-1\)/)
    dispose()
  })

  it.each(['window-first', 'helper-first'] as const)('%s：透明准备Electron显示生命周期，native确认前不会变为不透明', (order) => {
    const f = fixture(), dispose = f.install()
    if (order === 'window-first') f.window.emit('ready-to-show')
    else f.child.stdout.write('rea')
    expect(f.window.showInactive).not.toHaveBeenCalled()
    if (order === 'window-first') f.child.stdout.write('ready\n')
    else { f.child.stdout.write('dy\n'); f.window.emit('ready-to-show') }
    expect(f.window.showInactive).toHaveBeenCalledOnce()
    expect(f.window.setOpacity).toHaveBeenLastCalledWith(0)
    expect(f.window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true)
    expect(f.child.stdin.read()?.toString()).toBe('show\n')
    f.child.stdout.write('shown\n')
    expect(f.window.setOpacity).toHaveBeenLastCalledWith(1)
    expect(f.window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false)
    dispose(); dispose()
    expect(f.child.kill).toHaveBeenCalledOnce(); expect(f.child.stdout.listenerCount('data')).toBe(0)
    f.child.emit('close'); expect(f.child.listenerCount('error')).toBe(0)
  })

  it.each(['throw', 'error', 'exit', 'timeout', 'bad-output'] as const)('辅助%s时隐藏窗口、终止辅助并清理，晚到ready不能弹窗', (failure) => {
    vi.useFakeTimers()
    const f = fixture()
    if (failure === 'throw') f.spawnHelper.mockImplementation(() => { throw new Error('spawn failure') })
    f.install(); f.window.emit('ready-to-show')
    if (failure === 'error') f.child.emit('error', new Error('spawn failure'))
    if (failure === 'exit') f.child.emit('exit', 1)
    if (failure === 'timeout') vi.advanceTimersByTime(10_000)
    if (failure === 'bad-output') f.child.stdout.write('unexpected\n')
    expect(f.window.hide).toHaveBeenCalledOnce(); expect(f.window.showInactive).not.toHaveBeenCalled()
    expect(f.window.eventNames()).toEqual([]); expect(vi.getTimerCount()).toBe(0)
    if (failure !== 'throw') expect(f.child.kill).toHaveBeenCalledOnce()
    f.child.stdout.write('ready\n'); f.window.emit('ready-to-show')
    expect(f.window.showInactive).not.toHaveBeenCalled()
  })

  it('显示后辅助故障也隐藏窗口，stdin错误不会成为未处理异常', () => {
    const f = fixture(); f.install(); f.window.emit('ready-to-show'); f.child.stdout.write('ready\nshown\n')
    expect(f.child.stdin.read()?.toString()).toBe('show\n')
    f.child.stdin.emit('error', new Error('pipe closed'))
    expect(f.window.hide).toHaveBeenCalledOnce(); expect(f.child.kill).toHaveBeenCalledOnce()
    expect(() => f.child.emit('error', new Error('late helper failure'))).not.toThrow()
  })

  it.each(['exit', 'error', 'stdout-error', 'closed'] as const)('已经不透明后%s清理心跳，后续输出不能恢复窗口', (event) => {
    vi.useFakeTimers()
    const f = fixture(); f.install(); f.child.stdout.write('ready\nshown\nheartbeat\n')
    if (event === 'exit') f.child.emit('exit', 1)
    else if (event === 'error') f.child.emit('error', new Error('helper failure'))
    else if (event === 'stdout-error') f.child.stdout.emit('error', new Error('pipe failure'))
    else { f.window.isDestroyed.mockReturnValue(true); f.window.emit('closed') }
    expect(f.window.hide).toHaveBeenCalledTimes(event === 'closed' ? 0 : 1)
    expect(f.child.kill).toHaveBeenCalledOnce(); expect(vi.getTimerCount()).toBe(0)
    f.child.stdout.write('heartbeat\n'); vi.advanceTimersByTime(10_000)
    expect(f.window.showInactive).toHaveBeenCalledOnce()
    expect(f.window.eventNames()).toEqual([])
  })

  it('ready不延长固定启动期限，缺少shown时仍透明穿透并在10秒隐藏终止', () => {
    vi.useFakeTimers()
    const f = fixture(), onPrepared = vi.fn()
    installBackgroundTestWindow(f.window as unknown as BrowserWindow, { ...f.options, onPrepared })
    vi.advanceTimersByTime(9_000); f.child.stdout.write('ready\n')
    vi.advanceTimersByTime(999)
    expect(f.window.hide).not.toHaveBeenCalled()
    expect(f.window.setOpacity).toHaveBeenLastCalledWith(0)
    expect(f.window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true)
    vi.advanceTimersByTime(1)
    expect(f.window.hide).toHaveBeenCalledOnce(); expect(f.child.kill).toHaveBeenCalledOnce()
    f.child.stdout.write('shown\nheartbeat\n')
    expect(onPrepared).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0)
  })

  it('完整心跳支持分片和批量，并持续更新2秒失联期限', () => {
    vi.useFakeTimers()
    const f = fixture(), dispose = f.install()
    f.child.stdout.write('ready\nshown\n')
    vi.advanceTimersByTime(1_500); f.child.stdout.write('heart')
    vi.advanceTimersByTime(499); f.child.stdout.write('beat\n' + 'heartbeat\n'.repeat(12))
    vi.advanceTimersByTime(1_999)
    expect(f.window.hide).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(1)
    f.child.stdout.write('heartbeat\n'); vi.advanceTimersByTime(1_999)
    expect(f.window.hide).not.toHaveBeenCalled()
    dispose(); expect(vi.getTimerCount()).toBe(0)
    f.child.stdout.write('heartbeat\n'); vi.advanceTimersByTime(10_000)
    expect(f.window.hide).not.toHaveBeenCalled(); expect(f.child.kill).toHaveBeenCalledOnce()
  })

  it.each(['silent', 'partial'] as const)('显示后辅助%s而不退出时失联隐藏，晚到心跳无法恢复', (failure) => {
    vi.useFakeTimers()
    const f = fixture(); f.install(); f.child.stdout.write('ready\nshown\n')
    vi.advanceTimersByTime(1_999)
    if (failure === 'partial') f.child.stdout.write('heart')
    expect(f.window.hide).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(f.window.hide).toHaveBeenCalledOnce(); expect(f.child.kill).toHaveBeenCalledOnce()
    f.child.stdout.write('heartbeat\n'); f.window.emit('ready-to-show')
    expect(f.window.showInactive).toHaveBeenCalledOnce()
    expect(f.child.stdout.listenerCount('data')).toBe(0); expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['unexpected\n', 'ready\n', 'shown\n', 'x'.repeat(65), ' '.repeat(65) + 'heartbeat\n'])(
    '显示后非法或重复协议%j也会隐藏终止', (message) => {
      vi.useFakeTimers()
      const f = fixture(); f.install(); f.child.stdout.write('ready\nshown\n')
      f.child.stdout.write(message)
      expect(f.window.hide).toHaveBeenCalledOnce(); expect(f.child.kill).toHaveBeenCalledOnce()
      expect(vi.getTimerCount()).toBe(0)
    })

  it('shown前不接受心跳，避免存活信号冒充正确定位', () => {
    vi.useFakeTimers()
    const f = fixture(); f.install(); f.child.stdout.write('ready\nheartbeat\n')
    expect(f.window.setOpacity).not.toHaveBeenCalledWith(1)
    expect(f.window.hide).toHaveBeenCalledOnce(); expect(vi.getTimerCount()).toBe(0)
  })

  it('窗口在ready之前销毁时终止辅助、清理超时且不显示或隐藏已销毁窗口', () => {
    vi.useFakeTimers()
    const f = fixture(); f.install(); f.window.isDestroyed.mockReturnValue(true); f.window.emit('closed')
    f.child.stdout.write('ready\n'); vi.advanceTimersByTime(10_000)
    expect(f.child.kill).toHaveBeenCalledOnce(); expect(f.window.hide).not.toHaveBeenCalled()
    expect(f.window.showInactive).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0)
  })
})
