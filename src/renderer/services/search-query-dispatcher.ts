import type { CongReadV1Api } from '../../shared/ipc/api'
import type { SearchPage, SearchQueryInput } from '../../shared/search/contracts'

type SearchApi = Pick<CongReadV1Api['search'], 'queryCancellable' | 'cancel'>
export type SearchDispatchResult = { kind: 'page'; page: SearchPage } | { kind: 'cancelled' }
  | { kind: 'error'; message: string; reason?: 'invalid-request' }
export interface SearchDispatchHandle { result: Promise<SearchDispatchResult>; cancel(): void }
interface Job {
  query: SearchQueryInput
  resolve(result: SearchDispatchResult): void
  cancelled: boolean
  identity?: { schemaVersion: 1; clientId: string; requestId: number }
  api?: SearchApi
}
const QUERY_ERROR = '搜索暂时失败，请重试。'

/** One active transport and one replaceable pending intent, shared by every panel session.
 * Cancellation ACK never releases the slot: only the original query settling does. */
export class SearchQueryDispatcher {
  private clientId: string | null = null
  private requestId: number
  private active: Job | null = null
  private pending: Job | null = null

  constructor(private readonly getApi: () => SearchApi, private readonly makeClientId: () => string = () => crypto.randomUUID(), initialRequestId = 0) {
    this.requestId = initialRequestId
  }

  submit(query: SearchQueryInput): SearchDispatchHandle {
    let resolve!: Job['resolve']
    const result = new Promise<SearchDispatchResult>((done) => { resolve = done })
    const job: Job = { query, resolve, cancelled: false }
    if (this.pending) this.cancel(this.pending)
    if (this.active) this.cancel(this.active)
    this.pending = job
    this.pump()
    return { result, cancel: () => this.cancel(job) }
  }

  private cancel(job: Job) {
    if (job.cancelled) return
    job.cancelled = true
    job.resolve({ kind: 'cancelled' })
    if (this.pending === job) this.pending = null
    if (this.active === job && job.identity && job.api) {
      // Both a synchronous bridge failure and a rejected ACK leave the original slot owned.
      try { void job.api.cancel(job.identity).catch(() => undefined) } catch { /* wait for original query */ }
    }
  }

  private pump() {
    if (this.active || !this.pending) return
    const job = this.pending
    this.pending = null
    this.active = job
    void this.run(job)
  }

  private async run(job: Job) {
    try {
      if (!Number.isSafeInteger(this.requestId) || this.requestId >= Number.MAX_SAFE_INTEGER) {
        job.resolve({ kind: 'error', message: '搜索请求编号已用尽，请重新打开应用。' })
        return
      }
      this.clientId ??= this.makeClientId()
      job.identity = { schemaVersion: 1, clientId: this.clientId, requestId: ++this.requestId }
      job.api = this.getApi()
      const response = await job.api.queryCancellable({ ...job.identity, query: job.query })
      if (job.cancelled) return
      if (!response.ok) job.resolve(response.error.code === 'CANCELLED'
        ? { kind: 'cancelled' } : { kind: 'error', message: QUERY_ERROR,
          ...(response.error.code === 'INVALID_REQUEST' && { reason: 'invalid-request' as const }) })
      else job.resolve({ kind: 'page', page: response.value.page })
    } catch {
      if (!job.cancelled) job.resolve({ kind: 'error', message: QUERY_ERROR })
    } finally {
      this.active = null
      this.pump()
    }
  }
}

// Renderer module lifetime equals document lifetime, never hook/book/open lifetime.
// Resolve the bridge lazily so a new panel uses the current exposed API.
export const searchQueryDispatcher = new SearchQueryDispatcher(() => window.congRead.search)
