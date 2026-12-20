import { existsSync } from 'node:fs'
import path from 'node:path'

export type AppChannel = 'dev' | 'release'

export interface AppIdentity {
  readonly channel: AppChannel
  readonly appName: 'CongRead Dev' | 'CongRead'
  readonly windowTitle: 'CongRead Dev' | 'CongRead'
  readonly appUserModelId: 'com.congread.dev' | 'com.squirrel.CongRead.CongRead'
  readonly iconFileName: 'icon-dev.ico' | 'icon.ico'
}

export interface ResolveAppIdentityInput {
  readonly isPackaged: boolean
  readonly devServerUrl?: string
  readonly env?: Readonly<Record<string, string | undefined>>
}

const DEV_IDENTITY: AppIdentity = Object.freeze({
  channel: 'dev',
  appName: 'CongRead Dev',
  windowTitle: 'CongRead Dev',
  appUserModelId: 'com.congread.dev',
  iconFileName: 'icon-dev.ico',
})

const RELEASE_IDENTITY: AppIdentity = Object.freeze({
  channel: 'release',
  appName: 'CongRead',
  windowTitle: 'CongRead',
  appUserModelId: 'com.squirrel.CongRead.CongRead',
  iconFileName: 'icon.ico',
})

export function resolveAppIdentity(input: ResolveAppIdentityInput): AppIdentity {
  const channelOverride = input.env?.CONGREAD_APP_CHANNEL?.trim().toLowerCase()
  if (!input.isPackaged || Boolean(input.devServerUrl) || channelOverride === 'dev') {
    return DEV_IDENTITY
  }
  return RELEASE_IDENTITY
}

export function resolveAppIconPath(
  identity: AppIdentity,
  locations: { readonly resourcesPath: string; readonly appPath: string; readonly mainDir: string },
  fileExists: (filePath: string) => boolean = existsSync,
): string | undefined {
  const candidates = [
    path.join(locations.resourcesPath, identity.iconFileName),
    path.join(locations.appPath, 'assets', identity.iconFileName),
    path.join(locations.mainDir, '../../assets', identity.iconFileName),
  ]
  return candidates.find((candidate) => fileExists(candidate))
}

export function applyAppIdentity(
  electronApp: {
    setName(name: string): void
    setAppUserModelId(id: string): void
  },
  identity: AppIdentity,
  platform: NodeJS.Platform = process.platform,
): void {
  electronApp.setName(identity.appName)
  if (platform === 'win32') {
    electronApp.setAppUserModelId(identity.appUserModelId)
  }
}
