import { lstatSync, readdirSync, type BigIntStats } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import path from 'node:path'

export function samePath(left: string, right: string): boolean {
  const normalize = (value: string) => path.normalize(value)
  const normalizedLeft = normalize(left)
  const normalizedRight = normalize(right)
  return process.platform === 'win32'
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight
}

function identified(stats: BigIntStats): boolean {
  return stats.ino !== 0n
}

function pickLongName(part: string, stats: BigIntStats, entries: readonly string[], identities: readonly BigIntStats[]): string | null {
  const named = entries.find((entry) => entry.toLowerCase() === part.toLowerCase())
  if (named) return named
  if (!identified(stats)) return null
  let found: string | null = null
  for (let index = 0; index < entries.length; index += 1) {
    const current = identities[index]!
    if (current.dev === stats.dev && current.ino === stats.ino) {
      if (found) return null
      found = entries[index]!
    }
  }
  return found
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
}

async function windowsLongName(parent: string, part: string): Promise<string | null> {
  const stats = await lstat(path.join(parent, part), { bigint: true })
  const listed = await readdir(parent)
  const entries: string[] = []
  const identities: BigIntStats[] = []
  for (const entry of listed) {
    try {
      identities.push(await lstat(path.join(parent, entry), { bigint: true }))
      entries.push(entry)
    } catch (error) {
      if (!missing(error)) throw error
    }
  }
  return pickLongName(part, stats, entries, identities)
}

function windowsLongNameSync(parent: string, part: string): string | null {
  const stats = lstatSync(path.join(parent, part), { bigint: true })
  const listed = readdirSync(parent)
  const entries: string[] = []
  const identities: BigIntStats[] = []
  for (const entry of listed) {
    try {
      identities.push(lstatSync(path.join(parent, entry), { bigint: true }))
      entries.push(entry)
    } catch (error) {
      if (!missing(error)) throw error
    }
  }
  return pickLongName(part, stats, entries, identities)
}

/** Expand Windows 8.3 names without following reparse points. */
export async function expandWindowsPath(candidate: string): Promise<string> {
  if (process.platform !== 'win32') return candidate
  const resolved = path.resolve(candidate)
  const root = path.parse(resolved).root
  const parts = resolved.slice(root.length).split(path.sep).filter(Boolean)
  let current = root
  for (const part of parts) {
    if (!part.includes('~')) {
      current = path.join(current, part)
      await lstat(current)
      continue
    }
    const name = await windowsLongName(current, part)
    if (!name) return resolved
    current = path.join(current, name)
  }
  return current
}

export function expandWindowsPathSync(candidate: string): string {
  if (process.platform !== 'win32') return candidate
  const resolved = path.resolve(candidate)
  const root = path.parse(resolved).root
  const parts = resolved.slice(root.length).split(path.sep).filter(Boolean)
  let current = root
  for (const part of parts) {
    if (!part.includes('~')) {
      current = path.join(current, part)
      lstatSync(current)
      continue
    }
    const name = windowsLongNameSync(current, part)
    if (!name) return resolved
    current = path.join(current, name)
  }
  return current
}

/** True when candidate is the same location as realpath, including an 8.3 alias. */
export async function matchesCanonicalPath(candidate: string, canonical: string): Promise<boolean> {
  if (samePath(candidate, canonical)) return true
  if (process.platform !== 'win32') return false
  try {
    return samePath(await expandWindowsPath(candidate), canonical)
  } catch {
    return false
  }
}

export function matchesCanonicalPathSync(candidate: string, canonical: string): boolean {
  if (samePath(candidate, canonical)) return true
  if (process.platform !== 'win32') return false
  try {
    return samePath(expandWindowsPathSync(candidate), canonical)
  } catch {
    return false
  }
}
