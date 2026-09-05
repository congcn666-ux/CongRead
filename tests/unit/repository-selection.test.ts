// @vitest-environment node
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const handle = vi.hoisted(() => vi.fn())
vi.mock('electron', () => ({ ipcMain: { handle }, dialog: { showOpenDialog: vi.fn() } }))

import { registerIpcHandlers } from '../../src/main/ipc/register-ipc'

const roots: string[] = []
afterEach(async () => {
  handle.mockClear()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('Repository 生产选择边界', () => {
  it('DB-07 前注册仍选择旧 JSON，不创建空 SQLite 或修改 legacy 数据', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'congread-repository-selection-'))
    roots.push(root)
    const libraryPath = path.join(root, 'library.json')
    const settingsPath = path.join(root, 'settings.json')
    const library = '{"schemaVersion":1,"books":[]}'
    const settings = '{"schemaVersion":1,"reader":{"fontSize":20}}'
    await writeFile(libraryPath, library, 'utf8')
    await writeFile(settingsPath, settings, 'utf8')

    const close = registerIpcHandlers(root)
    close()
    expect(handle).toHaveBeenCalled()
    expect(await readFile(libraryPath, 'utf8')).toBe(library)
    expect(await readFile(settingsPath, 'utf8')).toBe(settings)
    await expect(stat(path.join(root, 'congread.sqlite'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
