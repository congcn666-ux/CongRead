import type { IpcMainEvent, IpcMainInvokeEvent } from 'electron'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export type TrustedSenderEvent = Pick<IpcMainEvent | IpcMainInvokeEvent, 'sender' | 'senderFrame'>

export interface TrustedRendererLocation {
  readonly mainBundleDirectory: string
  readonly rendererName: string
  readonly devServerUrl?: string
}

interface TrustedWebContentsLocation {
  readonly url: string
  readonly match: 'exact' | 'origin'
}

const trustedContents = new WeakMap<TrustedSenderEvent['sender'], TrustedWebContentsLocation>()

function resolveTrustedLocation(location: TrustedRendererLocation): TrustedWebContentsLocation {
  if (!path.isAbsolute(location.mainBundleDirectory) || !/^[a-z0-9_-]+$/i.test(location.rendererName)) {
    throw new Error('Invalid trusted IPC location')
  }
  if (location.devServerUrl !== undefined) {
    const expected = new URL(location.devServerUrl)
    if ((expected.protocol !== 'http:' && expected.protocol !== 'https:') ||
      expected.username !== '' || expected.password !== '') {
      throw new Error('Invalid trusted IPC location')
    }
    return Object.freeze({ url: expected.href, match: 'origin' })
  }
  const rendererFile = path.join(location.mainBundleDirectory,
    '../renderer/' + location.rendererName + '/index.html')
  return Object.freeze({ url: pathToFileURL(rendererFile).href, match: 'exact' })
}

export function trustIpcWebContents(contents: TrustedSenderEvent['sender'],
  location: TrustedRendererLocation): () => void {
  const normalized = resolveTrustedLocation(location)
  trustedContents.set(contents, normalized)
  let trusted = true
  return () => {
    if (!trusted) return
    trusted = false
    if (trustedContents.get(contents) === normalized) trustedContents.delete(contents)
  }
}

export function assertTrustedSender(event: TrustedSenderEvent): void {
  let frame: TrustedSenderEvent['senderFrame']
  let senderUrl: string
  let expected: TrustedWebContentsLocation | undefined
  try {
    frame = event.senderFrame
    if (!frame || event.sender.mainFrame !== frame) throw new Error()
    senderUrl = frame.url
    expected = trustedContents.get(event.sender)
  } catch {
    throw new Error('Rejected untrusted IPC sender')
  }
  let isTrusted = false
  try {
    const url = new URL(senderUrl)
    isTrusted = expected !== undefined && (expected.match === 'exact'
      ? url.href === expected.url
      : url.origin === new URL(expected.url).origin)
  } catch {
    isTrusted = false
  }
  if (!isTrusted) throw new Error('Rejected untrusted IPC sender')
}
