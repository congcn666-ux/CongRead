import { spawn as nodeSpawn } from 'node:child_process'
import type { EventEmitter } from 'node:events'
import path from 'node:path'

export type SquirrelSpawn = (
  command: string,
  args: readonly string[],
  options: { readonly detached: true },
) => Pick<EventEmitter, 'once'>

export interface SquirrelStartupOptions {
  readonly platform?: NodeJS.Platform
  readonly argv?: readonly string[]
  readonly execPath?: string
  readonly spawn?: SquirrelSpawn
  readonly onQuit: () => void
}

function runUpdateExe(
  execPath: string,
  args: readonly string[],
  spawn: SquirrelSpawn,
  onQuit: () => void,
): void {
  const updateExe = path.resolve(path.dirname(execPath), '..', 'Update.exe')
  let settled = false
  const done = () => {
    if (settled) return
    settled = true
    onQuit()
  }
  const child = spawn(updateExe, args, { detached: true })
  child.once('close', done)
  child.once('error', done)
}

/**
 * Handles Windows Squirrel.Windows installer lifecycle events without external dependencies.
 * Returns true when the process was invoked for an installer hook and must exit early.
 */
export function handleSquirrelStartup(options: SquirrelStartupOptions): boolean {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') return false

  const argv = options.argv ?? process.argv
  const command = argv[1]
  if (!command) return false

  const execPath = options.execPath ?? process.execPath
  const target = path.basename(execPath)
  const spawn = options.spawn ?? ((cmd, args, spawnOptions) => nodeSpawn(cmd, [...args], spawnOptions))

  if (command === '--squirrel-install' || command === '--squirrel-updated') {
    runUpdateExe(execPath, [`--createShortcut=${target}`], spawn, options.onQuit)
    return true
  }
  if (command === '--squirrel-uninstall') {
    runUpdateExe(execPath, [`--removeShortcut=${target}`], spawn, options.onQuit)
    return true
  }
  if (command === '--squirrel-obsolete') {
    options.onQuit()
    return true
  }
  return false
}
