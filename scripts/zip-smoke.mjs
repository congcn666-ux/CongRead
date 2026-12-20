import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export function resolveZipArchive(root, version, arch = process.arch) {
  const fileName = `CongRead-win32-${arch}-${version}.zip`
  const archivePath = path.join(root, 'out', 'make', 'zip', 'win32', arch, fileName)
  if (!existsSync(archivePath) || !statSync(archivePath).isFile()) {
    throw new Error(`未找到当前版本的 ZIP 成品：${fileName}`)
  }
  return archivePath
}

export function verifyUnpackedApp(extractDir) {
  const executablePath = path.join(extractDir, 'CongRead.exe')
  if (!existsSync(executablePath) || !statSync(executablePath).isFile()) {
    throw new Error('解包目录缺少 CongRead.exe')
  }
  const asarPath = path.join(extractDir, 'resources', 'app.asar')
  if (!existsSync(asarPath) || !statSync(asarPath).isFile()) {
    throw new Error('解包目录缺少 resources/app.asar')
  }
  return { appDir: extractDir, executablePath, asarPath }
}

export function buildZipSmokeEnv(baseEnv, executablePath) {
  const env = { ...baseEnv }
  delete env.ELECTRON_RUN_AS_NODE
  env.CONGREAD_E2E_MODE = '1'
  env.CONGREAD_E2E_PACKAGED = '1'
  env.CONGREAD_E2E_BINARY = executablePath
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

function main() {
  if (process.platform !== 'win32') {
    throw new Error('ZIP 解包启动检查仅适用于 Windows')
  }
  const { version } = JSON.parse(readFileSync(path.join(projectRoot, 'package.json'), 'utf8'))
  const archivePath = resolveZipArchive(projectRoot, version, process.arch)
  const tempParent = process.env.RUNNER_TEMP || tmpdir()
  const extractDir = mkdtempSync(path.join(tempParent, 'congread-zip-smoke-'))
  try {
    execFileSync('tar', ['-xf', archivePath, '-C', extractDir], {
      cwd: projectRoot,
      stdio: 'inherit',
      windowsHide: true,
    })
    const { executablePath } = verifyUnpackedApp(extractDir)
    const env = buildZipSmokeEnv(process.env, executablePath)
    runPlaywright(['short-path.spec.ts', 'background-window.spec.ts', 'app-identity.spec.ts', '--grep', '@desktop-smoke|测试窗不可聚焦|独立应用名'], env)
  } finally {
    rmSync(extractDir, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main()
}
