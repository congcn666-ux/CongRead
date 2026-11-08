export const V1_IPC_CHANNELS = {
  library: {
    list: 'library:v1:list',
    importFiles: 'library:v1:import-files',
  },
  reader: {
    open: 'reader:v1:open',
    updateProgress: 'reader:v1:update-progress',
  },
  annotations: {
    list: 'annotations:v1:list',
    create: 'annotations:v1:create',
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
  },
  chapters: {
    status: 'chapters:v1:status',
    page: 'chapters:v1:page',
    locate: 'chapters:v1:locate',
  },
} as const
