import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  assertCleanInstallTarget,
  buildInstallerSmokeEnv,
  resolveSquirrelArtifacts,
  toNupkgVersion,
  verifyInstalledApp,
  writeSanitizedStageFailure,
} from '../../scripts/installer-smoke.mjs'
import { expectedPackagedAsarPath } from '../e2e/executable'

const created: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  created.push(dir)
  return dir
}

afterEach(() => {
  while (created.length) rmSync(created.pop()!, { recursive: true, force: true })
})

describe('Squirrel 安装产物独立启动检查辅助逻辑', () => {
  it('按 electron-winstaller 规则转换普通版本与预发布版本的 nupkg 版本号', () => {
    expect(toNupkgVersion('0.5.0')).toBe('0.5.0')
    expect(toNupkgVersion('1.0.0-rc.1')).toBe('1.0.0-rc1')
    expect(toNupkgVersion('0.5.1-preview.2+build.9')).toBe('0.5.1-preview2')
  })

  it('严格按版本与架构定位 Squirrel 三件产物，忽略旧版本残留且缺失时报错', () => {
    const root = tempDir('congread-squirrel-artifacts-')
    const dir = path.join(root, 'out', 'make', 'squirrel.windows', 'x64')
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, 'CongRead-0.2.0 Setup.exe'), 'old')
    writeFileSync(path.join(dir, 'CongRead-0.2.0-full.nupkg'), 'old')
    expect(() => resolveSquirrelArtifacts(root, '0.5.0', 'x64')).toThrow(/CongRead-0\.5\.0 Setup\.exe/)

    const setupExe = path.join(dir, 'CongRead-0.5.0 Setup.exe')
    const releases = path.join(dir, 'RELEASES')
    const nupkg = path.join(dir, 'CongRead-0.5.0-full.nupkg')
    writeFileSync(setupExe, 'setup')
    expect(() => resolveSquirrelArtifacts(root, '0.5.0', 'x64')).toThrow(/RELEASES/)
    writeFileSync(releases, 'sha1 CongRead-0.5.0-full.nupkg 123')
    expect(() => resolveSquirrelArtifacts(root, '0.5.0', 'x64')).toThrow(/CongRead-0\.5\.0-full\.nupkg/)
    writeFileSync(nupkg, 'pkg')

    expect(resolveSquirrelArtifacts(root, '0.5.0', 'x64')).toEqual({
      setupExe,
      releases,
      nupkg,
      nupkgVersion: '0.5.0',
    })
  })

  it('若安装目标目录已存在则拒绝覆盖，避免破坏本机已有安装', () => {
    const parent = tempDir('congread-install-clean-')
    const target = path.join(parent, 'CongRead')
    expect(() => assertCleanInstallTarget(target)).not.toThrow()
    mkdirSync(target, { recursive: true })
    expect(() => assertCleanInstallTarget(target)).toThrow(/已存在/)
  })

  it('校验安装后目录必须包含 Update.exe、stub 与 app-<version> 下的真实 exe 及 app.asar', () => {
    const installDir = tempDir('congread-installed-layout-')
    expect(() => verifyInstalledApp(installDir, '0.5.0')).toThrow(/Update\.exe/)

    const updateExe = path.join(installDir, 'Update.exe')
    const stubExe = path.join(installDir, 'CongRead.exe')
    const versionDir = path.join(installDir, 'app-0.5.0')
    const executablePath = path.join(versionDir, 'CongRead.exe')
    const asarPath = path.join(versionDir, 'resources', 'app.asar')

    writeFileSync(updateExe, 'update')
    expect(() => verifyInstalledApp(installDir, '0.5.0')).toThrow(/CongRead\.exe/)
    writeFileSync(stubExe, 'stub')
    expect(() => verifyInstalledApp(installDir, '0.5.0')).toThrow(/app-0\.5\.0/)
    mkdirSync(path.dirname(asarPath), { recursive: true })
    writeFileSync(executablePath, 'app')
    expect(() => verifyInstalledApp(installDir, '0.5.0')).toThrow(/app\.asar/)
    writeFileSync(asarPath, 'asar')

    expect(verifyInstalledApp(installDir, '0.5.0')).toEqual({
      installDir,
      updateExe,
      stubExe,
      versionDir,
      executablePath,
      asarPath,
    })
    expect(expectedPackagedAsarPath(executablePath)).toBe(asarPath)
  })

  it('构造安装冒烟环境变量并写出不含路径的白名单阶段失败摘要', () => {
    const exe = path.join('C:', 'Users', 'runner', 'AppData', 'Local', 'CongRead', 'app-0.5.0', 'CongRead.exe')
    const reportDir = tempDir('congread-installer-report-')
    const reportFile = path.join(reportDir, 'installer-summary.json')
    const env = buildInstallerSmokeEnv({
      PATH: 'C:\\Windows',
      ELECTRON_RUN_AS_NODE: '1',
      CONGREAD_DESKTOP_REPORT: reportFile,
    }, exe)
    expect(env.CONGREAD_E2E_MODE).toBe('1')
    expect(env.CONGREAD_E2E_PACKAGED).toBe('1')
    expect(env.CONGREAD_E2E_BINARY).toBe(exe)
    expect(env.CONGREAD_DESKTOP_REPORT).toBe(reportFile)
    expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined()

    writeSanitizedStageFailure(reportFile, 'install')
    const raw = readFileSync(reportFile, 'utf8')
    expect(raw).not.toContain('Users')
    expect(raw).not.toContain(reportDir)
    expect(JSON.parse(raw)).toEqual({
      status: 'failed',
      stage: 'install',
      total: 0,
      skipped: 0,
      failures: [],
    })
  })

  it('CI 工作流配置了 Squirrel 安装包构建、独立启动检查与仅限脱敏摘要的失败上传', () => {
    const workflow = readFileSync(path.resolve('.github/workflows/ci.yml'), 'utf8')
    expect(workflow).toContain('maker-squirrel')
    expect(workflow).toContain('npm run test:installer-smoke')
    expect(workflow).toContain('installer-summary.json')
    expect(workflow).toContain('installer-failure-summary')
    expect(workflow).not.toContain('test-results')
  })
})
