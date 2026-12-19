export interface StableRelease {
  readonly channel: 'stable'
  readonly platform: 'win32'
  readonly arch: 'x64'
  readonly feed: string
  readonly signerSha256: string
}

export const stablePath = '/congread/stable/win32/x64/'

export function isStableVersion(version: string): boolean {
  return /^[1-9]\d*\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version) &&
    version.split('.').every(part => Number(part) <= 65535)
}

export function isUpdateOrigin(value: string | undefined): value is string {
  if (!value || !/^https:\/\/[a-z0-9.-]+$/.test(value)) return false
  const host = value.slice(8)
  return host.length <= 253 && host.includes('.') && /[a-z]$/.test(host) &&
    host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
}
