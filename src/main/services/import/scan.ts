import { execFile } from 'node:child_process'
import { access, constants, opendir } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { ImportError, type ImportErrorCode } from './errors'
import { samePath } from '../../fs/canonical-path'
import { importFormat, inspectImportPath, normalizeImportPath, sourceError } from './source'
import type { BookFormat } from '../../../shared/domain'

export interface ImportCandidate {
  filePath: string
  allowedRoot?: string
  errorCode?: ImportErrorCode
}

const execute = promisify(execFile)
const byPath = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })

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

export async function collectDrop(paths: readonly string[], formats: readonly BookFormat[], signal: AbortSignal) {
  const candidates: ImportCandidate[] = []
  for (const filePath of paths) {
    check(signal)
    try {
      const { canonical, stats } = await inspectImportPath(normalizeImportPath(filePath), 'either')
      if (stats.isDirectory()) {
        for (const item of await collectFolder(canonical, formats, signal)) candidates.push(item)
      } else {
        const format = importFormat(canonical)
        candidates.push(format && formats.includes(format)
          ? { filePath: canonical } : { filePath: canonical, errorCode: 'UNSUPPORTED_FORMAT' })
      }
    } catch (error) {
      check(signal)
      candidates.push({ filePath, errorCode: sourceError(error).code })
    }
  }
  check(signal)
  return candidates
}

export async function collectFolder(root: string, formats: readonly BookFormat[], signal: AbortSignal) {
  const candidates: ImportCandidate[] = []
  for await (const item of scanFolder(root, signal)) {
    if (item.errorCode) {
      candidates.push(item)
      continue
    }
    const format = importFormat(item.filePath)
    if (!format || !formats.includes(format)) continue
    try {
      const { canonical } = await inspectImportPath(normalizeImportPath(item.filePath), 'file')
      await access(canonical, constants.R_OK)
      candidates.push({ ...item, filePath: canonical })
    } catch (error) {
      candidates.push({ ...item, errorCode: sourceError(error).code })
    }
  }
  check(signal)
  return candidates.sort((a, b) => byPath.compare(a.filePath, b.filePath) ||
    (a.filePath < b.filePath ? -1 : a.filePath > b.filePath ? 1 : 0))
}

/** Do not follow links, including junctions back to an ancestor. At most one directory stays open. */
export async function* scanFolder(root: string, signal: AbortSignal): AsyncGenerator<ImportCandidate> {
  check(signal)
  const normalizedRoot = normalizeImportPath(root)
  let allowedRoot = normalizedRoot
  try {
    allowedRoot = (await inspectImportPath(normalizedRoot, 'directory')).canonical
  } catch (error) {
    check(signal)
    yield { filePath: normalizedRoot, allowedRoot: normalizedRoot, errorCode: sourceError(error).code }
    return
  }
  const pending = [allowedRoot]
  while (pending.length) {
    check(signal)
    const directory = pending.pop()!
    try {
      const { canonical } = await inspectImportPath(normalizeImportPath(directory), 'directory')
      if (!samePath(canonical, allowedRoot) && await hiddenDirectory(canonical, signal)) continue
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
