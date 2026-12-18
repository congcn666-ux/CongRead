export const V1_IPC_CHANNELS = {
  library: {
    list: 'library:v1:list',
    importFiles: 'library:v1:import-files',
    shelfPage: 'library:v1:shelf-page',
    tagPage: 'library:v1:tag-page',
    organize: 'library:v1:organize',
    saveTag: 'library:v1:save-tag',
    deleteTag: 'library:v1:delete-tag',
    metadata: 'library:v1:metadata',
    cover: 'library:v1:cover',
  },
  reader: {
    open: 'reader:v1:open',
    updateProgress: 'reader:v1:update-progress',
  },
  annotations: {
    list: 'annotations:v1:list',
    create: 'annotations:v1:create',
    deleteBookmark: 'annotations:v1:delete-bookmark',
    listMarks: 'annotations:v1:list-marks',
    update: 'annotations:v1:update',
    deleteMark: 'annotations:v1:delete-mark',
    exportBook: 'annotations:v1:export-book',
  },
  backup: {
    create: 'backup:v1:create',
    restore: 'backup:v1:restore',
  },
  updates: {
    check: 'updates:v1:check',
  },
  tasks: {
    cancel: 'tasks:v1:cancel',
    subscribe: 'tasks:v1:subscribe',
    unsubscribe: 'tasks:v1:unsubscribe',
    snapshots: 'tasks:v1:snapshots',
  },
  search: {
    query: 'search:v1:query',
    status: 'search:v1:status',
    queryCancellable: 'search:v1:query-cancellable',
    cancel: 'search:v1:cancel',
  },
  chapters: {
    status: 'chapters:v1:status',
    page: 'chapters:v1:page',
    locate: 'chapters:v1:locate',
    hide: 'chapters:v1:hide',
    hiddenStatus: 'chapters:v1:hidden-status',
    hiddenPage: 'chapters:v1:hidden-page',
    restore: 'chapters:v1:restore',
  },
  stats: {
    activity: 'stats:v1:activity',
    summary: 'stats:v1:summary',
    clear: 'stats:v1:clear',
  },
} as const
