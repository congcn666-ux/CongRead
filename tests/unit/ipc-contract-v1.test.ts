import { describe, expect, it } from 'vitest'
import { V1_IPC_CHANNELS, type IpcErrorCode } from '../../src/shared/ipc'

describe('V1 IPC 契约', () => {
  it('为九个领域定义唯一且带版本的白名单 channel', () => {
    const channels = Object.values(V1_IPC_CHANNELS).flatMap((domain) => Object.values(domain))
    expect(new Set(channels).size).toBe(channels.length)
    expect(channels).toHaveLength(48)
    expect(V1_IPC_CHANNELS.library).toEqual({
      list: 'library:v1:list',
      importFiles: 'library:v1:import-files',
      shelfPage: 'library:v1:shelf-page',
      trashPage: 'library:v1:trash-page',
      restoreBook: 'library:v1:restore-book',
      purgeBook: 'library:v1:purge-book',
      emptyTrash: 'library:v1:empty-trash',
      emptyTrashStatus: 'library:v1:empty-trash-status',
      tagPage: 'library:v1:tag-page',
      organize: 'library:v1:organize',
      saveTag: 'library:v1:save-tag',
      deleteTag: 'library:v1:delete-tag',
      metadata: 'library:v1:metadata',
      cover: 'library:v1:cover',
    })
    expect(V1_IPC_CHANNELS.annotations.deleteBookmark).toBe('annotations:v1:delete-bookmark')
    expect(V1_IPC_CHANNELS.annotations.listMarks).toBe('annotations:v1:list-marks')
    expect(V1_IPC_CHANNELS.annotations.update).toBe('annotations:v1:update')
    expect(V1_IPC_CHANNELS.annotations.deleteMark).toBe('annotations:v1:delete-mark')
    expect(V1_IPC_CHANNELS.annotations.exportBook).toBe('annotations:v1:export-book')
    expect(V1_IPC_CHANNELS.stats.activity).toBe('stats:v1:activity')
    expect(V1_IPC_CHANNELS.stats.summary).toBe('stats:v1:summary')
    expect(V1_IPC_CHANNELS.stats.clear).toBe('stats:v1:clear')
    expect(channels.every((channel) => channel.includes(':v1:'))).toBe(true)
    expect(Object.keys(V1_IPC_CHANNELS)).toEqual([
      'library',
      'reader',
      'annotations',
      'backup',
      'updates',
      'tasks',
      'search',
      'chapters',
      'stats',
    ])
  })

  it('稳定错误码不依赖本地化消息', () => {
    const codes: IpcErrorCode[] = [
      'INVALID_REQUEST',
      'UNSUPPORTED_VERSION',
      'NOT_FOUND',
      'CONFLICT',
      'CANCELLED',
      'PERMISSION_DENIED',
      'FILE_NOT_FOUND',
      'FILE_NOT_READABLE',
      'UNSUPPORTED_FORMAT',
      'CONTENT_TOO_LARGE',
      'STORAGE_FAILED',
      'INTERNAL_ERROR',
    ]
    expect(new Set(codes).size).toBe(codes.length)
  })
})
