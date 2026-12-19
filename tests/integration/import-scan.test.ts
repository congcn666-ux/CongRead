// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { access } from 'node:fs/promises'
import { collectDrop, collectFolder, scanFolder, type ImportCandidate } from '../../src/main/services/import/scan'

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, access: vi.fn(actual.access) }
})

let root: string
beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), 'congread-scan-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

async function scan(directory = root, controller = new AbortController()) {
  const found: ImportCandidate[] = []
  for await (const item of scanFolder(directory, controller.signal)) found.push(item)
  return found
}

it('递归保留显式选择的根，跳过隐藏子目录，普通文件名无须过滤', async () => {
  const selected = path.join(root, '.chosen')
  const nested = path.join(selected, '百年 & 回忆', '上册')
  const hidden = path.join(nested, '.cache')
  await mkdir(hidden, { recursive: true })
  await writeFile(path.join(hidden, 'hidden.txt'), '隐藏')
  await writeFile(path.join(nested, '山.TXT'), '山')
  await writeFile(path.join(selected, 'notes.md'), 'notes')
  const found = await scan(selected)
  expect(found).toHaveLength(2)
  expect(found.map(item => item.filePath).sort()).toEqual([path.join(nested, '山.TXT'), path.join(selected, 'notes.md')].sort())
  expect(found.every(item => item.allowedRoot === selected && !item.errorCode)).toBe(true)
})

it.runIf(process.platform === 'win32')('Windows 非点号隐藏目录不进入扫描结果', async () => {
  const hidden = path.join(root, '不导入')
  await mkdir(hidden)
  await writeFile(path.join(hidden, 'private.txt'), '私有样例')
  execFileSync(path.join(process.env.SystemRoot!, 'System32', 'attrib.exe'), ['+H', hidden], { windowsHide: true })
  expect(await scan()).toEqual([])
})

it('回环和外部联接都不进入，链接作为根也被拒绝', async () => {
  const selected = path.join(root, 'selected')
  const external = path.join(root, 'outside')
  await mkdir(selected)
  await mkdir(external)
  await writeFile(path.join(external, 'outside.txt'), '外部样例')
  for (const [name, target] of [['loop', selected], ['other', external]]) {
    await symlink(target, path.join(selected, name), process.platform === 'win32' ? 'junction' : 'dir')
  }
  const found = await scan(selected)
  expect(found.map(item => path.basename(item.filePath)).sort()).toEqual(['loop', 'other'])
  expect(found.every(item => item.errorCode === 'PATH_NOT_ALLOWED')).toBe(true)
  expect(await scan(path.join(selected, 'loop'))).toMatchObject([{ errorCode: 'PATH_NOT_ALLOWED' }])
})

it('按已注册格式过滤，数字自然排序，同名排序键按原路径稳定分辨', async () => {
  const names = ['卷10.TXT', '卷2.txt', '卷01.txt', '卷1.txt', '封面.png', '扫描.PDF', '笔记.epub', '卷.txt.exe']
  for (const name of names) await writeFile(path.join(root, name), '测试')
  const collect = async () => (await collectFolder(root, ['txt'], new AbortController().signal))
    .map(item => path.basename(item.filePath))
  expect(await collect()).toEqual(['卷01.txt', '卷1.txt', '卷2.txt', '卷10.TXT'])
  expect(await collect()).toEqual(await collect())
  const pdf = await collectFolder(root, ['pdf'], new AbortController().signal)
  expect(pdf.map(item => path.basename(item.filePath))).toEqual(['扫描.PDF'])
})

it('单个文件拒读和目录消失只记录相应错误码，仍可保留有效文件', async () => {
  for (const name of ['1.txt', '2.txt', '3.txt']) await writeFile(path.join(root, name), '正文')
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  vi.mocked(access).mockImplementation(async (file, mode) => {
    if (path.basename(String(file)) === '2.txt') throw Object.assign(new Error('private'), { code: 'EACCES' })
    await actual.access(file, mode)
  })
  try {
    const items = await collectFolder(root, ['txt'], new AbortController().signal)
    expect(items.map(item => item.errorCode)).toEqual([undefined, 'FILE_NOT_READABLE', undefined])
    expect(items[1].filePath).toBe(path.join(root, '2.txt'))
    expect(await collectFolder(path.join(root, 'gone'), ['txt'], new AbortController().signal))
      .toMatchObject([{ errorCode: 'FILE_NOT_FOUND' }])
  } finally { vi.mocked(access).mockRestore() }
})

it('开始前和读取中可取消，取消关闭目录后可以立即清理', async () => {
  await writeFile(path.join(root, 'first.txt'), '一')
  await writeFile(path.join(root, 'second.txt'), '二')
  const controller = new AbortController()
  const stream = scanFolder(root, controller.signal)
  expect((await stream.next()).done).toBe(false)
  controller.abort()
  await expect(stream.next()).rejects.toMatchObject({ code: 'CANCELLED' })
  await expect(scan(root, controller)).rejects.toMatchObject({ code: 'CANCELLED' })
  await rm(root, { recursive: true })
})

it('混合拖入时按原顺序展开多个目录，单个异常不影响其余项', async () => {
  const first = path.join(root, '甲')
  const second = path.join(root, '乙')
  const nested = path.join(first, '第一卷')
  await mkdir(nested, { recursive: true })
  await mkdir(second)
  const files = ['独立.TXT', '甲/第一卷/2.txt', '甲/第一卷/10.txt', '乙/end.txt', 'other.md'].map(name => path.join(root, name))
  for (const file of files) await writeFile(file, '内容')
  const missing = path.join(root, 'missing.txt')
  const paths = [files[0]!, first, missing, files[4]!, second]
  const controller = new AbortController()
  expect(await collectDrop(paths, ['txt'], controller.signal)).toEqual([
    { filePath: files[0] }, { filePath: files[1], allowedRoot: first }, { filePath: files[2], allowedRoot: first },
    { filePath: missing, errorCode: 'FILE_NOT_FOUND' }, { filePath: files[4], errorCode: 'UNSUPPORTED_FORMAT' },
    { filePath: files[3], allowedRoot: second },
  ])
  controller.abort()
  await expect(collectDrop(paths, ['txt'], controller.signal)).rejects.toMatchObject({ code: 'CANCELLED' })
})

it('直接拖入联接或经联接访问子文件都不能绕过逐层检查', async () => {
  const actual = path.join(root, 'actual')
  const link = path.join(root, 'link')
  await mkdir(actual)
  await writeFile(path.join(actual, 'a.txt'), '仅供本地测试')
  await symlink(actual, link, process.platform === 'win32' ? 'junction' : 'dir')
  const paths = [link, path.join(link, 'a.txt')]
  expect(await collectDrop(paths, ['txt'], new AbortController().signal))
    .toEqual(paths.map(filePath => ({ filePath, errorCode: 'PATH_NOT_ALLOWED' })))
})
