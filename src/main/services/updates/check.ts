import type { App, IpcMain, IpcMainInvokeEvent } from 'electron'
import { AppError, asResult } from '../errors'
import { assertTrustedSender } from '../../ipc/trusted-sender'
import { V1_IPC_CHANNELS } from '../../../shared/ipc'
import type { UpdatesCheckRequest, UpdatesDecideRequest } from '../../../shared/ipc'
import {
  compareAppVersions, DEFAULT_UPDATE_SETTINGS, isAppVersion, isStableVersion, isUpdatePromptSnapshot, isUpdateRelease, isUpdateSettings,
  type UpdateCheckResult, type UpdateErrorCode, type UpdateSettings,
} from '../../../shared/updates'
import { validateV1IpcRequest } from '../../../shared/validation'
import { createUpdatePrompt } from './prompt'
import { resolveAppUpdateSource, type UpdateFixture, type UpdateSource } from './source'

const MANIFEST_NAME = 'latest.json'
const MANIFEST_BYTES = 65_536
const CHECK_TIMEOUT_MS = 10_000

type ManifestResponse = { readonly status: number; readonly body: string }
type FetchManifest = (feed: string, signal: AbortSignal) => Promise<ManifestResponse>

export interface UpdateCheckInput {
  readonly initiatedBy: UpdatesCheckRequest['initiatedBy']
  readonly currentVersion: string
  readonly settings: UpdateSettings
  readonly resolveSource: () => Promise<UpdateSource>
  readonly fetchManifest?: FetchManifest
}

function result(currentVersion: string, state: UpdateCheckResult['state'], error: UpdateErrorCode | null = null,
  release: UpdateCheckResult['release'] = null): UpdateCheckResult {
  const version = isAppVersion(currentVersion) ? currentVersion : '0.0.0'
  return { state, currentVersion: version, release, error }
}

function failed(currentVersion: string, error: UpdateErrorCode): UpdateCheckResult {
  return result(currentVersion, 'failed', error)
}

function interpretManifest(body: string, currentVersion: string, signerSha256: string | null): UpdateCheckResult {
  let parsed: unknown
  try { parsed = JSON.parse(body) } catch { return failed(currentVersion, 'MANIFEST_REJECTED') }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return failed(currentVersion, 'MANIFEST_REJECTED')
  const value = parsed as Record<string, unknown>
  const keys = Object.keys(value)
  if (keys.length !== 5 || !['version', 'summary', 'bytes', 'sha256', 'signerSha256'].every(key => Object.hasOwn(value, key))) {
    return failed(currentVersion, 'MANIFEST_REJECTED')
  }
  if (typeof value.sha256 !== 'string' || !/^[a-fA-F0-9]{64}$/.test(value.sha256) ||
      typeof value.signerSha256 !== 'string' || !/^[a-fA-F0-9]{64}$/.test(value.signerSha256)) {
    return failed(currentVersion, 'MANIFEST_REJECTED')
  }
  if (signerSha256 && value.signerSha256.toUpperCase() !== signerSha256) return failed(currentVersion, 'SIGNATURE_REJECTED')
  const release = { version: value.version, summary: value.summary, bytes: value.bytes }
  if (!isUpdateRelease(release) || !isStableVersion(release.version)) return failed(currentVersion, 'MANIFEST_REJECTED')
  if (compareAppVersions(isAppVersion(currentVersion) ? currentVersion : '0.0.0', release.version) >= 0) {
    return result(currentVersion, 'current')
  }
  return result(currentVersion, 'available', null, release)
}

async function defaultFetch(feed: string, signal: AbortSignal): Promise<ManifestResponse> {
  const url = new URL(MANIFEST_NAME, feed)
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== new URL(feed).pathname + MANIFEST_NAME) {
    throw Object.assign(new Error('manifest'), { code: 'MANIFEST_REJECTED' })
  }
  const response = await fetch(url, { redirect: 'manual', signal, headers: { accept: 'application/json' } })
  if (response.status >= 300 && response.status < 400) throw Object.assign(new Error('redirect'), { code: 'MANIFEST_REJECTED' })
  if (!response.ok) throw new Error('offline')
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > MANIFEST_BYTES) throw Object.assign(new Error('large'), { code: 'MANIFEST_REJECTED' })
  const body = await response.text()
  if (body.length > MANIFEST_BYTES) throw Object.assign(new Error('large'), { code: 'MANIFEST_REJECTED' })
  return { status: response.status, body }
}

export async function checkForAppUpdate(input: UpdateCheckInput): Promise<UpdateCheckResult> {
  const { initiatedBy, currentVersion, settings } = input
  try {
    if (!isUpdateSettings(settings)) return failed(currentVersion, 'MANIFEST_REJECTED')
    if (initiatedBy === 'startup' && !settings.checkOnStartup) return result(currentVersion, 'disabled')
    const source = await input.resolveSource()
    if (source.kind === 'disabled') return result(currentVersion, 'disabled')
    if (source.kind === 'mock') return interpretManifest(source.data.manifest, currentVersion, null)
    const fetched = await (input.fetchManifest ?? defaultFetch)(source.feed, AbortSignal.timeout(CHECK_TIMEOUT_MS))
    return interpretManifest(fetched.body, currentVersion, source.signerSha256)
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
    return failed(currentVersion, code === 'MANIFEST_REJECTED' ? 'MANIFEST_REJECTED' : 'OFFLINE')
  }
}

/** Yield so the first screen can finish its load callback before a check starts. */
export function scheduleStartupUpdateCheck(check: () => Promise<unknown>): void {
  setTimeout(() => { void Promise.resolve().then(check).catch(() => undefined) }, 0)
}

export interface UpdatePromptWindow {
  isDestroyed(): boolean
  webContents: { isDestroyed(): boolean; send(channel: string, payload: unknown): void }
}

export function installUpdateChecks(ipc: Pick<IpcMain, 'handle' | 'removeHandler'>, app: Pick<App, 'isPackaged' | 'getVersion'>,
  readSettings: () => UpdateSettings | Promise<UpdateSettings> = () => DEFAULT_UPDATE_SETTINGS,
  fixture?: UpdateFixture,
  windows: () => readonly UpdatePromptWindow[] = () => []) {
  const channel = V1_IPC_CHANNELS.updates.check
  const promptChannel = V1_IPC_CHANNELS.updates.prompt
  const decideChannel = V1_IPC_CHANNELS.updates.decide
  const prompt = createUpdatePrompt()
  const stopPrompt = prompt.subscribe(snapshot => {
    if (!isUpdatePromptSnapshot(snapshot)) return
    for (const window of windows()) {
      if (window.isDestroyed() || window.webContents.isDestroyed()) continue
      try { window.webContents.send(V1_IPC_CHANNELS.updates.changed, snapshot) } catch { /* 提示失败不影响阅读。 */ }
    }
  })
  const check = async (request: UpdatesCheckRequest) => {
    const outcome = await checkForAppUpdate({
      initiatedBy: request.initiatedBy,
      currentVersion: app.getVersion(),
      settings: await readSettings(),
      resolveSource: () => resolveAppUpdateSource(app, fixture),
    })
    prompt.offer(outcome)
    return outcome
  }
  ipc.handle(channel, (event: IpcMainInvokeEvent, input: unknown) => {
    assertTrustedSender(event)
    return asResult(async () => {
      if (!validateV1IpcRequest(channel, input)) throw new AppError('INVALID_REQUEST', '更新检查请求无效。')
      return check(input as UpdatesCheckRequest)
    }, '更新检查没有影响当前阅读。')
  })
  ipc.handle(promptChannel, (event: IpcMainInvokeEvent, input: unknown) => {
    assertTrustedSender(event)
    return asResult(async () => {
      if (!validateV1IpcRequest(promptChannel, input)) throw new AppError('INVALID_REQUEST', '更新提示请求无效。')
      return prompt.snapshot()
    }, '更新提示没有影响当前阅读。')
  })
  ipc.handle(decideChannel, (event: IpcMainInvokeEvent, input: unknown) => {
    assertTrustedSender(event)
    return asResult(async () => {
      if (!validateV1IpcRequest(decideChannel, input)) throw new AppError('INVALID_REQUEST', '更新确认请求无效。')
      return prompt.decide((input as UpdatesDecideRequest).action)
    }, '更新确认没有影响当前阅读。')
  })
  return {
    check,
    dispose: () => {
      stopPrompt()
      ipc.removeHandler(channel)
      ipc.removeHandler(promptChannel)
      ipc.removeHandler(decideChannel)
    },
  }
}
