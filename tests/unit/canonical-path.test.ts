// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { expandWindowsPath, matchesCanonicalPath, matchesCanonicalPathSync } from '../../src/main/fs/canonical-path'
import { realpath } from 'node:fs/promises'

let root = ''
afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); root = '' })

function shortPath(target: string): string {
  const script = path.join(root, 'short-path.cmd')
  writeFileSync(script, `@echo off\r\nfor %%I in ("${target}") do @echo %%~sI\r\n`)
  return execFileSync('cmd.exe', ['/d', '/c', script], { encoding: 'utf8', windowsHide: true }).trim()
}

describe('规范路径与 Windows 短路径', () => {
  it.runIf(process.platform === 'win32')('8.3 短路径与 realpath 指向同一位置，联接不会被当成短路径别名', async () => {
    root = mkdtempSync(path.join(tmpdir(), 'congread-canonical-path-'))
    const directory = path.join(root, 'congread-long-directory-name')
    mkdirSync(directory)
    const file = path.join(directory, 'book.txt')
    writeFileSync(file, '正文')
    const short = shortPath(file)
    const canonical = await realpath(short)
    if (short.toLowerCase() === canonical.toLowerCase()) return
    expect(await matchesCanonicalPath(short, canonical)).toBe(true)
    expect(matchesCanonicalPathSync(short, realpathSync.native(short))).toBe(true)
    expect((await expandWindowsPath(short)).toLowerCase()).toBe(canonical.toLowerCase())

    const outside = path.join(root, 'outside')
    const link = path.join(root, 'link')
    mkdirSync(outside)
    symlinkSync(outside, link, 'junction')
    expect(await matchesCanonicalPath(link, await realpath(link))).toBe(false)
    expect(matchesCanonicalPathSync(link, realpathSync.native(link))).toBe(false)
  })
})
