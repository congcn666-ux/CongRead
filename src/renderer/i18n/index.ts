import { resolveLocale, type LanguageMode, type ResolvedLocale } from '../../shared/models'
import type { BookStatus, TaskErrorCode, TaskPhase, TaskState, TaskType } from '../../shared/domain'
import type { SearchField } from '../../shared/search'
import { useAppStore } from '../stores/app-store'

export type { LanguageMode, ResolvedLocale }

export function getSystemLocaleTag(): string {
  if (typeof document !== 'undefined') {
    const tag = document.documentElement.dataset.systemLocale
    if (tag && tag.trim()) return tag.trim()
  }
  if (typeof navigator !== 'undefined' && navigator.language) {
    return navigator.language
  }
  return 'en-US'
}

export function getResolvedSystemLocale(): ResolvedLocale {
  return resolveLocale('system', getSystemLocaleTag())
}

export function getActiveLocale(): ResolvedLocale {
  const mode = useAppStore.getState().language
  return resolveLocale(mode, getSystemLocaleTag())
}

export function useLocale(): ResolvedLocale {
  return useAppStore((state) => resolveLocale(state.language, getSystemLocaleTag()))
}

export function useTr(): (zh: string, en: string) => string {
  const locale = useLocale()
  return locale === 'en' ? (_zh, en) => en : (zh) => zh
}

export function trFor(locale: ResolvedLocale, zh: string, en: string): string {
  return locale === 'en' ? en : zh
}

export function getBookStatusLabels(locale: ResolvedLocale): Readonly<Record<BookStatus, string>> {
  return locale === 'en'
    ? { unread: 'Unread', reading: 'Reading', finished: 'Finished' }
    : { unread: '未读', reading: '正在读', finished: '已读' }
}

export function getSearchFieldLabels(locale: ResolvedLocale): Readonly<Record<SearchField, string>> {
  return locale === 'en'
    ? {
        title: 'Title',
        author: 'Author',
        description: 'Summary',
        tag: 'Tag',
        chapter: 'Chapter',
        body: 'Body',
        bookmark: 'Bookmark',
        note: 'Note',
      }
    : {
        title: '书名',
        author: '作者',
        description: '简介',
        tag: '标签',
        chapter: '章节',
        body: '正文',
        bookmark: '书签',
        note: '笔记',
      }
}

export function getTaskTypeLabels(locale: ResolvedLocale): Readonly<Record<TaskType, string>> {
  return locale === 'en'
    ? {
        import: 'Import',
        analyze: 'Chapter Analysis',
        index: 'Search Index',
        thumbnail: 'Cover Thumbnail',
        reencode: 'Re-encode',
        backup: 'Backup',
        restore: 'Restore Backup',
        purge: 'Empty Trash',
      }
    : {
        import: '导入',
        analyze: '章节分析',
        index: '建立索引',
        thumbnail: '生成封面',
        reencode: '转换编码',
        backup: '创建备份',
        restore: '恢复备份',
        purge: '清空回收站',
      }
}

export function getTaskStateLabels(locale: ResolvedLocale): Readonly<Record<TaskState, string>> {
  return locale === 'en'
    ? {
        queued: 'Queued',
        running: 'Running',
        cancelling: 'Cancelling',
        succeeded: 'Completed',
        failed: 'Failed',
        cancelled: 'Cancelled',
      }
    : {
        queued: '等待中',
        running: '进行中',
        cancelling: '正在取消',
        succeeded: '已完成',
        failed: '失败',
        cancelled: '已取消',
      }
}

export function getTaskPhaseLabels(locale: ResolvedLocale): Readonly<Record<TaskPhase, string>> {
  return locale === 'en'
    ? {
        waiting: 'Waiting',
        computing: 'Processing',
        committing: 'Saving safely',
        finalizing: 'Finalizing',
        finished: 'Done',
      }
    : {
        waiting: '等待开始',
        computing: '处理中',
        committing: '正在安全写入',
        finalizing: '正在完成',
        finished: '已结束',
      }
}

export function getTaskErrorLabels(locale: ResolvedLocale): Readonly<Record<TaskErrorCode, string>> {
  return locale === 'en'
    ? {
        INVALID_INPUT: 'Invalid task input.',
        NOT_FOUND: 'Required item was not found.',
        PERMISSION_DENIED: 'Missing permission to complete this task.',
        UNSUPPORTED: 'This task is not supported.',
        RESOURCE_EXHAUSTED: 'Insufficient system resources. Please try again later.',
        IO_FAILED: 'Failed to read or write file.',
        STORAGE_FAILED: 'Failed to save task results.',
        CONFLICT: 'Task conflicted with the current state.',
        WORKER_FAILED: 'Background processing failed. Please try again.',
        INTERNAL_ERROR: 'An internal error occurred. Please try again.',
      }
    : {
        INVALID_INPUT: '任务输入无效。',
        NOT_FOUND: '任务所需内容不存在。',
        PERMISSION_DENIED: '没有完成任务所需的权限。',
        UNSUPPORTED: '暂不支持此任务。',
        RESOURCE_EXHAUSTED: '设备资源不足，请稍后重试。',
        IO_FAILED: '读取或写入失败。',
        STORAGE_FAILED: '保存任务结果失败。',
        CONFLICT: '任务与当前状态冲突。',
        WORKER_FAILED: '后台处理失败，请重试。',
        INTERNAL_ERROR: '任务遇到内部错误，请重试。',
      }
}

const KNOWN_MAIN_MESSAGES_EN: Readonly<Record<string, string>> = Object.freeze({
  '请求参数无效。': 'Invalid request parameters.',
  '主进程返回了无效响应。': 'Received an invalid response from the app.',
  '主进程通信失败。': 'Failed to communicate with the app process.',
  '没有可导入的拖放文件。': 'No dropped files available to import.',
  '导入来源无效。': 'Invalid import source.',
  '导入批次标识无效。': 'Invalid import batch ID.',
  '阅读设置无效。': 'Invalid reading settings.',
  '阅读设置已损坏，暂时无法读取。': 'Reading settings are corrupted and cannot be read.',
  '无法读取书架，请稍后重试。': 'Unable to read library. Please try again later.',
  '无法打开书籍。': 'Unable to open this book.',
  '书籍不存在或已被删除。': 'Book does not exist or has been removed.',
  '此书已在书架中。': 'This book is already in your library.',
  '暂不支持此文件格式。': 'This file format is not supported.',
  '暂不支持受 DRM 保护的电子书。': 'DRM-protected ebooks are not supported.',
  '文件过大，超过 20 MiB 上限。': 'File exceeds the 20 MiB limit.',
  '文件内容为空。': 'The file is empty.',
  '找不到文件。': 'File not found.',
  '无法读取文件。': 'Unable to read file.',
  '无法解析文件内容。': 'Unable to decode file contents.',
  '更新设置无效。': 'Invalid update settings.',
})

export function localizeMessage(message: string, locale: ResolvedLocale): string {
  if (locale !== 'en') return message
  return KNOWN_MAIN_MESSAGES_EN[message] ?? message
}
