// @vitest-environment node
import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { inspectCover, MAX_COVER_BYTES, selectCover } from '../../src/main/services/covers/select'

const mock = vi.hoisted(() => ({ choose: vi.fn(), decode: vi.fn() }))
vi.mock('electron', () => ({ dialog: { showOpenDialog: mock.choose }, nativeImage: { createFromBuffer: mock.decode } }))

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
let root: string
beforeEach(async () => {
  vi.resetAllMocks()
  root = await mkdtemp(path.join(tmpdir(), 'congread-cover-'))
})
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

async function choose(name: string, bytes: Buffer) {
  const file = path.join(root, name)
  await writeFile(file, bytes)
  mock.choose.mockResolvedValue({ canceled: false, filePaths: [file] })
  return file
}

it('取消不读文件，验证通过后仅返回图片与字节，不返回源路径', async () => {
  mock.choose.mockResolvedValue({ canceled: true, filePaths: [] })
  expect(await selectCover()).toBeNull()
  await choose('透明.PNG', png)
  const image = { getSize: () => ({ width: 1, height: 1 }), isEmpty: () => false }
  mock.decode.mockReturnValue(image)
  expect(await selectCover()).toEqual({ image, bytes: png, mediaType: 'image/png' })
  expect(mock.decode).toHaveBeenCalledOnce()
})

it('扩展名不符、伪造图片、超大文件和异常尺寸均不启动解码', async () => {
  for (const [name, bytes] of [['假.jpg', png], ['假.png', Buffer.alloc(32)]] as const) {
    await choose(name, bytes)
    await expect(selectCover()).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
  }
  for (const [w, h] of [[0, 1], [8193, 1], [4000, 2001], [0xffffffff, 0xffffffff]] as const) {
    const bomb = Buffer.from(png)
    bomb.writeUInt32BE(w, 16)
    bomb.writeUInt32BE(h, 20)
    await choose('大图.png', bomb)
    await expect(selectCover()).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
  }
  const file = await choose('超限.png', png)
  await truncate(file, MAX_COVER_BYTES + 1)
  await expect(selectCover()).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
  expect(mock.decode).not.toHaveBeenCalled()
})

it('PNG 文件头允许临界尺寸，拒绝伪装为静态图片的动画和重复头', async () => {
  for (const [width, height] of [[8192, 1], [4000, 2000]] as const) {
    const header = Buffer.from(png)
    header.writeUInt32BE(width, 16)
    header.writeUInt32BE(height, 20)
    expect(inspectCover(header, '.png')).toMatchObject({ width, height })
  }
  for (const type of ['acTL', 'IHDR']) {
    const extra = Buffer.from(png.subarray(8, 33))
    extra.write(type, 4)
    await choose('静态.png', Buffer.concat([png.subarray(0, 33), extra, png.subarray(33)]))
    await expect(selectCover()).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
  }
  expect(mock.decode).not.toHaveBeenCalled()
})

it('JPEG 跳过应用片段，拒绝截断或超过像素限制的帧', () => {
  const frame = Buffer.from('ffd8ffe000040000ffc0000b0807d00fa00101110000ffd9', 'hex')
  expect(inspectCover(frame, '.jpeg')).toEqual({ width: 4000, height: 2000, mediaType: 'image/jpeg' })
  expect(() => inspectCover(frame.subarray(0, -1), '.jpg')).toThrow()
  const large = Buffer.from('ffd8ffe000040000ffc2000b0807d10fa00101110000ffd9', 'hex')
  expect(() => inspectCover(large, '.jpg')).toThrow()
})

it('解码失败或实际宽高与文件头不一致时不可保存', async () => {
  await choose('图.png', png)
  for (const width of [0, 2]) {
    mock.decode.mockReturnValue({ getSize: () => ({ width, height: 1 }), isEmpty: () => width === 0 })
    await expect(selectCover()).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
  }
})
