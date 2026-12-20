import { _electron as electron, expect, test } from '@playwright/test'
import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'

const root = path.resolve(__dirname, '../..'), packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string
const run = promisify(execFile)
interface NativeWindowState { readonly foreground: string; readonly nextVisible: string; readonly stable: boolean }

/** Read only HWNDs and visibility. Never read titles, activate windows or construct a foreground fixture. */
async function nativeState(target: string): Promise<NativeWindowState> {
  const script = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CongReadWindowProbe {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern IntPtr GetShellWindow();
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr window, uint command);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
}
'@
$foreground = [CongReadWindowProbe]::GetForegroundWindow()
$next = [CongReadWindowProbe]::GetWindow([IntPtr]::new([Int64]::Parse('${target}')), 2)
$count = 0
while ($next -ne [IntPtr]::Zero -and -not [CongReadWindowProbe]::IsWindowVisible($next) -and $count -lt 4096) {
  $next = [CongReadWindowProbe]::GetWindow($next, 2)
  $count++
}
if ($next -eq [CongReadWindowProbe]::GetShellWindow()) { $next = [IntPtr]::Zero }
[pscustomobject]@{ foreground = $foreground.ToInt64().ToString(); nextVisible = $next.ToInt64().ToString();
  stable = ([CongReadWindowProbe]::GetForegroundWindow() -eq $foreground) } | ConvertTo-Json -Compress
`
  const command = path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const { stdout } = await run(command, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, timeout: 10_000 })
  return JSON.parse(stdout.trim()) as NativeWindowState
}

/** Terminate only this test app's guard, verified by parent PID and encoded target HWND/PID. */
async function stopTestGuard(owner: number, target: string): Promise<void> {
  if (!Number.isSafeInteger(owner) || owner < 1 || owner > 0xffff_ffff || !/^[1-9]\d*$/.test(target)
    || BigInt(target) > 0x7fff_ffff_ffff_ffffn) throw new Error('Invalid test guard identity')
  const script = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$guards = @(Get-CimInstance Win32_Process -Filter "ParentProcessId = ${owner} AND Name = 'powershell.exe'" | Where-Object {
  if ($_.CommandLine -match '(?i)"?-EncodedCommand"?\\s+"?([A-Za-z0-9+/=]+)') {
    $source = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($Matches[1]))
    $source.Contains('public static class CongReadBackgroundWindow') -and
      $source.Contains("[Int64]::Parse('${target}')") -and $source.Contains('$owner = [uint32]${owner}')
  }
})
if ($guards.Count -ne 1) { throw 'Expected exactly one verified test guard' }
Stop-Process -Id $guards[0].ProcessId -Force -ErrorAction Stop
`
  const command = path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  await run(command, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, timeout: 10_000 })
}

test('测试窗不可聚焦并持续位于最底层，保护进程退出后隐藏', async ({}, info) => {
  test.skip(process.platform !== 'win32', 'Win32原生z序验证只适用于Windows')
  test.setTimeout(60_000)
  const app = await electron.launch({ executablePath, args: packaged ? [] : [root], env: { ...process.env,
    CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: info.outputPath('user-data'),
    CONGREAD_E2E_IMPORT_PATH: path.join(root, 'tests', 'fixtures', '长夜样书.txt') } })
  try {
    const page = await app.firstWindow(); await page.waitForLoadState('domcontentloaded')
    await expect.poll(() => app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]
      return window ? { visible: window.isVisible(), focusable: window.isFocusable(), focused: window.isFocused(),
        opacity: window.getOpacity(), backgroundThrottling: window.webContents.backgroundThrottling } : null
    }), { timeout: 15_000 }).toEqual({ visible: true, focusable: false, focused: false, opacity: 1, backgroundThrottling: false })
    const target = await app.evaluate(({ BrowserWindow }) => {
      const handle = BrowserWindow.getAllWindows()[0].getNativeWindowHandle()
      return (handle.length === 8 ? handle.readBigUInt64LE() : BigInt(handle.readUInt32LE())).toString()
    })
    const atBottom = async () => {
      const state = await nativeState(target)
      return state.stable && state.foreground !== '0' && state.foreground !== target && state.nextVisible === '0'
    }
    // GW_HWNDNEXT may include invisible Windows helpers; no visible application may be below the test window.
    // The user may switch foreground windows freely; only stable samples of the current foreground count.
    for (let sample = 0; sample < 3; sample++) {
      await expect.poll(atBottom, { timeout: 10_000 }).toBe(true)
    }
    await page.getByRole('button', { name: '选择电子书', exact: true }).click()
    expect(await app.evaluate(({ BrowserWindow }) => ({ focusable: BrowserWindow.getAllWindows()[0].isFocusable(),
      focused: BrowserWindow.getAllWindows()[0].isFocused() }))).toEqual({ focusable: false, focused: false })
    await expect.poll(atBottom, { timeout: 10_000 }).toBe(true)
    // Real helper exit is exercised here; message-pump stalls are covered by the fake-clock watchdog tests.
    await stopTestGuard(await app.evaluate(() => process.pid), target)
    await expect.poll(() => app.evaluate(({ BrowserWindow }) => ({
      visible: BrowserWindow.getAllWindows()[0].isVisible(), focused: BrowserWindow.getAllWindows()[0].isFocused(),
    })), { timeout: 5_000 }).toEqual({ visible: false, focused: false })
  } finally { await app.close() }
})
