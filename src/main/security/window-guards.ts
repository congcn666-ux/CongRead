import type { Session, WebContents } from 'electron'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { TrustedRendererLocation } from '../ipc/trusted-sender'

type GuardedWebContents = Pick<WebContents, 'setWindowOpenHandler' | 'on'>
type GuardedSession = Pick<Session, 'setPermissionRequestHandler' | 'setPermissionCheckHandler'>

const guardedContents = new WeakSet<object>()

function isAllowedInitialUrl(candidate: string, location?: TrustedRendererLocation): boolean {
  if (!location) return false
  try {
    const parsed = new URL(candidate)
    if (location.devServerUrl !== undefined) {
      return parsed.origin === new URL(location.devServerUrl).origin
    }
    const expectedFile = path.join(location.mainBundleDirectory, `../renderer/${location.rendererName}/index.html`)
    return parsed.href === pathToFileURL(expectedFile).href
  } catch {
    return false
  }
}

export function installWebContentsSecurity(contents: GuardedWebContents, location?: TrustedRendererLocation): void {
  if (guardedContents.has(contents)) return
  guardedContents.add(contents)
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  contents.on('will-navigate', (event) => event.preventDefault())
  contents.on('will-redirect', (event) => event.preventDefault())
  contents.on('will-attach-webview', (event) => event.preventDefault())
  contents.on('will-frame-navigate', (details) => {
    if (!details.isMainFrame || !isAllowedInitialUrl(details.url, location)) {
      details.preventDefault()
    }
  })
}

export function installSessionSecurity(ses: GuardedSession): void {
  ses.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false))
  ses.setPermissionCheckHandler(() => false)
}

export function hardenProductionCsp(html: string): string {
  return html.replace(
    /(http-equiv="Content-Security-Policy"\s+content=")([^"]+)(")/i,
    (_match, prefix: string, content: string, suffix: string) => {
      const directives = content
        .split(';')
        .map(part => part.trim())
        .filter(Boolean)
        .map(part => (part.startsWith('connect-src') ? "connect-src 'self'" : part))
      if (!directives.some(part => part.startsWith('child-src'))) {
        directives.push("child-src 'none'")
      }
      return `${prefix}${directives.join('; ')}${suffix}`
    },
  )
}
