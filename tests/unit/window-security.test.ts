// @vitest-environment node
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { hardenProductionCsp, installSessionSecurity, installWebContentsSecurity } from '../../src/main/security/window-guards'

const MAIN_DIR = path.resolve('dist/main')
const RENDERER_URL = pathToFileURL(path.join(MAIN_DIR, '../renderer/main_window/index.html')).href

describe('Q07-02 窗口外跳、导航、WebView、权限与生产 CSP 防护', () => {
  it('彻底拒绝所有弹窗（含 https://），阻断导航/重定向/webview/非受信帧导航并拒绝全部会话权限', () => {
    const wc = Object.assign(new EventEmitter(), {
      setWindowOpenHandler: vi.fn(),
    })
    installWebContentsSecurity(wc as never, { mainBundleDirectory: MAIN_DIR, rendererName: 'main_window' })

    expect(wc.setWindowOpenHandler).toHaveBeenCalledTimes(1)
    const openHandler = wc.setWindowOpenHandler.mock.calls[0]![0] as (details: { url: string }) => { action: string }
    for (const url of ['https://example.invalid', 'http://example.invalid', 'file:///C:/Windows/win.ini', 'javascript:alert(1)']) {
      expect(openHandler({ url })).toEqual({ action: 'deny' })
    }

    const navEvent = { preventDefault: vi.fn() }
    wc.emit('will-navigate', navEvent, 'https://example.invalid')
    expect(navEvent.preventDefault).toHaveBeenCalledTimes(1)

    const redirectEvent = { preventDefault: vi.fn() }
    wc.emit('will-redirect', redirectEvent, 'https://example.invalid')
    expect(redirectEvent.preventDefault).toHaveBeenCalledTimes(1)

    const webviewEvent = { preventDefault: vi.fn() }
    wc.emit('will-attach-webview', webviewEvent, {}, {})
    expect(webviewEvent.preventDefault).toHaveBeenCalledTimes(1)

    // 允许受信主帧初始加载，拦截外站和子帧导航
    const allowedFrame = { isMainFrame: true, url: RENDERER_URL, preventDefault: vi.fn() }
    wc.emit('will-frame-navigate', allowedFrame)
    expect(allowedFrame.preventDefault).not.toHaveBeenCalled()

    const evilMainFrame = { isMainFrame: true, url: 'https://example.invalid', preventDefault: vi.fn() }
    wc.emit('will-frame-navigate', evilMainFrame)
    expect(evilMainFrame.preventDefault).toHaveBeenCalledTimes(1)

    const evilSubframe = { isMainFrame: false, url: RENDERER_URL, preventDefault: vi.fn() }
    wc.emit('will-frame-navigate', evilSubframe)
    expect(evilSubframe.preventDefault).toHaveBeenCalledTimes(1)

    const ses = {
      setPermissionRequestHandler: vi.fn(),
      setPermissionCheckHandler: vi.fn(),
      setSpellCheckerEnabled: vi.fn(),
      webRequest: { onBeforeRequest: vi.fn() },
    }
    installSessionSecurity(ses as never, { mainBundleDirectory: MAIN_DIR, rendererName: 'main_window' })
    expect(ses.setPermissionRequestHandler).toHaveBeenCalledTimes(1)
    expect(ses.setPermissionCheckHandler).toHaveBeenCalledTimes(1)
    expect(ses.setSpellCheckerEnabled).toHaveBeenCalledExactlyOnceWith(false)
    expect(ses.webRequest.onBeforeRequest).toHaveBeenCalledTimes(1)
    const reqHandler = ses.setPermissionRequestHandler.mock.calls[0]![0] as (wc: unknown, perm: string, cb: (ok: boolean) => void) => void
    const checkHandler = ses.setPermissionCheckHandler.mock.calls[0]![0] as () => boolean
    const cb = vi.fn()
    reqHandler({}, 'geolocation', cb)
    expect(cb).toHaveBeenCalledWith(false)
    expect(checkHandler()).toBe(false)

    // 生产模式拦截全部 http/https/ws/wss 请求（含拼写检查字典与未授权本机端口）
    const [filter, onBeforeRequest] = ses.webRequest.onBeforeRequest.mock.calls[0]! as [
      { urls: string[] },
      (details: { url: string }, cb: (res: { cancel?: boolean }) => void) => void,
    ]
    expect(filter.urls).toEqual(['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'])
    for (const blocked of [
      'https://redirector.gvt1.com/edgedl/chrome/dict/en-us-10-1.bdic',
      'https://example.invalid/asset.png',
      'http://127.0.0.1:9999/leak',
      'ws://localhost:8080/socket',
      'wss://example.invalid/ws',
    ]) {
      const decision = vi.fn()
      onBeforeRequest({ url: blocked }, decision)
      expect(decision).toHaveBeenCalledExactlyOnceWith({ cancel: true })
    }

    // 开发模式仅放行配置的 Vite devServer host
    const devSes = {
      setPermissionRequestHandler: vi.fn(),
      setPermissionCheckHandler: vi.fn(),
      setSpellCheckerEnabled: vi.fn(),
      webRequest: { onBeforeRequest: vi.fn() },
    }
    installSessionSecurity(devSes as never, {
      mainBundleDirectory: MAIN_DIR, rendererName: 'main_window', devServerUrl: 'http://localhost:5173',
    })
    const devOnBeforeRequest = devSes.webRequest.onBeforeRequest.mock.calls[0]![1] as (
      details: { url: string }, cb: (res: { cancel?: boolean }) => void,
    ) => void
    const allowVite = vi.fn()
    devOnBeforeRequest({ url: 'http://localhost:5173/main.tsx' }, allowVite)
    expect(allowVite).toHaveBeenCalledExactlyOnceWith({ cancel: false })
    const allowHmr = vi.fn()
    devOnBeforeRequest({ url: 'ws://localhost:5173/' }, allowHmr)
    expect(allowHmr).toHaveBeenCalledExactlyOnceWith({ cancel: false })
    const blockOther = vi.fn()
    devOnBeforeRequest({ url: 'https://example.invalid/' }, blockOther)
    expect(blockOther).toHaveBeenCalledExactlyOnceWith({ cancel: true })

    const appSource = readFileSync(path.resolve('src/main/app.ts'), 'utf8')
    expect(appSource).toContain('spellcheck: false')
    expect(appSource).toContain('webviewTag: false')
  })

  it('生产构建收紧 CSP：connect-src 仅保留 self，移除 localhost/127.0.0.1 并补齐 child-src none', () => {
    const devHtml = readFileSync(path.resolve('src/renderer/index.html'), 'utf8')
    const prodHtml = hardenProductionCsp(devHtml)
    expect(prodHtml).toContain("connect-src 'self'")
    expect(prodHtml).toContain("child-src 'none'")
    expect(prodHtml).not.toMatch(/localhost|127\.0\.0\.1|ws:|http:/i)
  })
})
