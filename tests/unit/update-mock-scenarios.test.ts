// @vitest-environment node
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IpcMainInvokeEvent } from 'electron'
import { createTestDatabase } from '../../src/main/db/connection'
import type { SchemaMigration } from '../../src/main/db/migrations'
import { trustIpcWebContents } from '../../src/main/ipc/trusted-sender'
import { checkForAppUpdate, installUpdateChecks } from '../../src/main/services/updates/check'
import { downloadVerifiedPackage, type UpdatePackagePlan } from '../../src/main/services/updates/download'
import { prepareReadableUpdateSnapshot } from '../../src/main/services/updates/install-snapshot'
import { resolveAppUpdateSource, type UpdateFixture } from '../../src/main/services/updates/source'
import { settleUpdateStartup, writeUpdatePending } from '../../src/main/services/updates/startup'
import { V1_IPC_CHANNELS } from '../../src/shared/ipc'
import { isUpdateCheckResult, type UpdateCheckResult, type UpdatePromptSnapshot } from '../../src/shared/updates'

const installer = Uint8Array.of(1, 2, 3, 4)
const sha256 = createHash('sha256').update(installer).digest('hex')
const signerSha256 = 'A'.repeat(64)
const release = { version: '1.2.0', summary: '修复续读。', bytes: installer.byteLength }
const network = vi.fn(async () => { throw new Error('offline') })
const fixtures: ReturnType<typeof createTestDatabase>[] = []
const cleanups: Array<() => void> = []
const directories: string[] = []

function manifest(version: string, hash = sha256): string {
  return JSON.stringify({ version, summary: release.summary, bytes: installer.byteLength, sha256: hash, signerSha256 })
}

function expectPublicRelease(value: UpdateCheckResult): void {
  expect(isUpdateCheckResult(value)).toBe(true)
  if (!value.release) return
  expect(value.release).toEqual({ ...release, version: value.release.version })
  expect(Object.keys(value.release)).toEqual(['version', 'summary', 'bytes'])
}

beforeEach(() => {
  vi.stubGlobal('fetch', network)
  vi.stubGlobal('CONGREAD_STABLE_RELEASE', null)
  vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', undefined)
  network.mockClear()
})

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  for (const fixture of fixtures.splice(0)) fixture.dispose()
  vi.unstubAllGlobals()
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

function session(version: string, fixture?: UpdateFixture) {
  const sent: UpdatePromptSnapshot[] = []
  const handlers = new Map<string, (event: IpcMainInvokeEvent, input: unknown) => Promise<unknown>>()
  const prepareInstall = vi.fn(async () => { throw new Error('不应安装') })
  const mainFrame = { url: 'http://127.0.0.1:5173/', send: (_channel: string, payload: UpdatePromptSnapshot) => { sent.push(payload) } }
  const contents = { mainFrame, isDestroyed: () => false }
  const revoke = trustIpcWebContents(contents as never, {
    mainBundleDirectory: process.cwd(), rendererName: 'main_window', devServerUrl: mainFrame.url,
  })
  const event = { sender: contents, senderFrame: mainFrame } as unknown as IpcMainInvokeEvent
  const installed = installUpdateChecks(
    {
      handle: (channel, listener) => { handlers.set(channel, listener as (event: IpcMainInvokeEvent, input: unknown) => Promise<unknown>) },
      removeHandler: channel => { handlers.delete(channel) },
    },
    { isPackaged: false, getVersion: () => version },
    () => ({ checkOnStartup: true }),
    fixture,
    () => [{ isDestroyed: () => false, webContents: { isDestroyed: () => false, send: mainFrame.send } }],
    prepareInstall,
  )
  const app = { isPackaged: false as const, getVersion: () => version }
  cleanups.push(() => { revoke(); installed.dispose() })
  return { sent, handlers, prepareInstall, event, installed, app }
}

async function confirm(current: ReturnType<typeof session>) {
  const decide = current.handlers.get(V1_IPC_CHANNELS.updates.decide)
  if (!decide) throw new Error('缺少更新确认处理。')
  return decide(current.event, { action: 'confirm' })
}

async function directCheck(version: string, fixture: UpdateFixture, currentVersion = version): Promise<UpdateCheckResult> {
  const fetchManifest = vi.fn(async () => { throw new Error('不应请求清单') })
  const result = await checkForAppUpdate({
    initiatedBy: 'user', currentVersion, settings: { checkOnStartup: true },
    resolveSource: () => resolveAppUpdateSource({ isPackaged: false, getVersion: () => version }, fixture),
    fetchManifest,
  })
  expect(fetchManifest).not.toHaveBeenCalled()
  expect(network).not.toHaveBeenCalled()
  return result
}

describe('本地模拟更新源', () => {
  it('相同版本视为无更新，确认不会下载或安装', async () => {
    const fixture = { manifest: manifest('1.2.0') }
    const checked = await directCheck('1.2.0', fixture)
    expect(checked).toEqual({ state: 'current', currentVersion: '1.2.0', release: null, error: null })
    const current = session('1.2.0', fixture)
    await expect(current.installed.check({ initiatedBy: 'user' })).resolves.toEqual(checked)
    expect(current.sent).toEqual([])
    await expect(confirm(current)).resolves.toMatchObject({ ok: false })
    expect(current.prepareInstall).not.toHaveBeenCalled()
    expect(network).not.toHaveBeenCalled()
  })

  it('更高版本只公布摘要，断网也不读取安装包', async () => {
    const fixture = { manifest: manifest('1.2.0'), installer, feed: 'https://evil.example/congread/stable/win32/x64/' }
    const app = { isPackaged: false as const, getVersion: () => '0.2.0' }
    const source = await resolveAppUpdateSource(app, fixture)
    expect(source).toEqual({ kind: 'mock', data: { manifest: fixture.manifest, installer: expect.any(Uint8Array) } })
    if (source.kind === 'mock') {
      expect(Object.keys(source.data)).toEqual(['manifest', 'installer'])
      expect(source.data.installer).toEqual(installer)
      expect(source.data.installer).not.toBe(installer)
    }
    expect(await resolveAppUpdateSource(app)).toEqual({ kind: 'disabled' })
    const checked = await directCheck('0.2.0', fixture, '0.2.0')
    expect(checked).toEqual({ state: 'available', currentVersion: '0.2.0', release, error: null })
    expectPublicRelease(checked)
    const current = session('0.2.0', fixture)
    await expect(current.installed.check({ initiatedBy: 'user' })).resolves.toEqual(checked)
    expect(current.sent).toEqual([expect.objectContaining({
      consented: false, release,
      status: { phase: 'awaiting-download', receivedBytes: 0, totalBytes: 4, error: null },
    })])
    expect(current.prepareInstall).not.toHaveBeenCalled()
    expect(network).not.toHaveBeenCalled()
  })

  it('摘要不符时先报告未完成进度，再拒绝安装包', async () => {
    const current = session('0.2.0', { manifest: manifest('1.2.0', 'b'.repeat(64)), installer })
    await current.installed.check({ initiatedBy: 'user' })
    await expect(confirm(current)).resolves.toEqual({
      ok: true,
      value: expect.objectContaining({
        consented: false, release: null,
        status: { phase: 'failed', receivedBytes: 0, totalBytes: 4, error: 'PACKAGE_REJECTED' },
      }),
    })
    expect(current.sent).toContainEqual(expect.objectContaining({
      status: { phase: 'downloading', receivedBytes: 3, totalBytes: 4, error: null },
    }))
    expect(current.prepareInstall).not.toHaveBeenCalled()
    expect(network).not.toHaveBeenCalled()
  })

  it('未签名安装包在进度之后被拒绝', async () => {
    const current = session('0.2.0', { manifest: manifest('1.2.0'), installer })
    await current.installed.check({ initiatedBy: 'user' })
    await expect(confirm(current)).resolves.toMatchObject({
      ok: true,
      value: { status: { phase: 'failed', error: 'SIGNATURE_REJECTED' } },
    })
    expect(current.sent).toContainEqual(expect.objectContaining({
      status: { phase: 'downloading', receivedBytes: 3, totalBytes: 4, error: null },
    }))
    expect(current.prepareInstall).not.toHaveBeenCalled()
    expect(network).not.toHaveBeenCalled()
  }, 20_000)

  it('下载目录不可用时中断，且不访问网络', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'congread-update-mock-'))
    directories.push(root)
    const blocked = path.join(root, 'not-a-directory')
    await writeFile(blocked, 'x')
    const plan: UpdatePackagePlan = {
      version: '1.2.0', bytes: installer.byteLength, sha256, signerSha256, feed: null, installer,
    }
    const progress: number[] = []
    await expect(downloadVerifiedPackage(plan, {
      signal: AbortSignal.timeout(1000), directory: blocked, onProgress: received => { progress.push(received) },
    })).resolves.toEqual({ ok: false, error: 'DOWNLOAD_INTERRUPTED' })
    expect(progress).toEqual([3])
    expect(network).not.toHaveBeenCalled()
  })

  it('迁移失败留下恢复入口', async () => {
    const { fixture, snapshot } = await failedSettlement()
    expect(JSON.parse(await readFile(`${fixture.directory}/update-recovery.json`, 'utf8'))).toEqual({
      error: 'MIGRATION_FAILED', snapshot: path.basename(snapshot),
    })
  })

  it('失败迁移回滚当前书库，并保留快照与待启动标记', async () => {
    const { fixture, snapshot } = await failedSettlement()
    expect(fixture.connection.database.prepare('SELECT note FROM progress').get()).toEqual({ note: 'kept' })
    expect(fixture.connection.database.prepare("SELECT name FROM sqlite_master WHERE name = 'extra'").get()).toBeUndefined()
    const saved = new DatabaseSync(snapshot, { readOnly: true, allowExtension: false, defensive: true })
    try {
      expect(saved.prepare('SELECT note FROM progress').get()).toEqual({ note: 'kept' })
    } finally { saved.close() }
    expect(JSON.parse(await readFile(`${fixture.directory}/update-pending.json`, 'utf8')).snapshot).toBe(path.basename(snapshot))
  })
})

async function failedSettlement() {
  const fixture = createTestDatabase()
  fixtures.push(fixture)
  fixture.connection.database.exec('CREATE TABLE progress (note TEXT)')
  fixture.connection.database.prepare('INSERT INTO progress (note) VALUES (?)').run('kept')
  const snapshot = await prepareReadableUpdateSnapshot(fixture.connection, path.join(fixture.directory, 'update-snapshots'))
  await writeUpdatePending(fixture.directory, snapshot)
  const broken: SchemaMigration = {
    version: 1, name: 'broken', sql: 'CREATE TABLE extra (id TEXT)',
    data: { id: 'f22-10-broken', run: () => { throw new Error('migration failed') } },
  }
  await expect(settleUpdateStartup(fixture.connection, fixture.directory, [broken])).resolves.toBe('unchanged')
  return { fixture, snapshot }
}
