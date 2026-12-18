// @vitest-environment node
import { mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createTestDatabase } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { coverPaths } from '../../src/main/db/covers'
import { CoverStore, prepareCover } from '../../src/main/services/covers/store'
import type { NativeImage } from 'electron'

vi.mock('electron', () => ({}))

let fixture: ReturnType<typeof createTestDatabase>
const id = '11111111-1111-4111-8111-111111111111'
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
const thumbnail = Buffer.from(png)
thumbnail.writeUInt32BE(222, 16)
thumbnail.writeUInt32BE(294, 20)
const cover = { bytes: png, mediaType: 'image/png' as const, thumbnail }

beforeEach(() => { fixture = createTestDatabase() })
afterEach(() => fixture.dispose())

async function setup() {
  const context = createSqliteRepositoryContext(fixture.connection)
  await context.library.add({
    id, title: '原名', originalFileName: '原名.txt', originalPath: '/private/原名.txt',
    sourceEncoding: 'utf-8', contentHash: 'a'.repeat(64), contentLength: 10,
    importedAt: '2026-09-01T00:00:00.000Z', lastReadAt: null,
    progress: { anchorOffset: 0, percentage: 0, updatedAt: null },
  })
  return { context, store: new CoverStore(fixture.directory, context.covers), root: path.join(fixture.directory, 'covers') }
}

it('先居中裁切再按固定规格缩放，避免极宽图片生成巨幅中间图', () => {
  const image = {
    getSize: () => ({ width: 8000, height: 1 }),
    crop: vi.fn().mockReturnThis(), resize: vi.fn().mockReturnThis(), toPNG: () => thumbnail,
  }
  expect(prepareCover({ ...cover, image: image as unknown as NativeImage })).toEqual(cover)
  expect(image.crop).toHaveBeenCalledWith({ x: 3999, y: 0, width: 1, height: 1 })
  expect(image.resize).toHaveBeenCalledWith({ width: 222, height: 294, quality: 'best' })
})

it('替换后只保留当前原件和缩略图，损坏拒读，移除不影响无关文件', async () => {
  const { context, store, root } = await setup()
  await store.replace(id, cover)
  const original = await readdir(root)
  await store.replace(id, cover)
  const pair = context.covers.current(id)!
  const names = coverPaths(pair)
  expect(await readdir(root)).toHaveLength(2)
  expect((await readdir(root)).some(name => original.includes(name))).toBe(false)
  expect(await readFile(path.join(fixture.directory, names.original))).toEqual(png)
  expect(await store.thumbnail(id)).toEqual(thumbnail)
  await writeFile(path.join(fixture.directory, names.thumbnail), Buffer.alloc(thumbnail.length))
  await expect(store.thumbnail(id)).rejects.toThrow()
  await writeFile(path.join(root, 'other.png'), png)
  await store.replace(id, null)
  expect(await readdir(root)).toEqual(['other.png'])
  expect(await store.thumbnail(id)).toBeNull()
})

it('写入完成后 SQLite 提交失败则清理新文件并保留原封面和标题', async () => {
  const { store, root, context } = await setup()
  await store.replace(id, cover)
  const before = await readdir(root)
  const original = context.covers.current(id)
  const metadata = { title: '变更', author: '新作者', description: '新简介' }
  const previous = context.books.metadata(id)
  fixture.connection.database.exec(`CREATE TRIGGER fail_cover AFTER UPDATE OF cover_asset_id ON books
    BEGIN SELECT RAISE(ABORT, 'test'); END`)
  await expect(store.replace(id, cover, metadata)).rejects.toThrow()
  expect(await readdir(root)).toEqual(before)
  expect(await store.thumbnail(id)).toEqual(thumbnail)
  expect(context.books.metadata(id)).toEqual(previous)
  expect(context.covers.current(id)).toEqual(original)
  fixture.connection.database.exec('DROP TRIGGER fail_cover')
  await store.replace(id, cover, metadata)
  expect(context.books.metadata(id).current).toEqual(metadata)
  expect(context.covers.current(id)).not.toEqual(original)
  expect(await readdir(root)).toHaveLength(2)
})

it('受控路径被联接替换时不允许向外写文件', async () => {
  const { store, root } = await setup()
  const target = path.join(fixture.directory, 'unrelated')
  await mkdir(target)
  await symlink(target, root, process.platform === 'win32' ? 'junction' : 'dir')
  await expect(store.replace(id, cover)).rejects.toThrow()
  expect(await readdir(target)).toEqual([])
})
