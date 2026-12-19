import type {
  AnnotationCreateRequest,
  AnnotationCreateResponse,
  AnnotationDeleteRequest,
  AnnotationExportRequest,
  AnnotationExportResponse,
  AnnotationUpdateRequest,
  AnnotationsListRequest,
  AnnotationsListResponse,
  BookmarkDeleteRequest,
  BookmarkDeleteResponse,
  BackupCreateRequest,
  BackupCreateResponse,
  BackupRestoreRequest,
  BackupRestoreResponse,
  BookCoverRequest,
  BookCoverResponse,
  BookMetadataRequest,
  BookMetadataResponse,
  LibraryImportRequest,
  LibraryImportResponse,
  LibraryListRequest,
  LibraryListResponse,
  DeleteTagRequest,
  DeleteTagResponse,
  OrganizeRequest,
  OrganizeResponse,
  PageRequest,
  SaveTagRequest,
  SaveTagResponse,
  ShelfPageResponse,
  TrashPageResponse,
  RestoreBookRequest,
  RestoreBookResponse,
  PurgeBookRequest,
  PurgeBookResponse,
  EmptyTrashRequest,
  EmptyTrashResponse,
  EmptyTrashStatusRequest,
  TagPageResponse,
  ReaderOpenRequest,
  ReaderOpenResponse,
  ReaderUpdateProgressRequest,
  ReaderUpdateProgressResponse,
  ReadingActivityRequest,
  ReadingActivityResponse,
  ReadingSummaryRequest,
  ReadingSummaryResponse,
  ReadingClearRequest,
  ReadingClearResponse,
  UpdatesCheckRequest,
  UpdatesCheckResponse,
  UpdatesDecideRequest,
  UpdatesPromptResponse,
  UpdatesSettingsRequest,
  UpdatesSettingsResponse,
  TaskCancelRequest,
  TaskCancelResponse,
  SearchQueryRequest,
  SearchQueryResponse,
  SearchStatusRequest,
  SearchStatusResponse,
  SearchCancellableRequest, SearchCancellableResponse, SearchCancelRequest, SearchCancelResponse,
  ChapterHideRequest, ChapterHiddenStatusResponse, ChapterHiddenPageRequest, ChapterHiddenPageResponse, ChapterRestoreRequest, ChapterMutationResponse,
  ChapterLocateRequest,
  ChapterLocateResponse,
  ChapterPageRequest,
  ChapterPageResponse,
  ChapterStatusRequest,
  ChapterStatusResponse,
} from './contracts'
import type { TaskSnapshot } from '../domain'
import type { UpdatePromptSnapshot } from '../updates'

export interface CongReadV1Api {
  readonly library: {
    list(request: LibraryListRequest): Promise<LibraryListResponse>
    importFiles(request: LibraryImportRequest): Promise<LibraryImportResponse>
    shelfPage(request: PageRequest): Promise<ShelfPageResponse>
    trashPage(request: PageRequest): Promise<TrashPageResponse>
    restoreBook(request: RestoreBookRequest): Promise<RestoreBookResponse>
    purgeBook(request: PurgeBookRequest): Promise<PurgeBookResponse>
    emptyTrash(request: EmptyTrashRequest): Promise<EmptyTrashResponse>
    emptyTrashStatus(request: EmptyTrashStatusRequest): Promise<EmptyTrashResponse>
    tagPage(request: PageRequest): Promise<TagPageResponse>
    organize(request: OrganizeRequest): Promise<OrganizeResponse>
    saveTag(request: SaveTagRequest): Promise<SaveTagResponse>
    deleteTag(request: DeleteTagRequest): Promise<DeleteTagResponse>
    metadata(request: BookMetadataRequest): Promise<BookMetadataResponse>
    cover(request: BookCoverRequest): Promise<BookCoverResponse>
  }
  readonly reader: {
    open(request: ReaderOpenRequest): Promise<ReaderOpenResponse>
    updateProgress(request: ReaderUpdateProgressRequest): Promise<ReaderUpdateProgressResponse>
  }
  readonly stats: {
    activity(request: ReadingActivityRequest): Promise<ReadingActivityResponse>
    summary(request: ReadingSummaryRequest): Promise<ReadingSummaryResponse>
    clear(request: ReadingClearRequest): Promise<ReadingClearResponse>
  }
  readonly annotations: {
    list(request: AnnotationsListRequest): Promise<AnnotationsListResponse>
    create(request: AnnotationCreateRequest): Promise<AnnotationCreateResponse>
    deleteBookmark(request: BookmarkDeleteRequest): Promise<BookmarkDeleteResponse>
    listMarks(request: AnnotationsListRequest): Promise<AnnotationsListResponse>
    update(request: AnnotationUpdateRequest): Promise<AnnotationCreateResponse>
    deleteMark(request: AnnotationDeleteRequest): Promise<BookmarkDeleteResponse>
    exportBook(request: AnnotationExportRequest): Promise<AnnotationExportResponse>
  }
  readonly backup: {
    create(request: BackupCreateRequest): Promise<BackupCreateResponse>
    restore(request: BackupRestoreRequest): Promise<BackupRestoreResponse>
  }
  readonly updates: {
    check(request: UpdatesCheckRequest): Promise<UpdatesCheckResponse>
    prompt(): Promise<UpdatesPromptResponse>
    decide(request: UpdatesDecideRequest): Promise<UpdatesPromptResponse>
    settings(request: UpdatesSettingsRequest): Promise<UpdatesSettingsResponse>
    subscribe(listener: (snapshot: UpdatePromptSnapshot) => void): () => void
  }
  readonly tasks: {
    cancel(request: TaskCancelRequest): Promise<TaskCancelResponse>
    subscribe(listener: (snapshots: readonly TaskSnapshot[]) => void): () => void
  }
  readonly search: {
    query(request: SearchQueryRequest): Promise<SearchQueryResponse>
    status(request: SearchStatusRequest): Promise<SearchStatusResponse>
    queryCancellable(request: SearchCancellableRequest): Promise<SearchCancellableResponse>
    cancel(request: SearchCancelRequest): Promise<SearchCancelResponse>
  }
  readonly chapters: {
    hide(request: ChapterHideRequest): Promise<ChapterMutationResponse>
    hiddenStatus(request: ChapterStatusRequest): Promise<ChapterHiddenStatusResponse>
    hiddenPage(request: ChapterHiddenPageRequest): Promise<ChapterHiddenPageResponse>
    restore(request: ChapterRestoreRequest): Promise<ChapterMutationResponse>
    status(request: ChapterStatusRequest): Promise<ChapterStatusResponse>
    page(request: ChapterPageRequest): Promise<ChapterPageResponse>
    locate(request: ChapterLocateRequest): Promise<ChapterLocateResponse>
  }
}
