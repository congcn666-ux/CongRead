import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { handleSquirrelStartup, type SquirrelSpawn } from '../../src/main/squirrel-startup'

function createFakeChild() {
  return new EventEmitter()
}

describe('handleSquirrelStartup 内置 Squirrel 生命周期处理', () => {
  it('非 Windows 平台或普通启动参数直接返回 false，不派发 Update.exe 也不退出', () => {
    const spawn = vi.fn<SquirrelSpawn>()
    const onQuit = vi.fn()

    expect(handleSquirrelStartup({
      platform: 'linux',
      argv: ['CongRead', '--squirrel-install'],
      execPath: '/opt/CongRead/CongRead',
      spawn,
      onQuit,
    })).toBe(false)

    expect(handleSquirrelStartup({
      platform: 'win32',
      argv: ['C:\\Users\\demo\\AppData\\Local\\CongRead\\app-0.5.0\\CongRead.exe'],
      execPath: 'C:\\Users\\demo\\AppData\\Local\\CongRead\\app-0.5.0\\CongRead.exe',
      spawn,
      onQuit,
    })).toBe(false)

    expect(spawn).not.toHaveBeenCalled()
    expect(onQuit).not.toHaveBeenCalled()
  })

  it.each([
    ['--squirrel-install', '--createShortcut=CongRead.exe'],
    ['--squirrel-updated', '--createShortcut=CongRead.exe'],
    ['--squirrel-uninstall', '--removeShortcut=CongRead.exe'],
  ] as const)('%s 调用上层目录 Update.exe %s 并在进程结束或出错后仅退出一次', (flag, expectedArg) => {
    const child = createFakeChild()
    const spawn = vi.fn<SquirrelSpawn>(() => child)
    const onQuit = vi.fn()
    const execPath = path.join('C:', 'Users', 'demo', 'AppData', 'Local', 'CongRead', 'app-0.5.0', 'CongRead.exe')

    const handled = handleSquirrelStartup({
      platform: 'win32',
      argv: [execPath, flag],
      execPath,
      spawn,
      onQuit,
    })

    expect(handled).toBe(true)
    expect(spawn).toHaveBeenCalledExactlyOnceWith(
      path.resolve(path.dirname(execPath), '..', 'Update.exe'),
      [expectedArg],
      { detached: true },
    )
    expect(onQuit).not.toHaveBeenCalled()

    child.emit('error', new Error('ENOENT'))
    child.emit('close', 0)
    expect(onQuit).toHaveBeenCalledTimes(1)
  })

  it('--squirrel-obsolete 直接触发退出而不启动 Update.exe', () => {
    const spawn = vi.fn<SquirrelSpawn>()
    const onQuit = vi.fn()
    const execPath = 'C:\\Users\\demo\\AppData\\Local\\CongRead\\app-0.5.0\\CongRead.exe'

    expect(handleSquirrelStartup({
      platform: 'win32',
      argv: [execPath, '--squirrel-obsolete'],
      execPath,
      spawn,
      onQuit,
    })).toBe(true)

    expect(spawn).not.toHaveBeenCalled()
    expect(onQuit).toHaveBeenCalledTimes(1)
  })

  it('package.json 与 THIRD_PARTY_NOTICES.md 已移除冗余的 electron-squirrel-startup 依赖', () => {
    const manifest = JSON.parse(readFileSync(path.resolve('package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
    }
    expect(manifest.dependencies?.['electron-squirrel-startup']).toBeUndefined()
    expect(manifest.devDependencies?.['@types/electron-squirrel-startup']).toBeUndefined()
    const notices = readFileSync(path.resolve('THIRD_PARTY_NOTICES.md'), 'utf8')
    expect(notices).not.toContain('electron-squirrel-startup')
  })
})
