// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { resolveSqliteSmokeOutputPath, runSqliteSmoke, writeSqliteSmokeResult } from '../../src/main/db/sqlite-smoke'
import { isSupportedNodeVersion } from '../../scripts/node-version-policy.mjs'

const tempRoots: string[] = []

function createTempRoot(): string {
  const directory = mkdtempSync(path.join(tmpdir(), 'congread-sqlite-smoke-'))
  tempRoots.push(directory)
  return directory
}

afterEach(() => {
  for (const directory of tempRoots.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe('SQLite 驱动烟雾验证', () => {
  it('使用内置驱动执行 FTS5 建表、写入和查询', () => {
    const result = runSqliteSmoke()
    expect(result.fts5).toBe(true)
    expect(result.query).toBe('CongRead sqlite smoke')
    expect(result.sqlite).toMatch(/^\d+\.\d+\.\d+$/)
    expect(result).toMatchObject({ runtime: 'node', electron: null, arch: process.arch, isPackaged: false, asar: false })
  })

  it('仅在显式 E2E 模式下保留打包自检入口', () => {
    const source = readFileSync(path.resolve('src/main/app.ts'), 'utf8')
    expect(source).toContain("process.env.CONGREAD_E2E_MODE === '1'")
    expect(source).toContain('CONGREAD_SQLITE_SMOKE_TOKEN')
    expect(source).toContain("app.getPath('temp')")
    expect(source).toContain('isPackaged: app.isPackaged')
    expect(source).toContain("app.getAppPath().endsWith('app.asar')")
    expect(source).not.toContain('CONGREAD_SQLITE_SMOKE_OUTPUT')
  })

  it('Electron 开发自检显式结束应用生命周期', () => {
    const source = readFileSync(path.resolve('scripts/sqlite-smoke.mjs'), 'utf8')
    expect(source).toContain('await new Promise((resolve) => process.stdout.write(output, resolve))')
    expect(source).toContain('if (isElectron) process.exit(exitCode)')
  })

  it('开发文档与 package 元数据使用相同 Node 下限', () => {
    const packageJson = JSON.parse(readFileSync(path.resolve('package.json'), 'utf8')) as { engines: { node: string }; scripts: Record<string, string> }
    const readme = readFileSync(path.resolve('README.md'), 'utf8')
    const readmeZh = readFileSync(path.resolve('README.zh-CN.md'), 'utf8')
    expect(packageJson.engines.node).toBe('>=24.12.0')
    expect(packageJson.scripts.package).toContain('node scripts/check-node-version.mjs &&')
    expect(packageJson.scripts.make).toContain('node scripts/check-node-version.mjs &&')
    expect(readme).toContain('Node.js 24.12 or newer')
    expect(readme).toContain('not supported on Node.js 24.16.x')
    expect(readmeZh).toContain('Node.js 24.12 或更高版本')
    expect(readmeZh).toContain('暂不支持 Node.js 24.16.x')
  })

  it.each([
    ['23.99.0', 1],
    ['24.11.99', 1],
    ['24.12.0', 0],
    ['24.15.0', 0],
    ['24.16.0', 1],
    ['24.16.99', 1],
    ['24.17.0', 0],
    ['24.19.1', 0],
    ['24.20.0', 0],
    ['25.0.0', 0],
    ['not-a-version', 1],
  ])('打包版本策略对 Node %s 返回状态 %i', (version, status) => {
    expect(isSupportedNodeVersion(version)).toBe(status === 0)
  })

  it('打包 CLI 始终校验真实 Node 版本', () => {
    const result = spawnSync(process.execPath, ['scripts/check-node-version.mjs'], { cwd: path.resolve('.'), encoding: 'utf8' })
    expect(result.status).toBe(isSupportedNodeVersion(process.versions.node) ? 0 : 1)
    if (result.status === 0) expect(result.stderr).toBe('')
    else expect(result.stderr).toContain(`当前为 ${process.versions.node}`)
  })

  it('只接受安全 token 并把结果限制在应用临时目录', () => {
    const directory = createTempRoot()
    const outputPath = resolveSqliteSmokeOutputPath(directory, 'package-a1')

    expect(outputPath).toBe(path.join(path.resolve(directory), 'congread-sqlite-package-a1.json'))
    expect(writeSqliteSmokeResult(directory, 'package-a1')).toBe(outputPath)
    expect(JSON.parse(readFileSync(outputPath, 'utf8'))).toMatchObject({ fts5: true })
  })

  it.each(['../escape', '..', 'escape.json', 'a/b', 'a\\b', '', 'UPPER'])('拒绝可能逃逸临时目录的 token：%s', (token) => {
    const directory = createTempRoot()
    expect(() => resolveSqliteSmokeOutputPath(directory, token)).toThrow('Invalid SQLite smoke output token')
    expect(existsSync(path.resolve(directory, '..', 'escape'))).toBe(false)
  })

  it('使用独占创建，拒绝覆盖临时目录中的已有文件', () => {
    const directory = createTempRoot()
    const outputPath = resolveSqliteSmokeOutputPath(directory, 'existing')
    writeFileSync(outputPath, 'sentinel', 'utf8')

    expect(() => writeSqliteSmokeResult(directory, 'existing')).toThrow()
    expect(readFileSync(outputPath, 'utf8')).toBe('sentinel')
  })
})
