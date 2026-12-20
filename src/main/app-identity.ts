import { existsSync } from 'node:fs'
import path from 'node:path'

export type AppChannel = 'dev' | 'release'

export interface AppIdentity {
  readonly channel: AppChannel
  readonly appName: 'CongRead Dev' | 'CongRead'
  readonly windowTitle: 'CongRead Dev' | 'CongRead'
  readonly userDataDirName: 'CongRead Dev' | 'CongRead'
  readonly appUserModelId: 'com.congread.dev' | 'com.squirrel.CongRead.CongRead'
  readonly iconFileName: 'icon-dev.ico' | 'icon.ico'
  readonly autoUpdateEnabledByDefault: boolean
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
  userDataDirName: 'CongRead Dev',
  appUserModelId: 'com.congread.dev',
  iconFileName: 'icon-dev.ico',
  autoUpdateEnabledByDefault: false,
})

const RELEASE_IDENTITY: AppIdentity = Object.freeze({
  channel: 'release',
  appName: 'CongRead',
  windowTitle: 'CongRead',
  userDataDirName: 'CongRead',
  appUserModelId: 'com.squirrel.CongRead.CongRead',
  iconFileName: 'icon.ico',
  autoUpdateEnabledByDefault: true,
})

export function resolveAppIdentity(input: ResolveAppIdentityInput): AppIdentity {
  const env = input.env ?? {}
  const channelOverride = env.CONGREAD_APP_CHANNEL?.trim().toLowerCase()
  if (channelOverride === 'dev') return DEV_IDENTITY
  // Only allow simulating release channel during isolated E2E runs targeting a temporary appData root.
  if (
    env.CONGREAD_E2E_MODE === '1' &&
    Boolean(env.CONGREAD_E2E_APP_DATA_ROOT?.trim()) &&
    env.CONGREAD_E2E_CHANNEL?.trim().toLowerCase() === 'release'
  ) {
    return RELEASE_IDENTITY
  }
  if (!input.isPackaged || Boolean(input.devServerUrl)) {
    return DEV_IDENTITY
  }
  return RELEASE_IDENTITY
}

export function resolveAppUserDataPath(
  identity: AppIdentity,
  options: {
    readonly defaultAppData: string
    readonly env?: Readonly<Record<string, string | undefined>>
  },
): string {
  const env = options.env ?? {}
  if (env.CONGREAD_E2E_MODE === '1') {
    const explicitUserData = env.CONGREAD_E2E_USER_DATA?.trim()
    if (explicitUserData) return path.resolve(explicitUserData)
    const isolatedRoot = env.CONGREAD_E2E_APP_DATA_ROOT?.trim()
    if (isolatedRoot) return path.join(path.resolve(isolatedRoot), identity.userDataDirName)
  }
  return path.join(path.resolve(options.defaultAppData), identity.userDataDirName)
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
    getPath(name: 'appData'): string
    setPath(name: 'userData', value: string): void
  },
  identity: AppIdentity,
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  electronApp.setName(identity.appName)
  const userDataPath = resolveAppUserDataPath(identity, {
    defaultAppData: electronApp.getPath('appData'),
    env,
  })
  electronApp.setPath('userData', userDataPath)
  if (platform === 'win32') {
    electronApp.setAppUserModelId(identity.appUserModelId)
  }
  return userDataPath
}
