export interface StableRelease {
  readonly channel: 'stable'
  readonly platform: 'win32'
  readonly arch: 'x64'
  readonly feed: string
  readonly signerSha256: string
}

export const stablePath = '/congread/stable/win32/x64/'

export { isStableVersion } from '../../../shared/updates/version'

export function isUpdateOrigin(value: string | undefined): value is string {
  if (!value || !/^https:\/\/[a-z0-9.-]+$/.test(value)) return false
  const host = value.slice(8)
  return host.length <= 253 && host.includes('.') && /[a-z]$/.test(host) &&
    host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
}
