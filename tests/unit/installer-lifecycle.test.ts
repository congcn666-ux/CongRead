// @vitest-environment node
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseLifecycleModes, buildLifecycleEnv } from '../../scripts/installer-lifecycle.mjs'

describe('安装生命周期演练脚本（覆盖升级 / 卸载重装）', () => {
  it('默认运行完整生命周期模式，支持单独指定 --upgrade 或 --reinstall，拒绝未知参数', () => {
    expect(parseLifecycleModes([])).toEqual({ upgrade: true, reinstall: true })
    expect(parseLifecycleModes(['--upgrade'])).toEqual({ upgrade: true, reinstall: false })
    expect(parseLifecycleModes(['--reinstall'])).toEqual({ upgrade: false, reinstall: true })
    expect(parseLifecycleModes(['--upgrade', '--reinstall'])).toEqual({ upgrade: true, reinstall: true })
    expect(() => parseLifecycleModes(['--unknown'])).toThrow(/Usage/)
  })

  it('构造生命周期 E2E 环境时锁定已安装 exe、临时 appData 根目录并清除冲突变量', () => {
    const exe = path.resolve('C:\\Local\\CongRead\\app-0.5.0\\CongRead.exe')
    const appDataRoot = path.resolve('C:\\Temp\\lifecycle-appdata')
    const env = buildLifecycleEnv({
      PATH: 'C:\\Windows',
      ELECTRON_RUN_AS_NODE: '1',
      CONGREAD_E2E_USER_DATA: 'C:\\stale\\profile',
    }, exe, appDataRoot)
    expect(env.CONGREAD_E2E_MODE).toBe('1')
    expect(env.CONGREAD_E2E_PACKAGED).toBe('1')
    expect(env.CONGREAD_E2E_BINARY).toBe(exe)
    expect(env.CONGREAD_E2E_APP_DATA_ROOT).toBe(appDataRoot)
    expect(env.CONGREAD_E2E_USER_DATA).toBeUndefined()
    expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined()
  })
})
