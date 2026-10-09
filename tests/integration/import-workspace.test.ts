// @vitest-environment node
import * as files from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ImportedAsset } from '../../src/main/formats'
import { IMPORT_INTENT_FILE, ImportWorkspace } from '../../src/main/services/import/workspace'
import type { Book } from '../../src/shared/models'

const id = '11111111-1111-4111-8111-111111111111'
const assets: readonly ImportedAsset[] = [
  { role: 'source', relativePath: 'source.bin', mimeType: 'application/octet-stream' },
  { role: 'content', relativePath: 'content.txt', mimeType: 'text/plain; charset=utf-8' },
]
const book: Book = { id, title: '样书', originalFileName: '样书.txt', originalPath: 'not-read',
  sourceEncoding: 'utf-8', contentHash: 'a'.repeat(64), contentLength: 2,
  importedAt: '2026-10-09T00:00:00.000Z', lastReadAt: null,
  progress: { anchorOffset: 0, percentage: 0, updatedAt: null } }
let root: string, userData: string
beforeEach(async () => { root = await files.mkdtemp(path.join(os.tmpdir(), 'congread-workspace-')); userData = path.join(root, 'data') })
afterEach(async () => { await files.rm(root, { recursive: true, force: true }) })
async function fill(workspace: ImportWorkspace): Promise<void> {
  await files.writeFile(path.join(workspace.temporaryDirectory, 'source.bin'), '正文')
  await files.writeFile(path.join(workspace.temporaryDirectory, 'content.txt'), '正文')
}

describe('排他拥有的导入工作目录', () => {
  it('受控根下排他创建临时目录，完整资产/意图先写入，再同盘移动并移除意图', async () => {
    const workspace = await ImportWorkspace.create(userData, id)
    expect(workspace.temporaryDirectory).toBe(path.join(userData, 'books', `${id}.tmp`))
    await fill(workspace); await workspace.validateAssets(assets); await workspace.writeIntent(book)
    expect(JSON.parse(await files.readFile(path.join(workspace.temporaryDirectory, IMPORT_INTENT_FILE), 'utf8')))
      .toEqual({ schemaVersion: 1, book })
    await expect(files.lstat(workspace.bookDirectory)).rejects.toMatchObject({ code: 'ENOENT' })
    const before = await files.lstat(workspace.temporaryDirectory)
    await workspace.publish()
    expect((await files.lstat(workspace.bookDirectory)).ino).toBe(before.ino)
    await workspace.complete()
    expect((await files.readdir(workspace.bookDirectory)).sort()).toEqual(['content.txt', 'source.bin'])
    await expect(files.lstat(workspace.temporaryDirectory)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.each(['temporary', 'final'])('已有 %s 目录不会覆盖、复用或清理', async (kind) => {
    const target = path.join(userData, 'books', kind === 'temporary' ? `${id}.tmp` : id)
    await files.mkdir(target, { recursive: true }); await files.writeFile(path.join(target, 'keep.txt'), '保留')
    await expect(ImportWorkspace.create(userData, id)).rejects.toBeDefined()
    expect(await files.readFile(path.join(target, 'keep.txt'), 'utf8')).toBe('保留')
  })

  it.each(['root', 'books'])('拒绝 %s 目录 junction，不在目标之外创建或删除数据', async (kind) => {
    const outside = path.join(root, 'outside'); await files.mkdir(outside)
    if (kind === 'root') await files.symlink(outside, userData, 'junction')
    else {
      await files.mkdir(userData); await files.symlink(outside, path.join(userData, 'books'), 'junction')
    }
    await expect(ImportWorkspace.create(userData, id)).rejects.toMatchObject({ code: 'PATH_NOT_ALLOWED' })
    expect(await files.readdir(outside)).toEqual([])
  })

  it('临时目录被替换为 junction 后停止解析/移动/清理，不删除外部文件或移走的原目录', async () => {
    const workspace = await ImportWorkspace.create(userData, id), saved = path.join(root, 'saved'), outside = path.join(root, 'outside')
    await fill(workspace); await files.mkdir(outside); await files.writeFile(path.join(outside, 'keep.txt'), '保留')
    await files.rename(workspace.temporaryDirectory, saved); await files.symlink(outside, workspace.temporaryDirectory, 'junction')
    await expect(workspace.validateAssets(assets)).rejects.toMatchObject({ code: 'PATH_NOT_ALLOWED' })
    await expect(workspace.publish()).rejects.toMatchObject({ code: 'PATH_NOT_ALLOWED' })
    await expect(workspace.cleanup()).rejects.toMatchObject({ code: 'PATH_NOT_ALLOWED' })
    expect(await files.readFile(path.join(outside, 'keep.txt'), 'utf8')).toBe('保留')
    expect(await files.readFile(path.join(saved, 'content.txt'), 'utf8')).toBe('正文')
  })

  it('工作目录被换为同路径普通目录也拒绝清理，不能只凭路径名认领', async () => {
    const workspace = await ImportWorkspace.create(userData, id), saved = path.join(root, 'saved')
    await files.rename(workspace.temporaryDirectory, saved); await files.mkdir(workspace.temporaryDirectory)
    await files.writeFile(path.join(workspace.temporaryDirectory, 'keep.txt'), '外来目录')
    await expect(workspace.cleanup()).rejects.toMatchObject({ code: 'PATH_NOT_ALLOWED' })
    expect(await files.readFile(path.join(workspace.temporaryDirectory, 'keep.txt'), 'utf8')).toBe('外来目录')
  })

  it('拒绝逃逸/重复/缺失/额外资产、空资产和硬链接副本', async () => {
    const workspace = await ImportWorkspace.create(userData, id)
    await fill(workspace)
    for (const invalid of [[], [assets[0]!], [assets[0]!, assets[0]!],
      [assets[0]!, { ...assets[1]!, relativePath: '../escape.txt' }],
      [assets[0]!, { ...assets[1]!, relativePath: 'C:\\outside.txt' }]]) {
      await expect(workspace.validateAssets(invalid)).rejects.toMatchObject({ code: 'INVALID_CONTENT' })
    }
    await files.writeFile(path.join(workspace.temporaryDirectory, 'extra.txt'), '额外资产')
    await expect(workspace.validateAssets(assets)).rejects.toMatchObject({ code: 'INVALID_CONTENT' })
    await files.unlink(path.join(workspace.temporaryDirectory, 'extra.txt'))
    await files.writeFile(path.join(workspace.temporaryDirectory, 'content.txt'), '')
    await expect(workspace.validateAssets(assets)).rejects.toMatchObject({ code: 'INVALID_CONTENT' })
    await files.unlink(path.join(workspace.temporaryDirectory, 'content.txt'))
    const external = path.join(root, 'external.txt'); await files.writeFile(external, '外部正文')
    await files.link(external, path.join(workspace.temporaryDirectory, 'content.txt'))
    await expect(workspace.validateAssets(assets)).rejects.toMatchObject({ code: 'INVALID_CONTENT' })
    await workspace.cleanup()
    expect(await files.readFile(external, 'utf8')).toBe('外部正文')
  })

  it('已校验资产发生等长重写或被替换后不允许发布', async () => {
    const workspace = await ImportWorkspace.create(userData, id)
    await fill(workspace); await workspace.validateAssets(assets); await workspace.writeIntent(book)
    const contentPath = path.join(workspace.temporaryDirectory, 'content.txt')
    await files.writeFile(contentPath, '篡改')
    await files.utimes(contentPath, new Date(), new Date('2020-01-01T00:00:00Z'))
    await expect(workspace.publish()).rejects.toMatchObject({ code: 'INVALID_CONTENT' })
    await expect(files.lstat(workspace.bookDirectory)).rejects.toMatchObject({ code: 'ENOENT' })
    await workspace.cleanup()
  })

  it('发布前正式目录出现冲突时保留外来目录，仅清理自有临时目录', async () => {
    const workspace = await ImportWorkspace.create(userData, id)
    await fill(workspace); await workspace.validateAssets(assets); await workspace.writeIntent(book)
    await files.mkdir(workspace.bookDirectory); await files.writeFile(path.join(workspace.bookDirectory, 'keep.txt'), '外来')
    await expect(workspace.publish()).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    await workspace.cleanup()
    expect(await files.readFile(path.join(workspace.bookDirectory, 'keep.txt'), 'utf8')).toBe('外来')
  })

  it('拒绝非绝对应用根和路径型 ID', async () => {
    await expect(ImportWorkspace.create('relative', id)).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    for (const invalid of ['../escape', '', 'x'.repeat(1000)]) {
      await expect(ImportWorkspace.create(userData, invalid)).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    }
  })
})
