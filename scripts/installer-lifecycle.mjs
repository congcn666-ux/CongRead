import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  assertCleanInstallTarget,
  buildInstallerSmokeEnv,
  cleanupInstall,
  resolveLocalAppData,
  resolveSquirrelArtifacts,
  verifyInstalledApp,
} from './installer-smoke.mjs'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export function parseLifecycleModes(args) {
  const allowed = new Set(['--upgrade', '--reinstall'])
  if (args.some((arg) => !allowed.has(arg))) {
    throw new Error('Usage: node scripts/installer-lifecycle.mjs [--upgrade] [--reinstall]')
  }
  if (args.length === 0) return { upgrade: true, reinstall: true }
  return {
    upgrade: args.includes('--upgrade'),
    reinstall: args.includes('--reinstall'),
  }
}

export function buildLifecycleEnv(baseEnv, executablePath, appDataRoot) {
  const env = buildInstallerSmokeEnv(baseEnv, executablePath)
  delete env.CONGREAD_E2E_USER_DATA
  env.CONGREAD_E2E_APP_DATA_ROOT = appDataRoot
  return env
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
  if (result.status !== 0) process.exit(result.status ?? 1)
}

function silentInstall(setupExe) {
  execFileSync(setupExe, ['--silent'], {
    cwd: projectRoot,
    stdio: 'inherit',
    windowsHide: true,
    timeout: 180_000,
  })
}

function main() {
  if (process.platform !== 'win32') {
    throw new Error('安装生命周期演练仅适用于 Windows')
  }
  const modes = parseLifecycleModes(process.argv.slice(2))
  const { version } = JSON.parse(readFileSync(path.join(projectRoot, 'package.json'), 'utf8'))
  const { setupExe } = resolveSquirrelArtifacts(projectRoot, version, process.arch)
  const installDir = path.join(resolveLocalAppData(), 'CongRead')
  assertCleanInstallTarget(installDir)

  const tempParent = process.env.RUNNER_TEMP || tmpdir()
  const isolatedAppData = mkdtempSync(path.join(tempParent, 'congread-lifecycle-appdata-'))
  let installStarted = false
  try {
    installStarted = true
    if (modes.upgrade) {
      // 1) Initial install + real in-place overwrite install.
      silentInstall(setupExe)
      verifyInstalledApp(installDir, version)
      silentInstall(setupExe)
      const { executablePath } = verifyInstalledApp(installDir, version)
      const env = buildInstallerSmokeEnv(process.env, executablePath)
      runPlaywright(['legacy-upgrade.spec.ts', '--grep', '真实 0.1.0 数据无损迁移'], env)
      cleanupInstall(installDir)
      if (existsSync(installDir)) throw new Error('覆盖升级演练卸载后仍有残留目录')
    }

    if (modes.reinstall) {
      // 2) Clean install -> seed library & progress -> real uninstall -> verify data retained -> reinstall -> resume.
      silentInstall(setupExe)
      const firstInstall = verifyInstalledApp(installDir, version)
      const firstEnv = {
        ...buildLifecycleEnv(process.env, firstInstall.executablePath, isolatedAppData),
        CONGREAD_REINSTALL_PHASE: 'seed',
      }
      runPlaywright(['install-reinstall-retention.spec.ts'], firstEnv)

      cleanupInstall(installDir)
      if (existsSync(installDir)) throw new Error('卸载后安装目录未清理')
      const preservedUserData = path.join(isolatedAppData, 'CongRead')
      if (!existsSync(path.join(preservedUserData, 'congread.sqlite'))) {
        throw new Error('卸载后用户数据目录中的 congread.sqlite 未保留')
      }

      silentInstall(setupExe)
      const secondInstall = verifyInstalledApp(installDir, version)
      const secondEnv = {
        ...buildLifecycleEnv(process.env, secondInstall.executablePath, isolatedAppData),
        CONGREAD_REINSTALL_PHASE: 'verify',
      }
      runPlaywright(['install-reinstall-retention.spec.ts'], secondEnv)
    }
  } finally {
    if (installStarted && existsSync(installDir)) {
      cleanupInstall(installDir)
    }
    rmSync(isolatedAppData, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main()
}
