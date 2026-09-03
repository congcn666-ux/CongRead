export type IpcErrorCode =
  | 'INVALID_REQUEST'
  | 'UNSUPPORTED_VERSION'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'CANCELLED'
  | 'PERMISSION_DENIED'
  | 'FILE_NOT_FOUND'
  | 'FILE_NOT_READABLE'
  | 'UNSUPPORTED_FORMAT'
  | 'CONTENT_TOO_LARGE'
  | 'STORAGE_FAILED'
  | 'INTERNAL_ERROR'

export interface IpcError {
  code: IpcErrorCode
  message: string
}

export type IpcResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: IpcError }
