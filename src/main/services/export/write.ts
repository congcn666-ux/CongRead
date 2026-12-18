import { randomUUID } from 'node:crypto'
import { lstatSync, renameSync } from 'node:fs'
import { open, realpath, unlink, type FileHandle } from 'node:fs/promises'
import path from 'node:path'

function identity(filename: string) {
  const stat = lstatSync(filename, { bigint: true, throwIfNoEntry: false })
  if (!stat) return null
  if (!stat.isFile() || stat.nlink !== 1n) throw new Error('Unsafe export target')
  return [stat.dev, stat.ino, stat.ctimeNs, stat.size].join(':')
}

type ExportContent = string | ((handle: FileHandle) => Promise<void>)

async function stage(handle: FileHandle, content: ExportContent) {
  try {
    if (typeof content === 'string') await handle.writeFile(content, 'utf8')
    else await content(handle)
    await handle.sync()
    return await handle.stat({ bigint: true })
  } finally { await handle.close() }
}

/** Only the final same-directory rename can affect an existing destination. */
export async function writeExport(userData: string, destination: string, content: ExportContent, check: () => void) {
  const [profile, directory] = await Promise.all([realpath(userData), realpath(path.dirname(destination))])
  const relative = path.relative(profile, directory)
  if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)) {
    throw new Error('Cannot export inside the application profile')
  }
  const target = path.join(directory, path.basename(destination))
  const original = identity(target)
  check()
  const temporary = path.join(directory, '.congread-' + randomUUID() + '.tmp')
  const handle = await open(temporary, 'wx', 0o600)
  try {
    const written = await stage(handle, content)
    check()
    const staged = lstatSync(temporary, { bigint: true })
    if (staged.dev !== written.dev || staged.ino !== written.ino || staged.nlink !== 1n ||
      staged.size !== written.size || identity(target) !== original) throw new Error('Export destination changed')
    renameSync(temporary, target)
  } catch (error) {
    await unlink(temporary).catch(() => undefined)
    throw error
  }
}
