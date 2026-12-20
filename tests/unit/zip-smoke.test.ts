import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildZipSmokeEnv, resolveZipArchive, verifyUnpackedApp } from '../../scripts/zip-smoke.mjs'
import { resolveE2eLaunch } from '../e2e/executable'

const created: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  created.push(dir)
  return dir
}

afterEach(() => {
  while (created.length) rmSync(created.pop()!, { recursive: true, force: true })
})

describe('ZIP 成品解包冒烟辅助逻辑', () => {
  it('按版本与架构严格定位当前 ZIP，忽略旧版本残留且缺失时报错', () => {
    const root = tempDir('congread-zip-resolve-')
    const zipDir = path.join(root, 'out', 'make', 'zip', 'win32', 'x64')
    mkdirSync(zipDir, { recursive: true })
    writeFileSync(path.join(zipDir, 'CongRead-win32-x64-0.2.0.zip'), 'old')
    expect(() => resolveZipArchive(root, '0.5.0', 'x64')).toThrow(/CongRead-win32-x64-0\.5\.0\.zip/)

    const expected = path.join(zipDir, 'CongRead-win32-x64-0.5.0.zip')
    writeFileSync(expected, 'current')
    expect(resolveZipArchive(root, '0.5.0', 'x64')).toBe(expected)
  })

  it('校验解包目录必须同时存在 CongRead.exe 与 resources/app.asar', () => {
    const dir = tempDir('congread-zip-layout-')
    expect(() => verifyUnpackedApp(dir)).toThrow(/CongRead\.exe/)

    const exe = path.join(dir, 'CongRead.exe')
    writeFileSync(exe, 'exe')
    expect(() => verifyUnpackedApp(dir)).toThrow(/app\.asar/)

    const asar = path.join(dir, 'resources', 'app.asar')
    mkdirSync(path.dirname(asar), { recursive: true })
    writeFileSync(asar, 'asar')
    expect(verifyUnpackedApp(dir)).toEqual({ appDir: dir, executablePath: exe, asarPath: asar })
  })

  it('构造解包冒烟环境变量时启用成品模式、移除 ELECTRON_RUN_AS_NODE 并保留脱敏报告路径', () => {
    const exe = path.join('C:', 'temp', 'unpacked', 'CongRead.exe')
    const env = buildZipSmokeEnv({
      PATH: 'C:\\Windows',
      ELECTRON_RUN_AS_NODE: '1',
      CONGREAD_DESKTOP_REPORT: 'C:\\temp\\zip-summary.json',
    }, exe)
    expect(env.CONGREAD_E2E_MODE).toBe('1')
    expect(env.CONGREAD_E2E_PACKAGED).toBe('1')
    expect(env.CONGREAD_E2E_BINARY).toBe(exe)
    expect(env.CONGREAD_DESKTOP_REPORT).toBe('C:\\temp\\zip-summary.json')
    expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined()
  })

  it('统一解析 E2E 启动目标：优先 CONGREAD_E2E_BINARY，其次 out 成品，默认开发模式', () => {
    const root = path.resolve('F:\\workspace\\fake')
    const customExe = path.join(root, 'tmp-zip', 'CongRead.exe')
    expect(resolveE2eLaunch({ CONGREAD_E2E_BINARY: customExe }, root, 'x64', 'dev-electron.exe')).toEqual({
      packaged: true,
      executablePath: customExe,
      args: [],
    })
    expect(resolveE2eLaunch({ CONGREAD_E2E_PACKAGED: '1' }, root, 'x64', 'dev-electron.exe')).toEqual({
      packaged: true,
      executablePath: path.join(root, 'out', 'CongRead-win32-x64', 'CongRead.exe'),
      args: [],
    })
    expect(resolveE2eLaunch({}, root, 'x64', 'dev-electron.exe')).toEqual({
      packaged: false,
      executablePath: 'dev-electron.exe',
      args: [root],
    })
  })

  it('CI 工作流配置了 ZIP 构建、解包启动冒烟与仅限脱敏摘要的失败上传', () => {
    const workflow = readFileSync(path.resolve('.github/workflows/ci.yml'), 'utf8')
    expect(workflow).toContain('maker-zip')
    expect(workflow).toContain('npm run test:zip-smoke')
    expect(workflow).toContain('zip-summary.json')
    expect(workflow).toContain('zip-failure-summary')
    expect(workflow).not.toContain('test-results')
  })
})
