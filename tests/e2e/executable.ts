import { expect, type ElectronApplication } from '@playwright/test'
import path from 'node:path'

export interface E2eLaunchTarget {
  readonly packaged: boolean
  readonly executablePath: string
  readonly args: readonly string[]
}

export function resolveE2eLaunch(
  env: Readonly<Record<string, string | undefined>> = process.env,
  root = path.resolve(__dirname, '../..'),
  arch = process.arch,
  devElectron?: string,
): E2eLaunchTarget {
  const binary = env.CONGREAD_E2E_BINARY?.trim()
  if (binary) {
    return { packaged: true, executablePath: binary, args: [] }
  }
  if (env.CONGREAD_E2E_PACKAGED === '1') {
    return {
      packaged: true,
      executablePath: path.join(root, 'out', `CongRead-win32-${arch}`, 'CongRead.exe'),
      args: [],
    }
  }
  return {
    packaged: false,
    executablePath: devElectron ?? (require('electron') as unknown as string),
    args: [root],
  }
}

export function expectedPackagedAsarPath(executablePath: string): string {
  return path.join(path.dirname(path.resolve(executablePath)), 'resources', 'app.asar')
}

export async function assertPackagedLaunch(app: ElectronApplication, target: E2eLaunchTarget): Promise<void> {
  if (!target.packaged) return
  const info = await app.evaluate(({ app: electronApp }) => ({
    isPackaged: electronApp.isPackaged,
    appPath: electronApp.getAppPath(),
    execPath: process.execPath,
  }))
  expect(info.isPackaged).toBe(true)
  expect(path.resolve(info.appPath).toLowerCase()).toBe(expectedPackagedAsarPath(target.executablePath).toLowerCase())
  expect(path.resolve(info.execPath).toLowerCase()).toBe(path.resolve(target.executablePath).toLowerCase())
}
