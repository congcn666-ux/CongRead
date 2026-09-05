import { isSupportedNodeVersion } from './node-version-policy.mjs'

if (!isSupportedNodeVersion(process.versions.node)) {
  process.stderr.write(`CongRead 打包需要 Node.js 24.12.0 或更高版本，且暂不支持存在 Electron Packager 上游回归的 Node.js 24.16.x；当前为 ${process.versions.node}。\n`)
  process.exitCode = 1
}
