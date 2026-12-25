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
  // Preload & generic IPC
  '请求参数无效。': 'Invalid request parameters.',
  '主进程返回了无效响应。': 'Received an invalid response from the app.',
  '主进程通信失败。': 'Failed to communicate with the app process.',
  '没有可导入的拖放文件。': 'No dropped files available to import.',
  '导入来源无效。': 'Invalid import source.',
  '导入批次标识无效。': 'Invalid import batch ID.',
  '请求已取消。': 'Request cancelled.',
  '请求权限已撤销。': 'Permission was revoked.',
  '书库已关闭。': 'Library is closed.',
  '书库正在使用中，请稍后重试。': 'Library is currently in use. Please try again later.',
  '磁盘空间不足，请清理空间后重试。': 'Not enough disk space. Free up space and try again.',
  '无法访问书库，请检查存储后重试。': 'Unable to access the library. Check your storage and try again.',

  // Settings & preferences
  '阅读设置无效。': 'Invalid reading settings.',
  '无法读取阅读设置。': 'Unable to load reading settings.',
  '阅读设置保存失败。': 'Failed to save reading settings.',
  '阅读设置已损坏，暂时无法读取。': 'Reading settings are corrupted and cannot be read.',
  '无法读取单书阅读偏好。': 'Unable to load per-book preferences.',
  '单书阅读偏好无效。': 'Invalid per-book preferences.',
  '单书阅读偏好保存失败。': 'Failed to save per-book preferences.',
  '单书阅读偏好保存失败，请重试。': 'Failed to save per-book preferences. Please try again.',
  '字号保存失败，请重试。': 'Failed to save font size. Please try again.',
  '排版保存失败，请重试。': 'Failed to save typography settings. Please try again.',
  '主题保存失败，请重试。': 'Failed to save theme setting. Please try again.',
  '阅读模式保存失败，请重试。': 'Failed to save reading mode. Please try again.',
  '语言设置保存失败，请重试。': 'Failed to save language setting. Please try again.',

  // Library, books & import
  '无法读取书架，请稍后重试。': 'Unable to read library. Please try again later.',
  '书架数据已损坏，暂时无法读取。': 'Library data is corrupted and cannot be read.',
  '无法打开书籍。': 'Unable to open this book.',
  '无法打开书籍，请稍后重试。': 'Unable to open this book. Please try again later.',
  '无法删除书籍，请稍后重试。': 'Unable to delete this book. Please try again later.',
  '这本书当前无法删除，请稍后重试。': 'Unable to delete this book right now. Please try again later.',
  '这本书正在删除。': 'This book is being deleted.',
  '这本书正在切换编码。': 'This book is currently switching encoding.',
  '书籍不存在。': 'Book not found.',
  '书籍不存在或已被删除。': 'Book does not exist or has been removed.',
  '这本书已不在书架中。': 'This book is no longer in your library.',
  '这本书已不在回收站中。': 'This book is no longer in Trash.',
  '此书已在书架中。': 'This book is already in your library.',
  '这本书已经在书架中了。': 'This book is already in your library.',
  '书架中已有相同内容的书籍。': 'A book with identical content is already in your library.',
  '书架中已有内容相同的书籍，无法恢复。': 'A book with identical content is already in your library and cannot be restored.',
  '已有这本示例书，请从回收站恢复《过桥的风》。': 'The sample book already exists. Restore it from Trash.',
  '当前无法发起导入。': 'Cannot start an import right now.',
  '导入失败，请稍后重试。': 'Import failed. Please try again later.',
  '导入结果已过期。': 'Import results have expired.',
  '未知的导出方式。': 'Unknown export method.',
  '请保存为 TXT 文件。': 'Please save as a TXT file.',
  '无法输出错误码，请重试。': 'Unable to export error codes. Please try again.',
  '暂不支持此文件格式。': 'This file format is not supported.',
  '书籍格式不受支持。': 'Unsupported book format.',
  '暂不支持受 DRM 保护的电子书。': 'DRM-protected ebooks are not supported.',
  '文件过大，超过 20 MiB 上限。': 'File exceeds the 20 MiB limit.',
  '单本文件不能超过 20 MiB（20,971,520 字节）。': 'Single book files cannot exceed 20 MiB (20,971,520 bytes).',
  '书内资源超出安全限制，无法导入。': 'Embedded book resources exceed safety limits and cannot be imported.',
  '文件内容为空。': 'The file is empty.',
  '找不到文件。': 'File not found.',
  '无法读取文件。': 'Unable to read file.',
  '无法解析文件内容。': 'Unable to decode file contents.',
  '书籍内容已丢失或损坏，无法打开。': 'Book contents are missing or corrupted and cannot be opened.',
  '书籍数据无效。': 'Invalid book data.',
  '书籍 ID 无效。': 'Invalid book ID.',
  '书籍标识无效。': 'Invalid book ID.',
  '阅读位置无效。': 'Invalid reading position.',
  '阅读进度无效。': 'Invalid reading progress.',
  '阅读进度保存失败。': 'Failed to save reading progress.',
  '阅读期间编码已切换，请重新打开。': 'Encoding changed while reading. Please reopen the book.',
  '阅读状态无效。': 'Invalid reading status.',
  '书架组织请求无效，所选标签可能已变更。': 'Invalid organization request. Selected tags may have changed.',
  '同名标签已存在。': 'A tag with this name already exists.',
  '标签已不存在。': 'Tag no longer exists.',
  '标签名需为 1 至 100 个字符，不能包含换行或控制字符。': 'Tag names must be 1–100 characters without line breaks or control characters.',
  '请检查书名、作者和简介的长度及字符。': 'Check the length and characters of the title, author, and summary.',
  '不允许访问书籍信息。': 'Book metadata access is not permitted.',
  '不允许访问封面。': 'Cover access is not permitted.',
  '封面请求无效。': 'Invalid cover request.',
  '当前书库不支持自定义封面。': 'Custom covers are not supported for this library.',
  '正在处理封面，请稍候。': 'Processing cover image. Please wait.',
  '请重新选择封面。': 'Please choose a cover image again.',
  '封面无效，请选择不超过 8 MiB、800 万像素、单边 8192 像素的 PNG 或 JPEG。': 'Invalid cover image. Choose a PNG or JPEG up to 8 MiB, 8 MP, and 8192 px per side.',
  '请选择有效的 PNG 或 JPEG 图片，最大 8 MiB、800 万像素，单边不超过 8192 像素。': 'Choose a valid PNG or JPEG image up to 8 MiB, 8 MP, and 8192 px per side.',
  '无法读取或保存封面，请检查图片后重试。': 'Unable to load or save cover image. Check the file and try again.',
  '删除时间已变更，请刷新回收站。': 'Deletion timestamp changed. Refresh Trash.',
  '删除时间已变更，请刷新回收站后重试。': 'Deletion timestamp changed. Refresh Trash and try again.',
  '回收站条目过多，无法一次性清空。': 'Too many items in Trash to empty at once.',
  '清空回收站已取消。': 'Empty Trash cancelled.',
  '清空回收站请求无效，请确认后重试。': 'Invalid Empty Trash request. Confirm and try again.',
  '未找到对应的清空回收站任务。': 'Empty Trash task was not found.',

  // Chapters & TOC
  '无法加载目录，请重试。': 'Unable to load table of contents. Please try again.',
  '无法获取后台任务更新，可手动重新加载目录。': 'Unable to receive background task updates. You can reload contents manually.',
  '无法确认当前章节，可重新加载目录。': 'Unable to locate the current chapter. Try reloading contents.',
  '书籍内容已变化，请关闭阅读器后重新打开。': 'Book content changed. Close and reopen the reader.',
  '无法读取已隐藏章节，请重试。': 'Unable to load hidden chapters. Please try again.',
  '目录已变化，本次操作未完成。已重新加载，请再试一次。': 'Contents changed before this action completed. Reloaded—please try again.',
  '隐藏章节失败，请重试。': 'Failed to hide chapter. Please try again.',
  '恢复章节失败，请重试。': 'Failed to restore chapter. Please try again.',
  '已取消隐藏；此项目前未被识别为章节。': 'Unhidden; this entry is not currently detected as a chapter.',
  '已恢复章节。': 'Chapter restored.',
  '操作未完成，请重新加载后重试。': 'Action did not complete. Reload and try again.',
  '取消章节分析失败，请稍后重试。': 'Failed to cancel chapter analysis. Please try again later.',
  '这本书暂不支持章节目录。': 'Table of contents is not supported for this book.',
  '章节目录或正文版本已变更，请重新加载。': 'Contents or text version changed. Please reload.',
  '隐藏记录已达每书十万项上限，请先恢复不需要的记录。': 'Hidden chapter limit (100,000 per book) reached. Restore older items first.',

  // Search & launch notices
  '请输入搜索词，不能只包含空白。': 'Enter a search term (whitespace only is not allowed).',
  '搜索词过长，请缩短后重试。': 'Search query is too long. Shorten it and try again.',
  '搜索词包含无效字符，请修改后重试。': 'Search query contains invalid characters. Edit and try again.',
  '书籍正文已变化，请重新打开本书后搜索。': 'Book text changed. Reopen the book to search again.',
  '搜索结果已更新，请重新选择。': 'Search results updated. Please choose a match again.',
  '无法确认该匹配的位置，请重新搜索。': 'Unable to verify match location. Search again.',
  '定位已取消，可以重试。': 'Navigation cancelled. You can try again.',
  '搜索暂时失败，请重试。': 'Search failed temporarily. Please try again.',
  '搜索请求编号已用尽，请重新打开应用。': 'Search request limit reached. Please reopen the app.',
  '该书签对应的原文位置已失效，已为你打开书签列表。': 'This bookmark no longer matches the passage. Opened the bookmarks list.',
  '该搜索结果对应的正文位置已失效，已为你打开书籍。': 'This search result no longer matches the text. Opened the book.',
  '该搜索结果对应的章节位置已失效，已为你打开书籍。': 'This chapter result is no longer valid. Opened the book.',

  // Bookmarks, annotations & export
  '批注读取失败': 'Failed to load annotations.',
  '当前只支持 TXT、EPUB 与 PDF 书签和批注。': 'Bookmarks and annotations are only supported for TXT, EPUB, and PDF.',
  '当前只支持 TXT、EPUB 与 PDF 批注。': 'Annotations are only supported for TXT, EPUB, and PDF.',
  '批注定位与书籍格式不符。': 'Annotation location does not match the book format.',
  '批注范围无效。': 'Invalid annotation range.',
  '批注原文不能为空。': 'Selected passage cannot be empty.',
  '批注超出正文范围。': 'Annotation exceeds book text range.',
  '批注超出章节范围。': 'Annotation exceeds chapter range.',
  '批注定位无效。': 'Invalid annotation location.',
  '找不到这条批注。': 'Annotation not found.',
  '选区必须包含完整字符。': 'Selection must include complete characters.',
  '书签位置已存在或正文已变更，请重新加载。': 'Bookmark already exists here or the text changed. Please reload.',
  '不允许此导出请求。': 'Export request is not permitted.',
  '请选择有效的书籍和导出格式。': 'Choose a valid book and export format.',
  '当前书库暂不支持导出。': 'Export is not supported for this library.',
  '已有导出操作，请稍候。': 'Another export is already in progress. Please wait.',
  '无法导出，请检查保存位置后重试。': 'Export failed. Check the destination and try again.',

  // Encoding switch
  '无法预览书籍编码，请稍后重试。': 'Unable to preview encoding. Please try again later.',
  '已取消编码切换。': 'Encoding switch cancelled.',
  '编码切换已取消。': 'Encoding switch cancelled.',
  '目录已变化，请重试。': 'Contents changed. Please try again.',
  '解码后的内容与书库中的另一本书相同。': 'Decoded text matches another book already in your library.',
  '阅读进度或批注已变化，请重新确认。': 'Reading progress or annotations changed. Please confirm again.',
  '书籍已变化，请重试。': 'Book state changed. Please try again.',
  '批注已变化，请重新切换编码。': 'Annotations changed. Please start the encoding switch again.',
  '请等待导入任务完成后再切换编码。': 'Wait for active import tasks to finish before switching encoding.',
  '请选择与当前编码不同的编码。': 'Choose an encoding different from the current one.',
  '请选择支持的编码。': 'Choose a supported encoding.',
  '该编码无法解码正文，请尝试其他编码。': 'This encoding cannot decode the text. Try another encoding.',
  '该编码无法解码预览内容，请尝试其他编码。': 'This encoding cannot decode the preview. Try another encoding.',
  '编码定位匹配失败，可稍后重试。': 'Failed to relocate reading positions for this encoding. Please try again.',

  // Tasks
  '任务已经结束或不存在。': 'Task has already finished or no longer exists.',
  '任务状态已变化，当前无法取消。': 'Task state changed and cannot be cancelled now.',
  '当前没有权限取消此任务。': 'You do not have permission to cancel this task.',
  '暂时无法保存取消状态，请稍后重试。': 'Unable to save cancellation state right now. Please try again.',
  '取消任务失败，请稍后重试。': 'Failed to cancel task. Please try again later.',
  '无法获取后台任务状态，请稍后重试。': 'Unable to fetch background task status. Please try again later.',
  '后台任务已满，请稍后重试。': 'Background task queue is full. Please try again later.',

  // Backup & restore (including restore diff field/value labels & progress)
  '不允许此备份请求。': 'Backup request is not permitted.',
  '请通过保存对话框选择位置。': 'Choose a save location through the dialog.',
  '当前书库暂不支持备份。': 'Backup is not supported for this library.',
  '正在创建备份，请稍候。': 'Backup is already in progress. Please wait.',
  '已取消备份。': 'Backup cancelled.',
  '正在生成备份': 'Generating backup archive…',
  '备份失败，请检查保存位置、可用空间及书籍文件后重试。': 'Backup failed. Check destination, free disk space, and book files, then try again.',
  '无法继续此恢复操作。': 'Unable to continue this restore operation.',
  '请重新选择备份并确认冲突。': 'Select the backup again and confirm conflict choices.',
  '当前书库不支持恢复。': 'Restore is not supported for this library.',
  '已有恢复任务正在运行。': 'A restore task is already running.',
  '正在检查备份与数据库': 'Verifying backup and database…',
  '正在校验本机自动快照': 'Verifying local safety snapshot…',
  '合并计划已生成': 'Merge plan ready',
  '正在复核快照和资源': 'Rechecking snapshot and assets…',
  '正在写入书库，无法取消': 'Writing to library (cannot cancel)…',
  '恢复未完成。请先重启并检查书库，保留应用数据目录 restore-snapshots 中的自动快照，可从该快照重新恢复。': 'Restore did not finish. Restart to inspect your library and keep the automatic snapshot in restore-snapshots to recover from it.',
  '未写入书库。请检查备份版本、文件完整性和磁盘空间，书库变化后请重新选择备份。': 'Library was not modified. Check backup version, file integrity, and disk space, then choose the backup again.',
  '不是有效的 CongRead 备份文件。': 'Not a valid CongRead backup file.',
  '当前版本不支持此备份格式版本。': 'This backup format version is not supported.',
  '当前版本不支持加密备份。': 'Encrypted backups are not supported in this version.',
  '备份数据库版本过新，请升级应用。': 'Backup database is from a newer version of CongRead. Please upgrade the app.',
  '书名': 'Title',
  '作者': 'Author',
  '简介': 'Summary',
  '封面摘要': 'Cover hash',
  '位置': 'Location',
  '回收站': 'Trash',
  '书架': 'Library',
  '未设置': 'Not set',

  // PDF inspection & worker
  'PDF 工作线程无法启动': 'Unable to start PDF worker.',
  'PDF 文件为空。': 'PDF file is empty.',
  'PDF 文件不能超过 20 MiB（20,971,520 字节）。': 'PDF files cannot exceed 20 MiB (20,971,520 bytes).',
  'PDF 文件头无效、内容损坏或没有可用页面。': 'PDF header is invalid, file is corrupted, or it has no readable pages.',
  '此 PDF 需要密码，暂不支持打开。': 'Password-protected PDFs are not supported.',
  '无法读取 PDF 文件。': 'Unable to read PDF file.',
  '已取消 PDF 解析。': 'PDF loading cancelled.',
  'PDF 解析失败，请重试。': 'Failed to parse PDF. Please try again.',
  '未命名章节': 'Untitled section',
  '未分章': 'No chapter',

  // Reading stats & updates
  '请先确认清除统计。': 'Confirm before clearing reading statistics.',
  '请先退出阅读再清除统计。': 'Close the reader before clearing reading statistics.',
  '未能清除阅读统计，请重试。': 'Failed to clear reading statistics. Please try again.',
  '统计范围无效。': 'Invalid statistics range.',
  '更新设置无效。': 'Invalid update settings.',
  '当前书库无法创建更新快照，已保留当前版本。': 'Unable to create update snapshot. Your current version is preserved.',
  '当前书库无法保存更新设置。': 'Unable to save update settings.',
  '更新安装已取消，当前版本保持不变。': 'Update installation cancelled. Current version unchanged.',
  '更新检查没有影响当前阅读。': 'Update check failed. Your reading is unaffected.',
  '更新确认没有影响当前阅读。': 'Update action failed. Your reading is unaffected.',
  '更新设置没有影响当前阅读。': 'Update settings could not be saved. Your reading is unaffected.',
})

export function localizeMessage(message: string, locale: ResolvedLocale): string {
  if (locale !== 'en') return message
  const direct = KNOWN_MAIN_MESSAGES_EN[message]
  if (direct) return direct

  let match = /^第\s*(\d+)\s*页$/.exec(message)
  if (match) return `Page ${match[1]}`

  match = /^第\s*(\d+)\s*节$/.exec(message)
  if (match) return `Section ${match[1]}`

  match = /^原记录：第\s*(\d+)\s*页（约\s*(\d+)%）$/.exec(message)
  if (match) return `Saved: Page ${match[1]} (~${match[2]}%)`

  match = /^原记录：第\s*(\d+)\s*节（约\s*(\d+)%）$/.exec(message)
  if (match) return `Saved: Section ${match[1]} (~${match[2]}%)`

  match = /^原记录：约\s*(\d+)%$/.exec(message)
  if (match) return `Saved: ~${match[1]}%`

  match = /^已隐藏“(.+)”，正文和阅读位置保持不变。$/.exec(message)
  if (match) return `Hidden "${match[1]}". Text and reading position are unchanged.`

  match = /^请使用\s*(\.[a-z0-9]+)\s*扩展名保存。$/i.exec(message)
  if (match) return `Please save with the ${match[1]} file extension.`

  match = /^每本书最多添加\s*(\d+)\s*个标签。$/.exec(message)
  if (match) return `You can add up to ${match[1]} tags per book.`

  match = /^正在清空回收站（(\d+)\/(\d+)）$/.exec(message)
  if (match) return `Emptying Trash (${match[1]}/${match[2]})`

  return message
}
