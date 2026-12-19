import type { ForgeConfig } from '@electron-forge/shared-types'

export interface StableRelease {
  channel: 'stable'
  platform: 'win32'
  arch: 'x64'
  feed: string
  signerSha256: string
}

// Only a canonical HTTPS origin is configurable. All paths are owned by CongRead.
function httpsOrigin(value: string | undefined) {
  if (value && /^https:\/\/[a-z0-9.-]+$/.test(value)) {
    const host = value.slice(8)
    if (host.length <= 253 && host.includes('.') && /[a-z]$/.test(host) &&
        host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return value
  }
  throw new Error('稳定更新源必须为规范的 HTTPS 域名，不含端口、路径、凭据或参数')
}

export function windowsRelease(env: NodeJS.ProcessEnv, version: string) {
  if (env.CONGREAD_RELEASE_CHANNEL === undefined) return null
  if (env.CONGREAD_RELEASE_CHANNEL !== 'stable' ||
      !/^[1-9]\d*\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version) ||
      !version.split('.').every(part => Number(part) <= 65535)) {
    throw new Error('仅允许发布 1.0.0 起的三段稳定版本')
  }
  const origin = httpsOrigin(env.CONGREAD_UPDATE_ORIGIN)
  const selector = env.CONGREAD_SIGNER_SHA1
  const pin = env.CONGREAD_SIGNER_SHA256
  if (!selector || !/^[a-fA-F0-9]{40}$/.test(selector) || !pin || !/^[a-fA-F0-9]{64}$/.test(pin)) {
    throw new Error('缺少有效的 Windows 签名证书选择器或 SHA-256 指纹')
  }
  if (env.WINDOWS_CERTIFICATE_FILE || env.WINDOWS_CERTIFICATE_PASSWORD || env.WINDOWS_SIGN_WITH_PARAMS) {
    throw new Error('稳定发布只允许通过证书存储区签名')
  }
  const policy: StableRelease = {
    channel: 'stable', platform: 'win32', arch: 'x64',
    feed: origin + '/congread/stable/win32/x64/',
    signerSha256: pin.toUpperCase(),
  }
  type Packager = NonNullable<ForgeConfig['packagerConfig']>
  type SigningOptions = Exclude<NonNullable<Packager['windowsSign']>, boolean>
  const signWithParams = ['/sha1', selector.toUpperCase()]
  const windowsSign: SigningOptions = {
    signWithParams,
    automaticallySelectCertificate: false,
    hashes: ['sha256'] as SigningOptions['hashes'],
    timestampServer: 'https://timestamp.digicert.com',
    continueOnError: false,
  }
  const installerSignParams = [
    ...signWithParams,
    '/fd', 'sha256', '/tr', windowsSign.timestampServer, '/td', 'sha256',
  ].join(' ')
  return { policy, windowsSign, installerSignParams }
}

export function assertReleaseTarget(platform: string, arch: string) {
  if (platform !== 'win32' || arch !== 'x64') throw new Error('稳定发布仅支持 Windows x64')
}
