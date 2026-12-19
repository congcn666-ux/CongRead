const PART = '(0|[1-9]\\d*)'
const APP_VERSION = new RegExp(`^${PART}\\.${PART}\\.${PART}$`)

export function isAppVersion(version: string): boolean {
  return APP_VERSION.test(version) && version.split('.').every(part => Number(part) <= 65535)
}

export function isStableVersion(version: string): boolean {
  return isAppVersion(version) && version.charCodeAt(0) !== 48
}

export function compareAppVersions(left: string, right: string): -1 | 0 | 1 {
  const first = left.split('.').map(Number)
  const second = right.split('.').map(Number)
  for (let index = 0; index < 3; index += 1) {
    if (first[index]! < second[index]!) return -1
    if (first[index]! > second[index]!) return 1
  }
  return 0
}
