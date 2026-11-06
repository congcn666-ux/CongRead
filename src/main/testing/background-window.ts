import type { BrowserWindow, BrowserWindowConstructorOptions, WebPreferences } from 'electron'
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import path from 'node:path'

interface BackgroundWindowOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly platform?: NodeJS.Platform
  readonly processId?: number
  readonly spawnHelper?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess
  readonly onPrepared?: () => void
}
type TestWindow = Pick<BrowserWindow, 'once' | 'removeListener' | 'isDestroyed' | 'getNativeWindowHandle' |
  'showInactive' | 'hide' | 'setOpacity' | 'setIgnoreMouseEvents'>
const ignoreError = () => undefined

/** Production windows retain Electron's defaults. Linux must avoid focusable:false's always-on-top behavior. */
export function backgroundTestWindowOptions(env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform): BrowserWindowConstructorOptions {
  return env.CONGREAD_E2E_MODE === '1' ? { show: false, ...(platform === 'linux' ? {} : { focusable: false }),
    ...(platform === 'win32' ? { opacity: 0 } : {}) } : {}
}

/** Hidden/occluded tests still need animation frames for virtualized reading restoration. */
export function backgroundTestWebPreferences(env: NodeJS.ProcessEnv = process.env): Pick<WebPreferences, 'backgroundThrottling'> {
  return env.CONGREAD_E2E_MODE === '1' ? { backgroundThrottling: false } : {}
}

function nativeScript(handle: bigint, processId: number): string {
  return `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CongReadBackgroundWindow {
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr window);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
  [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr window, uint command);
  [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] private static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);
  public static int Place(IntPtr target, uint owner, bool show) {
    uint actualOwner;
    if (!IsWindow(target) || GetWindowThreadProcessId(target, out actualOwner) == 0 || actualOwner != owner) return -1;
    IntPtr foreground = GetForegroundWindow();
    if (foreground == IntPtr.Zero || foreground == target) return 0;
    uint foregroundOwner;
    if (GetWindowThreadProcessId(foreground, out foregroundOwner) == 0 || foregroundOwner == owner) return 0;
    IntPtr next = GetWindow(foreground, 2);
    int count = 0;
    while (next != IntPtr.Zero && !IsWindowVisible(next) && count++ < 4096) next = GetWindow(next, 2);
    if (!show && next == target) return 1;
    if (!IsWindow(foreground) || GetForegroundWindow() != foreground) return 0;
    // SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE | SWP_NOOWNERZORDER. Only move the test window.
    uint flags = 0x0010 | 0x0002 | 0x0001 | 0x0200;
    if (show) flags |= 0x0040; // SWP_SHOWWINDOW: initial display and placement are one native operation.
    // Follow the foreground's z-order band. Inserting after an ordinary window also
    // removes any topmost status inherited while following a topmost foreground.
    if (SetWindowPos(target, foreground, 0, 0, 0, 0, flags)) return 1;
    uint ownerAfter;
    if (IsWindow(target) && GetWindowThreadProcessId(target, out ownerAfter) != 0 && ownerAfter == owner
      && (!IsWindow(foreground) || GetForegroundWindow() != foreground)) return 0;
    return -1;
  }
}
'@
$target = [IntPtr]::new([Int64]::Parse('${handle}'))
$owner = [uint32]${processId}
if ([CongReadBackgroundWindow]::Place($target, $owner, $false) -lt 0) { exit 1 }
[Console]::Out.WriteLine('ready')
[Console]::Out.Flush()
if ([Console]::In.ReadLine() -ne 'show') { exit 1 }
$shown = $false
while ($true) {
  $result = [CongReadBackgroundWindow]::Place($target, $owner, -not $shown)
  if ($result -lt 0) { break }
  if ($result -gt 0 -and -not $shown) {
    $shown = $true
    [Console]::Out.WriteLine('shown')
    [Console]::Out.Flush()
  }
  [Threading.Thread]::Sleep(100)
}
exit 1
`
}

/** E2E-only, fail closed on Windows: loss of the z-order guard hides the non-focusable test window. */
export function installBackgroundTestWindow(window: TestWindow, options: BackgroundWindowOptions = {}): () => void {
  const env = options.env ?? process.env, platform = options.platform ?? process.platform
  if (env.CONGREAD_E2E_MODE !== '1') { options.onPrepared?.(); return ignoreError }
  let disposed = false, ready = false, shown = false, prepared = false, helperReady = platform !== 'win32'
  let helper: ChildProcess | null = null, timer: ReturnType<typeof setTimeout> | undefined, output = ''
  const dispose = () => {
    if (disposed) return
    disposed = true; clearTimeout(timer)
    window.removeListener('ready-to-show', onReady); window.removeListener('closed', dispose)
    const child = helper; helper = null
    if (!child) return
    child.stdout?.removeListener('data', onData)
    child.stdout?.removeListener('error', fail); child.stdin?.removeListener('error', fail)
    child.removeListener('error', fail); child.removeListener('exit', fail)
    // A failed spawn/kill may emit error asynchronously. Keep a harmless sink through close.
    child.on('error', ignoreError); child.stdin?.on('error', ignoreError); child.stdout?.on('error', ignoreError)
    child.once('close', () => {
      child.removeListener('error', ignoreError)
      child.stdin?.removeListener('error', ignoreError); child.stdout?.removeListener('error', ignoreError)
    })
    try { child.kill() } catch { /* The target HWND/PID check also stops orphaned helpers. */ }
  }
  const fail = () => {
    if (disposed) return
    if (!window.isDestroyed()) { try { window.hide() } catch { /* Window destruction may race helper exit. */ } }
    dispose()
  }
  const show = () => {
    if (disposed || shown || !helperReady || (platform !== 'win32' && !ready)) return
    if (window.isDestroyed()) { dispose(); return }
    try {
      // Electron must show its widget too: a native HWND show alone leaves animation frames suspended.
      // On Windows this happens fully transparent and mouse-transparent until the native placement ACK.
      window.showInactive()
      if (platform === 'win32') helper?.stdin?.write('show\n')
      shown = true
    } catch { fail() }
  }
  const onReady = () => { ready = true; show() }
  const onData = (data: Buffer) => {
    if (disposed || prepared) return
    output += data.toString('utf8')
    if (output.length > 64) { fail(); return }
    while (output.includes('\n')) {
      const end = output.indexOf('\n'), message = output.slice(0, end).trim()
      output = output.slice(end + 1)
      if (message === 'ready' && !helperReady) {
        helperReady = true; clearTimeout(timer); show()
      } else if (message === 'shown' && helperReady && shown) {
        // Only load the renderer after its native window is already visible in the right z-order.
        if (window.isDestroyed()) { dispose(); return }
        try {
          window.setOpacity(1); window.setIgnoreMouseEvents(false)
          prepared = true; options.onPrepared?.()
        } catch { fail() }
      } else { fail(); return }
    }
  }
  window.once('ready-to-show', onReady); window.once('closed', dispose)
  if (platform === 'win32') {
    try {
      window.setOpacity(0); window.setIgnoreMouseEvents(true)
      const bytes = window.getNativeWindowHandle()
      const handle = bytes.length === 8 ? bytes.readBigUInt64LE() : bytes.length === 4 ? BigInt(bytes.readUInt32LE()) : 0n
      const processId = options.processId ?? process.pid
      if (handle <= 0n || handle > 0x7fff_ffff_ffff_ffffn || !Number.isSafeInteger(processId) || processId < 1 || processId > 0xffff_ffff) throw new Error('Invalid test window')
      const command = path.win32.join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      helper = (options.spawnHelper ?? spawn)(command, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
        Buffer.from(nativeScript(handle, processId), 'utf16le').toString('base64')],
      { windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'] })
      helper.once('error', fail); helper.once('exit', fail)
      helper.stdout?.on('data', onData); helper.stdout?.on('error', fail); helper.stdin?.on('error', fail)
      if (!helper.stdout || !helper.stdin) { fail(); return dispose }
      timer = setTimeout(fail, 10_000)
      timer.unref()
    } catch { fail() }
  } else options.onPrepared?.()
  return dispose
}
