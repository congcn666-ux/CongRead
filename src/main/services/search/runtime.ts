import path from 'node:path'
import type { BookFormat } from '../../../shared/domain'
import type { EpubBookStore } from '../../formats'
import type { PostImportQueue } from '../import/post-processing-queue'
import type { LibraryRepositoryContract } from '../repository-contracts'
import type { TaskCoordinator } from '../tasks/coordinator'
import { SearchMaintenance } from './maintenance'
import { SearchService } from './service'
import type { ChapterSearchSources } from './chapter-sources'
import { ChapterSearchRecheckQueue } from './chapter-recheck-queue'

/** Coordinator insertion order is authoritative even when timestamps tie or older work finishes later. */
export function combineIndexTaskSources(coordinator: TaskCoordinator,
  ...sources: readonly Pick<PostImportQueue, 'getTask'>[]): Pick<PostImportQueue, 'getTask'> {
  return Object.freeze({ getTask: (job, type) => {
    const ids = new Set(sources.map((source) => source.getTask(job, type)?.id).filter((id) => id !== undefined))
    return [...coordinator.list()].reverse().find((task) => task.type === type && ids.has(task.id)) ?? null
  } })
}

/** Construct without reading book bodies or starting work; start only after the first window has loaded. */
export function createSearchRuntime(userData: string, library: LibraryRepositoryContract, workerDirectory: string,
  coordinator: TaskCoordinator, postImportQueue: Pick<PostImportQueue, 'getTask'>,
  options: { readonly chapters?: (bookId: string) => ChapterSearchSources;
    readonly supportedFormats?: readonly BookFormat[];
    readonly epubStore?: EpubBookStore;
    readonly retryPendingIndex?: (bookId: string) => Promise<void> } = {}) {
  const maintenance = new SearchMaintenance(userData, library, path.join(workerDirectory, 'search-worker.js'), coordinator, options)
  const service = new SearchService(userData, library, path.join(workerDirectory, 'query-worker.js'),
    combineIndexTaskSources(coordinator, postImportQueue, maintenance), options)
  const chapterRechecks = options.chapters ? new ChapterSearchRecheckQueue(library, coordinator, postImportQueue, maintenance,
    options.retryPendingIndex) : null
  let started = false, disposed = false
  return Object.freeze({ service, maintenance,
    chaptersCommitted: (bookId: string): void => { chapterRechecks?.notify(bookId) },
    start: (): void => {
      if (started || disposed) return
      started = true
      if (chapterRechecks) {
        // Startup recovery obeys the same import/maintenance barriers as commit hints.
        chapterRechecks.requestScan(); chapterRechecks.start()
        return
      }
      try { void maintenance.startAll('check').done.catch(() => undefined) }
      catch { /* Rebuildable background failure must not close the window or repair facts. */ }
    },
    dispose: (): void => {
      if (disposed) return
      disposed = true
      chapterRechecks?.dispose()
      try { maintenance.dispose() } finally { service.dispose() }
    },
  })
}
