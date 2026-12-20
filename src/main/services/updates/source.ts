import type { App } from 'electron'
import { stat } from 'node:fs/promises'
import { win32 as path } from 'node:path'
import { verifyWindowsSignature } from './authenticode'
import { isStableVersion, isUpdateOrigin, stablePath, type StableRelease } from './policy'

export interface UpdateFixture {
  readonly manifest: string
  readonly installer?: Uint8Array
}

export type UpdateSource =
  | { readonly kind: 'disabled' }
  | { readonly kind: 'mock'; readonly data: UpdateFixture }
  | { readonly kind: 'stable'; readonly feed: string; readonly signerSha256: string }

interface UpdateContext {
  readonly packaged: boolean
  readonly development: boolean
  readonly testing: boolean
  readonly platform: string
  readonly arch: string
  readonly executable: string
  readonly version: string
  readonly release: StableRelease | null
}

function mockSource(fixture: UpdateFixture): UpdateSource {
  // Only copy fixture bytes. Do not accept alternate endpoints, paths or request callbacks.
  return { kind: 'mock', data: {
    manifest: fixture.manifest,
    installer: fixture.installer && new Uint8Array(fixture.installer),
  } }
}

export async function selectUpdateSource(context: UpdateContext, fixture?: UpdateFixture): Promise<UpdateSource> {
  const { packaged, development, testing, platform, arch, executable, version, release } = context
  if (fixture) return mockSource(fixture)
  if (!packaged || development || testing || !release || platform !== 'win32' || arch !== 'x64' ||
      release.platform !== platform || release.arch !== arch || release.channel !== 'stable' ||
      !isStableVersion(version)) return { kind: 'disabled' }

  const { feed, signerSha256 } = release
  if (typeof feed !== 'string' || !feed.endsWith(stablePath) ||
      !isUpdateOrigin(feed.slice(0, -stablePath.length)) || !/^[A-F0-9]{64}$/.test(signerSha256)) {
    return { kind: 'disabled' }
  }

  // A portable ZIP can also contain a signed executable. Require the Squirrel install layout.
  const dir = path.dirname(executable)
  if (!path.isAbsolute(executable) || path.basename(executable).toLowerCase() !== 'congread.exe' ||
      path.basename(dir) !== 'app-' + version) return { kind: 'disabled' }
  try {
    const updater = await stat(path.join(dir, '..', 'Update.exe'))
    if (updater.isFile() && await verifyWindowsSignature(executable, signerSha256)) {
      return { kind: 'stable', feed, signerSha256 }
    }
  } catch {
    // Missing installation or unavailable trust provider must not interrupt offline reading.
  }
  return { kind: 'disabled' }
}

/** Resolve lazily when checking for updates. Only the main-process build supplies the feed. */
export function resolveAppUpdateSource(app: Pick<App, 'isPackaged' | 'getVersion'>, fixture?: UpdateFixture) {
  const env = process.env
  return selectUpdateSource({
    packaged: app.isPackaged,
    development: Boolean(MAIN_WINDOW_VITE_DEV_SERVER_URL) || env.NODE_ENV === 'development' ||
      env.CONGREAD_APP_CHANNEL?.trim().toLowerCase() === 'dev',
    testing: env.CONGREAD_E2E_MODE === '1' || env.NODE_ENV === 'test' || Boolean(env.VITEST),
    platform: process.platform,
    arch: process.arch,
    executable: process.execPath,
    version: app.getVersion(),
    release: CONGREAD_STABLE_RELEASE,
  }, fixture)
}
