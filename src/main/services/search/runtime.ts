import path from 'node:path'
import type { PostImportQueue } from '../import/post-processing-queue'
import type { LibraryRepositoryContract } from '../repository-contracts'
import type { TaskCoordinator } from '../tasks/coordinator'
import { SearchMaintenance } from './maintenance'
import { SearchService } from './service'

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
  coordinator: TaskCoordinator, postImportQueue: Pick<PostImportQueue, 'getTask'>) {
  const maintenance = new SearchMaintenance(userData, library, path.join(workerDirectory, 'search-worker.js'), coordinator)
  const service = new SearchService(userData, library, path.join(workerDirectory, 'query-worker.js'),
    combineIndexTaskSources(coordinator, postImportQueue, maintenance))
  let started = false, disposed = false
  return Object.freeze({ service, maintenance,
    start: (): void => {
      if (started || disposed) return
      started = true
      try { void maintenance.startAll('check').done.catch(() => undefined) }
      catch { /* Rebuildable background failure must not close the window or repair facts. */ }
    },
    dispose: (): void => {
      if (disposed) return
      disposed = true
      try { maintenance.dispose() } finally { service.dispose() }
    },
  })
}
