import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ALLOWED_STAGES = new Set(['artifacts', 'preflight', 'install', 'layout', 'cleanup'])

export function toNupkgVersion(version) {
  const withoutBuild = version.split('+', 1)[0]
  const dash = withoutBuild.indexOf('-')
  if (dash < 0) return withoutBuild
  const core = withoutBuild.slice(0, dash)
  const prerelease = withoutBuild.slice(dash + 1).replace(/\./g, '')
  return `${core}-${prerelease}`
}

export function resolveSquirrelArtifacts(root, version, arch = process.arch) {
  const nupkgVersion = toNupkgVersion(version)
  const dir = path.join(root, 'out', 'make', 'squirrel.windows', arch)
  const setupName = `CongRead-${version} Setup.exe`
  const nupkgName = `CongRead-${nupkgVersion}-full.nupkg`
  const setupExe = path.join(dir, setupName)
  const releases = path.join(dir, 'RELEASES')
  const nupkg = path.join(dir, nupkgName)
  if (!existsSync(setupExe) || !statSync(setupExe).isFile()) {
    throw new Error(`未找到当前版本的 Squirrel 安装程序：${setupName}`)
  }
  if (!existsSync(releases) || !statSync(releases).isFile()) {
    throw new Error('未找到 Squirrel 产物：RELEASES')
  }
  if (!existsSync(nupkg) || !statSync(nupkg).isFile()) {
    throw new Error(`未找到当前版本的 Squirrel 包：${nupkgName}`)
  }
  return { setupExe, releases, nupkg, nupkgVersion }
}

export function assertCleanInstallTarget(installDir) {
  if (existsSync(installDir)) {
    throw new Error('目标安装目录已存在，拒绝覆盖本机已有安装')
  }
}

export function verifyInstalledApp(installDir, version) {
  const nupkgVersion = toNupkgVersion(version)
  const updateExe = path.join(installDir, 'Update.exe')
  if (!existsSync(updateExe) || !statSync(updateExe).isFile()) {
    throw new Error('安装目录缺少 Update.exe')
  }
  const stubExe = path.join(installDir, 'CongRead.exe')
  if (!existsSync(stubExe) || !statSync(stubExe).isFile()) {
    throw new Error('安装目录缺少顶层 CongRead.exe 入口')
  }
  const versionDir = path.join(installDir, `app-${nupkgVersion}`)
  const executablePath = path.join(versionDir, 'CongRead.exe')
  if (!existsSync(executablePath) || !statSync(executablePath).isFile()) {
    throw new Error(`安装目录缺少 app-${nupkgVersion}\\CongRead.exe`)
  }
  const asarPath = path.join(versionDir, 'resources', 'app.asar')
  if (!existsSync(asarPath) || !statSync(asarPath).isFile()) {
    throw new Error(`安装目录缺少 app-${nupkgVersion}\\resources\\app.asar`)
  }
  return { installDir, updateExe, stubExe, versionDir, executablePath, asarPath }
}

export function buildInstallerSmokeEnv(baseEnv, executablePath) {
  const env = { ...baseEnv }
  delete env.ELECTRON_RUN_AS_NODE
  env.CONGREAD_E2E_MODE = '1'
  env.CONGREAD_E2E_PACKAGED = '1'
  env.CONGREAD_E2E_BINARY = executablePath
  return env
}

export function writeSanitizedStageFailure(reportFile, stage) {
  if (!reportFile) return
  const safeStage = ALLOWED_STAGES.has(stage) ? stage : 'unknown'
  writeFileSync(reportFile, JSON.stringify({
    status: 'failed',
    stage: safeStage,
    total: 0,
    skipped: 0,
    failures: [],
  }, null, 2))
}

export function resolveLocalAppData() {
  const powershell = path.win32.join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  )
  try {
    const resolved = execFileSync(
      powershell,
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', "[Environment]::GetFolderPath('LocalApplicationData')"],
      { encoding: 'utf8', windowsHide: true, timeout: 10_000 },
    ).trim()
    if (resolved) return resolved
  } catch { /* Fall back to LOCALAPPDATA when PowerShell query is unavailable. */ }
  const fallback = process.env.LOCALAPPDATA?.trim()
  if (!fallback) throw new Error('无法解析 Windows LocalApplicationData 目录')
  return fallback
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

export function cleanupInstall(installDir) {
  const updateExe = path.join(installDir, 'Update.exe')
  if (existsSync(updateExe)) {
    spawnSync(updateExe, ['--uninstall', '-s'], {
      cwd: projectRoot,
      stdio: 'inherit',
      windowsHide: true,
      timeout: 60_000,
    })
  }
  // Update.exe leaves itself and a .dead marker until its process exits.
  for (let attempt = 0; attempt < 20; attempt++) {
    if (!existsSync(installDir)) return
    try {
      rmSync(installDir, { recursive: true, force: true })
      if (!existsSync(installDir)) return
    } catch { /* Retry while Update.exe finishes releasing handles. */ }
    sleepSync(250)
  }
  if (existsSync(installDir)) {
    throw new Error('卸载后仍存在残留安装目录')
  }
}

function runPlaywright(args, env) {
  const cli = path.join(projectRoot, 'node_modules', '@playwright', 'test', 'cli.js')
  const result = spawnSync(process.execPath, [cli, 'test', ...args], {
    cwd: projectRoot,
    env,
    stdio: 'inherit',
    windowsHide: true,
  })
  if (result.error) throw result.error
  return result.status ?? 1
}

function main() {
  if (process.platform !== 'win32') {
    throw new Error('安装产物独立启动检查仅适用于 Windows')
  }
  const reportFile = process.env.CONGREAD_DESKTOP_REPORT
  const { version } = JSON.parse(readFileSync(path.join(projectRoot, 'package.json'), 'utf8'))
  let stage = 'artifacts'
  let installStarted = false
  let installDir = ''
  let exitCode = 0
  try {
    const { setupExe } = resolveSquirrelArtifacts(projectRoot, version, process.arch)
    stage = 'preflight'
    installDir = path.join(resolveLocalAppData(), 'CongRead')
    assertCleanInstallTarget(installDir)

    stage = 'install'
    installStarted = true
    execFileSync(setupExe, ['--silent'], {
      cwd: projectRoot,
      stdio: 'inherit',
      windowsHide: true,
      timeout: 180_000,
    })

    stage = 'layout'
    const { executablePath } = verifyInstalledApp(installDir, version)

    stage = 'smoke'
    const env = buildInstallerSmokeEnv(process.env, executablePath)
    exitCode = runPlaywright([
      'install-clean-first-launch.spec.ts',
      'short-path.spec.ts',
      'background-window.spec.ts',
      'app-identity.spec.ts',
      '--grep',
      '干净用户环境首次启动|@desktop-smoke|测试窗不可聚焦|独立应用名',
    ], env)
  } catch (error) {
    if (stage !== 'smoke') writeSanitizedStageFailure(reportFile, stage)
    throw error
  } finally {
    if (installStarted && installDir) {
      try {
        cleanupInstall(installDir)
      } catch (cleanupError) {
        if (exitCode === 0) {
          writeSanitizedStageFailure(reportFile, 'cleanup')
          throw cleanupError
        }
      }
    }
  }
  if (exitCode !== 0) process.exit(exitCode)
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main()
}
