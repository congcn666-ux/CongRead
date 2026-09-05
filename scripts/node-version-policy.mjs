export const MINIMUM_NODE_VERSION = [24, 12, 0]

export function isSupportedNodeVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version)
  if (!match) return false
  const actual = match.slice(1, 4).map(Number)

  for (let index = 0; index < MINIMUM_NODE_VERSION.length; index += 1) {
    if (actual[index] > MINIMUM_NODE_VERSION[index]) break
    if (actual[index] < MINIMUM_NODE_VERSION[index]) return false
  }

  return !(actual[0] === 24 && actual[1] === 16)
}
