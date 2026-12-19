import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

const verify = `
$ErrorActionPreference = 'Stop'
$env:PSModulePath = "$PSHOME\\Modules"
$signature = Get-AuthenticodeSignature -LiteralPath $env:CONGREAD_VERIFY_FILE
if ($signature.Status -ne 'Valid' -or $signature.SignatureType -ne 'Authenticode' -or !$signature.TimeStamperCertificate) { exit 1 }
$sha = [Security.Cryptography.SHA256]::Create()
try {
  [BitConverter]::ToString($sha.ComputeHash($signature.SignerCertificate.RawData)).Replace('-', '')
} finally { $sha.Dispose() }
`

/** Check Windows trust and the build-pinned certificate. Never interpolate a path into shell code. */
export async function verifyWindowsSignature(file: string, signerSha256: string): Promise<boolean> {
  if (process.platform !== 'win32' || !process.env.SystemRoot || !/^[0-9A-F]{64}$/.test(signerSha256)) return false
  const shell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  try {
    const { stdout } = await promisify(execFile)(shell, ['-NoProfile', '-NonInteractive', '-Command', verify], {
      windowsHide: true, timeout: 30_000,
      env: { ...process.env, CONGREAD_VERIFY_FILE: file },
    })
    return stdout.trim() === signerSha256
  } catch {
    return false
  }
}
