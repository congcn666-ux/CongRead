import type { IpcMainInvokeEvent, WebContents } from 'electron'
import type { BookCoverResponse } from '../../shared/ipc'
import { isBookCoverRequest } from '../../shared/validation'
import { AppError } from '../services/errors'
import type { RepositoryContext } from '../services/repository-contracts'
import { selectCover } from '../services/covers/select'
import { CoverStore, prepareCover, type PreparedCover } from '../services/covers/store'
import { cleanMetadata } from './metadata-handler'
import type { MainLocaleResolver } from './locale'
import { assertTrustedSender } from './trusted-sender'

function preview(bytes: Buffer | null): BookCoverResponse {
  return { ok: true, value: bytes ? 'data:image/png;base64,' + bytes.toString('base64') : null }
}

export function coverHandler(profile: string, repositories: RepositoryContext | undefined,
  disposed: () => boolean, committed?: (bookId: string) => void, getLocale?: MainLocaleResolver) {
  const store = repositories?.covers && new CoverStore(profile, repositories.covers)
  const pending = new WeakMap<WebContents, { bookId: string; cover: PreparedCover }>()
  const busy = new WeakSet<WebContents>()
  return async (event: IpcMainInvokeEvent, input: unknown): Promise<BookCoverResponse> => {
    try { assertTrustedSender(event) } catch {
      return { ok: false, error: { code: 'PERMISSION_DENIED', message: '不允许访问封面。' } }
    }
    if (!isBookCoverRequest(input)) return { ok: false, error: { code: 'INVALID_REQUEST', message: '封面请求无效。' } }
    if (!store || !repositories?.books) return { ok: false, error: { code: 'UNSUPPORTED_FORMAT', message: '当前书库不支持自定义封面。' } }
    if (disposed()) return { ok: false, error: { code: 'CANCELLED', message: '书库已关闭。' } }
    const { sender } = event
    const { bookId, action } = input
    if (action !== 'thumbnail') {
      if (busy.has(sender)) return { ok: false, error: { code: 'CONFLICT', message: '正在处理封面，请稍候。' } }
      busy.add(sender)
    }
    try {
      if (action === 'thumbnail') return preview(await store.thumbnail(bookId))
      if (action === 'choose') {
        repositories.books.metadata(bookId)
        const locale = getLocale ? await getLocale() : 'zh-CN'
        const selected = await selectCover(locale)
        if (!selected || disposed()) return preview(null)
        try { assertTrustedSender(event) } catch {
          return { ok: false, error: { code: 'PERMISSION_DENIED', message: '不允许访问封面。' } }
        }
        const cover = prepareCover(selected)
        pending.set(sender, { bookId, cover })
        return preview(cover.thumbnail)
      }
      const draft = pending.get(sender)
      if (action === 'save') {
        if (input.mode === 'selected' && draft?.bookId !== bookId) {
          return { ok: false, error: { code: 'INVALID_REQUEST', message: '请重新选择封面。' } }
        }
        await store.replace(bookId, input.mode === 'selected' ? draft!.cover : null, cleanMetadata(input.metadata))
        committed?.(bookId)
      }
      if (draft?.bookId === bookId) pending.delete(sender)
      return preview(null)
    } catch (error) {
      if (error instanceof AppError && error.code === 'INVALID_REQUEST') {
        return { ok: false, error: { code: 'INVALID_REQUEST', message: '封面无效，请选择不超过 8 MiB、800 万像素、单边 8192 像素的 PNG 或 JPEG。' } }
      }
      return { ok: false, error: { code: 'STORAGE_FAILED', message: '无法读取或保存封面，请检查图片后重试。' } }
    } finally {
      if (action !== 'thumbnail') busy.delete(sender)
    }
  }
}
