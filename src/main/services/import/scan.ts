import { execFile } from 'node:child_process'
import { opendir } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { ImportError, type ImportErrorCode } from './errors'
import { inspectImportPath, normalizeImportPath, sourceError } from './source'

export interface ImportCandidate {
  filePath: string
  allowedRoot?: string
  errorCode?: ImportErrorCode
}

const execute = promisify(execFile)

async function hiddenDirectory(directory: string, signal: AbortSignal) {
  if (path.basename(directory).startsWith('.')) return true
  if (process.platform !== 'win32') return false
  // Node's fs.Stats omits FILE_ATTRIBUTE_HIDDEN. Read only the ASCII attribute
  // column, never decode a native path from the console's localized output.
  const command = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'attrib.exe')
  const { stdout } = await execute(command, [directory, '/L'], { windowsHide: true, signal })
  if (!/^[A-Z ]{21}/.test(stdout)) throw new ImportError('FILE_NOT_READABLE')
  return stdout.slice(0, 21).includes('H')
}

function check(signal: AbortSignal) {
  if (signal.aborted) throw new ImportError('CANCELLED')
}

/** Do not follow links, including junctions back to an ancestor. At most one directory stays open. */
export async function* scanFolder(root: string, signal: AbortSignal): AsyncGenerator<ImportCandidate> {
  check(signal)
  const allowedRoot = normalizeImportPath(root)
  const pending = [allowedRoot]
  while (pending.length) {
    check(signal)
    const directory = pending.pop()!
    try {
      const { canonical } = await inspectImportPath(normalizeImportPath(directory), 'directory')
      if (directory !== allowedRoot && await hiddenDirectory(canonical, signal)) continue
      check(signal)
      for await (const entry of await opendir(canonical)) {
        check(signal)
        const filePath = path.join(canonical, entry.name)
        if (entry.isSymbolicLink()) yield { filePath, allowedRoot, errorCode: 'PATH_NOT_ALLOWED' }
        else if (entry.isDirectory()) pending.push(filePath)
        else if (entry.isFile()) yield { filePath, allowedRoot }
      }
    } catch (error) {
      check(signal)
      yield { filePath: directory, allowedRoot, errorCode: sourceError(error).code }
    }
  }
  check(signal)
}
