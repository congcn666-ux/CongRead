import { contextBridge, ipcRenderer } from 'electron'
import { IPC_CHANNELS, type CongReadApi, type UpdateProgressInput } from '../shared/ipc-contract'
import type { ReaderSettings } from '../shared/models'

const api: CongReadApi = {
  listBooks: () => ipcRenderer.invoke(IPC_CHANNELS.listBooks),
  chooseAndImportBook: () => ipcRenderer.invoke(IPC_CHANNELS.chooseAndImportBook),
  readBook: (bookId: string) => ipcRenderer.invoke(IPC_CHANNELS.readBook, bookId),
  deleteBook: (bookId: string) => ipcRenderer.invoke(IPC_CHANNELS.deleteBook, bookId),
  updateProgress: (input: UpdateProgressInput) => ipcRenderer.invoke(IPC_CHANNELS.updateProgress, input),
  getSettings: () => ipcRenderer.invoke(IPC_CHANNELS.getSettings),
  updateSettings: (settings: ReaderSettings) => ipcRenderer.invoke(IPC_CHANNELS.updateSettings, settings),
  onBeforeClose: (callback: () => void) => {
    const listener = () => callback()
    ipcRenderer.on(IPC_CHANNELS.beforeClose, listener)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.beforeClose, listener)
  },
  confirmClose: () => ipcRenderer.send(IPC_CHANNELS.closeReady),
}

contextBridge.exposeInMainWorld('congRead', Object.freeze(api))
