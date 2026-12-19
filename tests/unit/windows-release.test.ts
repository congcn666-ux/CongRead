// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { assertReleaseTarget, windowsRelease } from '../../scripts/windows-release'
import { verifyWindowsSignature } from '../../src/main/services/updates/authenticode'

const config = {
  CONGREAD_RELEASE_CHANNEL: 'stable',
  CONGREAD_UPDATE_ORIGIN: 'https://updates.example.invalid',
  CONGREAD_SIGNER_SHA1: 'a'.repeat(40),
  CONGREAD_SIGNER_SHA256: 'b'.repeat(64),
}

describe('Windows 稳定发布边界', () => {
  it('未选择发布通道时不注入更新源或签名配置', () => {
    expect(windowsRelease({ ...config, CONGREAD_RELEASE_CHANNEL: undefined }, '0.2.0')).toBeNull()
  })

  it('应用和安装包使用相同证书与 SHA-256 时间戳，主进程仅获得公开策略', () => {
    const release = windowsRelease(config, '1.0.0')!
    expect(release.policy).toEqual({
      channel: 'stable', platform: 'win32', arch: 'x64',
      feed: 'https://updates.example.invalid/congread/stable/win32/x64/',
      signerSha256: 'B'.repeat(64),
    })
    expect(release.windowsSign).toMatchObject({
      hashes: ['sha256'], continueOnError: false, automaticallySelectCertificate: false,
      signWithParams: ['/sha1', 'A'.repeat(40)],
    })
    expect(release.installerSignParams).toBe(
      `/sha1 ${'A'.repeat(40)} /fd sha256 /tr ${release.windowsSign.timestampServer} /td sha256`,
    )
    expect(() => assertReleaseTarget('win32', 'x64')).not.toThrow()
    expect(() => assertReleaseTarget('linux', 'x64')).toThrow()
    expect(() => assertReleaseTarget('win32', 'arm64')).toThrow()
  })

  it.each(['0.9.0', '1.0', '1.00.0', '1.2.3-beta', '1.0.0+42', '1.2.65536'])('拒绝不符合稳定发布规则的 %s', version => {
    expect(() => windowsRelease(config, version)).toThrow()
  })

  it.each([undefined, 'http://updates.invalid', 'https://localhost', 'https://127.0.0.1',
    'https://a.invalid:443', 'https://a.invalid/path', 'https://a.invalid?x', 'https://a.invalid#x',
    'https://user@a.invalid', 'https://a..invalid', 'https://a.invalid\\x'])('拒绝非规范源 %s', origin => {
    expect(() => windowsRelease({ ...config, CONGREAD_UPDATE_ORIGIN: origin }, '1.2.3')).toThrow()
  })

  it.each([
    { CONGREAD_RELEASE_CHANNEL: 'beta' }, { CONGREAD_SIGNER_SHA1: undefined },
    { CONGREAD_SIGNER_SHA256: 'z'.repeat(64) }, { WINDOWS_CERTIFICATE_FILE: 'local.pfx' },
    { WINDOWS_CERTIFICATE_PASSWORD: 'test' }, { WINDOWS_SIGN_WITH_PARAMS: '/a' },
  ])('拒绝错误通道、缺失指纹或隐式凭据 %j', override => {
    expect(() => windowsRelease({ ...config, ...override }, '1.2.3')).toThrow()
  })

  it('未签名文件不能通过系统认证', async () => {
    expect(await verifyWindowsSignature(process.cwd() + '/package.json', 'A'.repeat(64))).toBe(false)
  })

  it.runIf(process.platform === 'win32')('用本机已签名的 Node 校验签名与指纹匹配，忽略父进程模块路径', async () => {
    const pin = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '$env:PSModulePath = "$PSHOME\\Modules"; (Get-AuthenticodeSignature -LiteralPath $env:TEST_NODE).SignerCertificate.GetCertHashString("SHA256")',
    ], { windowsHide: true, encoding: 'utf8', env: { ...process.env, TEST_NODE: process.execPath } }).trim()
    expect(pin).toMatch(/^[A-F0-9]{64}$/)
    expect(await Promise.all([
      verifyWindowsSignature(process.execPath, pin),
      verifyWindowsSignature(process.execPath, 'A'.repeat(64)),
    ])).toEqual([true, false])
  })
})
