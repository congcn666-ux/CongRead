import { _electron as electron, expect, test } from '@playwright/test'
import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'

const root = path.resolve(__dirname, '../..'), packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string
const run = promisify(execFile)
interface NativeWindowState { readonly foreground: string; readonly nextVisible: string; readonly stable: boolean }

/** Read only HWNDs and visibility. Never read titles, activate windows or construct a foreground fixture. */
async function nativeState(): Promise<NativeWindowState> {
  const script = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CongReadWindowProbe {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr window, uint command);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
}
'@
$foreground = [CongReadWindowProbe]::GetForegroundWindow()
$next = [CongReadWindowProbe]::GetWindow($foreground, 2)
$count = 0
while ($next -ne [IntPtr]::Zero -and -not [CongReadWindowProbe]::IsWindowVisible($next) -and $count -lt 4096) {
  $next = [CongReadWindowProbe]::GetWindow($next, 2)
  $count++
}
[pscustomobject]@{ foreground = $foreground.ToInt64().ToString(); nextVisible = $next.ToInt64().ToString();
  stable = ([CongReadWindowProbe]::GetForegroundWindow() -eq $foreground) } | ConvertTo-Json -Compress
`
  const command = path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const { stdout } = await run(command, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, timeout: 10_000 })
  return JSON.parse(stdout.trim()) as NativeWindowState
}

test('测试窗不可聚焦且不成为原生前台，位于当前前台之后的首个可见层', async ({}, info) => {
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
    const behindCurrentForeground = async () => {
      const state = await nativeState()
      return state.stable && state.foreground !== '0' && state.foreground !== target && state.nextVisible === target
    }
    // GW_HWNDNEXT may include invisible Windows helpers; the asserted layer is the next visible window.
    // The user may switch foreground windows freely; only stable samples of the current foreground count.
    await expect.poll(behindCurrentForeground, { timeout: 10_000 }).toBe(true)
    await page.getByRole('button', { name: '选择 TXT 文件', exact: true }).click()
    expect(await app.evaluate(({ BrowserWindow }) => ({ focusable: BrowserWindow.getAllWindows()[0].isFocusable(),
      focused: BrowserWindow.getAllWindows()[0].isFocused() }))).toEqual({ focusable: false, focused: false })
    await expect.poll(behindCurrentForeground, { timeout: 10_000 }).toBe(true)
  } finally { await app.close() }
})
