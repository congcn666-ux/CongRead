import { createHash } from 'node:crypto'
import { mkdtemp, open, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { UpdateErrorCode } from '../../../shared/updates'
import { verifyWindowsSignature } from './authenticode'
import { stablePath } from './policy'

export interface UpdatePackagePlan {
  readonly version: string
  readonly bytes: number
  readonly sha256: string
  readonly signerSha256: string
  readonly feed: string | null
  readonly installer?: Uint8Array
}

export type UpdateDownloadFailure = Extract<UpdateErrorCode, 'OFFLINE' | 'PACKAGE_REJECTED' | 'SIGNATURE_REJECTED' | 'DOWNLOAD_INTERRUPTED' | 'CANCELLED'>

export type UpdateDownloadOutcome =
  | { readonly ok: true; readonly file: string }
  | { readonly ok: false; readonly error: UpdateDownloadFailure }

type PackageResponse = { readonly status: number; readonly body: Uint8Array | null; readonly error?: UpdateDownloadFailure }

export interface UpdateDownloadOptions {
  readonly signal: AbortSignal
  readonly directory?: string
  readonly verifySignature?: (file: string, signerSha256: string) => Promise<boolean>
  readonly fetchPackage?: (url: string, bytes: number, signal: AbortSignal) => Promise<PackageResponse>
  readonly onProgress?: (received: number) => void
}

function installerName(version: string): string {
  return `CongRead-${version}-win32-x64-Setup.exe`
}

function packageUrl(feed: string, version: string): URL | null {
  let url: URL
  let root: URL
  try {
    root = new URL(feed)
    url = new URL(installerName(version), feed)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || root.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null
  if (url.origin !== root.origin || root.pathname !== stablePath || url.pathname !== stablePath + installerName(version)) return null
  return url
}

async function readLimited(response: PackageResponse, expected: number, signal: AbortSignal): Promise<Uint8Array | UpdateDownloadFailure> {
  if (signal.aborted || response.error === 'CANCELLED') return 'CANCELLED'
  if (response.error) return response.error
  if (response.status >= 300 && response.status < 400) return 'PACKAGE_REJECTED'
  if (response.status === 0 || response.status >= 400 || !response.body) return 'OFFLINE'
  if (response.body.byteLength !== expected) return 'PACKAGE_REJECTED'
  return response.body
}

async function defaultFetch(url: string, expected: number, signal: AbortSignal, onProgress?: (received: number) => void): Promise<PackageResponse> {
  const response = await fetch(url, { redirect: 'manual', signal, headers: { accept: 'application/octet-stream' } })
  if (signal.aborted) return { status: response.status, body: null, error: 'CANCELLED' }
  if (response.status >= 300 && response.status < 400) return { status: response.status, body: null, error: 'PACKAGE_REJECTED' }
  if (!response.ok || !response.body) return { status: response.status, body: null, error: 'OFFLINE' }
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared !== expected) return { status: response.status, body: null, error: 'PACKAGE_REJECTED' }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let received = 0
  try {
    while (true) {
      if (signal.aborted) {
        await reader.cancel().catch(() => undefined)
        return { status: response.status, body: null, error: 'CANCELLED' }
      }
      const step = await reader.read()
      if (step.done) break
      received += step.value.byteLength
      if (received < expected) onProgress?.(received)
      if (received > expected) {
        await reader.cancel().catch(() => undefined)
        return { status: response.status, body: null, error: 'PACKAGE_REJECTED' }
      }
      chunks.push(step.value)
    }
  } catch {
    return { status: 0, body: null, error: signal.aborted ? 'CANCELLED' : 'OFFLINE' }
  }
  if (received !== expected) return { status: response.status, body: null, error: 'PACKAGE_REJECTED' }
  const body = new Uint8Array(received)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { status: response.status, body }
}

async function removeDirectory(directory: string | null): Promise<void> {
  if (!directory) return
  await rm(directory, { recursive: true, force: true }).catch(() => undefined)
}

export async function downloadVerifiedPackage(plan: UpdatePackagePlan, options: UpdateDownloadOptions): Promise<UpdateDownloadOutcome> {
  const verifySignature = options.verifySignature ?? verifyWindowsSignature
  const fetchPackage = options.fetchPackage ?? ((url: string, bytes: number, signal: AbortSignal) => defaultFetch(url, bytes, signal, options.onProgress))
  let directory: string | null = null
  let keep = false
  try {
    if (options.signal.aborted) return { ok: false, error: 'CANCELLED' }
    let bytes: Uint8Array
    if (plan.installer) {
      bytes = new Uint8Array(plan.installer)
    } else if (plan.feed) {
      const url = packageUrl(plan.feed, plan.version)
      if (!url) return { ok: false, error: 'PACKAGE_REJECTED' }
      let response: PackageResponse
      try {
        response = await fetchPackage(url.href, plan.bytes, options.signal)
      } catch (error) {
        return { ok: false, error: options.signal.aborted || (error instanceof Error && error.name === 'AbortError') ? 'CANCELLED' : 'OFFLINE' }
      }
      if (options.signal.aborted) return { ok: false, error: 'CANCELLED' }
      const read = await readLimited(response, plan.bytes, options.signal)
      if (typeof read === 'string') return { ok: false, error: read }
      bytes = read
    } else {
      return { ok: false, error: 'PACKAGE_REJECTED' }
    }
    if (bytes.byteLength !== plan.bytes) return { ok: false, error: 'PACKAGE_REJECTED' }
    if (bytes.byteLength > 1) options.onProgress?.(bytes.byteLength - 1)
    directory = await mkdtemp(join(options.directory ?? tmpdir(), 'congread-update-'))
    const file = join(directory, installerName(plan.version))
    const handle = await open(file, 'wx')
    try {
      await handle.writeFile(bytes)
    } finally {
      await handle.close()
    }
    if (options.signal.aborted) return { ok: false, error: 'CANCELLED' }
    const digest = createHash('sha256').update(bytes).digest('hex')
    if (digest !== plan.sha256.toLowerCase()) return { ok: false, error: 'PACKAGE_REJECTED' }
    const signed = /^[A-F0-9]{64}$/.test(plan.signerSha256) && await verifySignature(file, plan.signerSha256)
    if (!signed) return { ok: false, error: 'SIGNATURE_REJECTED' }
    keep = true
    return { ok: true, file }
  } catch {
    return { ok: false, error: options.signal.aborted ? 'CANCELLED' : 'DOWNLOAD_INTERRUPTED' }
  } finally {
    if (!keep) await removeDirectory(directory)
  }
}
