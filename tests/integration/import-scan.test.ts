// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { scanFolder, type ImportCandidate } from '../../src/main/services/import/scan'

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
