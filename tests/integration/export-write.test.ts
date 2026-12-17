// @vitest-environment node
import { mkdir, mkdtemp, open, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { writeExport } from '../../src/main/services/export/write'

let root: string, profile: string, target: string
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'congread-export-'))
  profile = path.join(root, 'profile')
  await mkdir(profile)
  target = path.join(root, '读书笔记.txt')
})
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

it('新建及覆盖均为准确 UTF-8，提交前旧文件仍完整可读', async () => {
  await writeExport(profile, target, '旧文件', () => {})
  const text = '摘录😀\r\n下一行。\r\n'
  const check = vi.fn(() => { expect(readFileSync(target, 'utf8')).toBe('旧文件') })
  await writeExport(profile, target, text, check)
  expect(check).toHaveBeenCalledTimes(2)
  expect(await readFile(target)).toEqual(Buffer.from(text))
  expect((await readdir(root)).sort()).toEqual(['profile', '读书笔记.txt'])
})

it('写完后撤销授权不覆盖目标且清理临时文件', async () => {
  await writeFile(target, '保留')
  let count = 0
  await expect(writeExport(profile, target, '新内容', () => {
    if (++count === 2) throw new Error('cancelled')
  })).rejects.toThrow('cancelled')
  expect(await readFile(target, 'utf8')).toBe('保留')
  expect(await readdir(root)).toHaveLength(2)
})

it('目标被他人修改时放弃发布，写入失败同样不遗留临时文件', async () => {
  let count = 0
  await expect(writeExport(profile, target, '新内容', () => {
    if (++count === 2) writeFileSync(target, '并发修改')
  })).rejects.toThrow('destination changed')
  const handle = await open(target, 'r')
  const sync = vi.spyOn(Object.getPrototypeOf(handle), 'sync').mockRejectedValueOnce(new Error('ENOSPC'))
  await handle.close()
  try {
    await expect(writeExport(profile, target, '未能刷新', () => {})).rejects.toThrow('ENOSPC')
  } finally { sync.mockRestore() }
  expect(await readFile(target, 'utf8')).toBe('并发修改')
  expect(await readdir(root)).toHaveLength(2)
})

it('禁止导出到应用数据目录或经目录联接覆盖正文', async () => {
  const books = path.join(profile, 'books')
  await mkdir(books)
  const alias = path.join(root, 'alias')
  await symlink(books, alias, 'junction')
  const body = path.join(books, 'content.txt')
  await writeFile(body, '正文')
  for (const destination of [body, path.join(alias, 'content.txt'), path.join(profile, 'data.md')]) {
    await expect(writeExport(profile, destination, '笔记', () => {})).rejects.toThrow('profile')
  }
  expect(await readFile(body, 'utf8')).toBe('正文')
})
