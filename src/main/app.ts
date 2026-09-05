import { app, BrowserWindow, ipcMain, shell } from 'electron'
import path from 'node:path'
import started from 'electron-squirrel-startup'
import { IPC_CHANNELS } from '../shared/ipc-contract'
import { registerIpcHandlers } from './ipc/register-ipc'
import { writeSqliteSmokeResult } from './db/sqlite-smoke'

declare const MAIN_WINDOW_VITE_DEV_SERVER_URL: string | undefined
declare const MAIN_WINDOW_VITE_NAME: string

if (started) app.quit()

const e2eUserData = process.env.CONGREAD_E2E_USER_DATA
if (process.env.CONGREAD_E2E_MODE === '1' && e2eUserData) {
  app.setPath('userData', path.resolve(e2eUserData))
}

let closeRepositories = (): void => undefined

function createWindow(): void {
  const mainWindow = new BrowserWindow({
    width: 1180,
    height: 800,
    minWidth: 760,
    minHeight: 560,
    backgroundColor: '#f6f3ec',
    title: 'CongRead',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  })

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) void shell.openExternal(url)
    return { action: 'deny' }
  })
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault())

  let closeAllowed = false
  let closeFallback: ReturnType<typeof setTimeout> | null = null
  const handleCloseReady = (event: Electron.IpcMainEvent) => {
    if (event.sender !== mainWindow.webContents) return
    closeAllowed = true
    if (closeFallback) clearTimeout(closeFallback)
    mainWindow.close()
  }
  ipcMain.on(IPC_CHANNELS.closeReady, handleCloseReady)
  mainWindow.on('close', (event) => {
    if (closeAllowed) return
    event.preventDefault()
    mainWindow.webContents.send(IPC_CHANNELS.beforeClose)
    if (!closeFallback) {
      closeFallback = setTimeout(() => {
        closeAllowed = true
        mainWindow.close()
      }, 2_000)
    }
  })
  mainWindow.on('closed', () => ipcMain.removeListener(IPC_CHANNELS.closeReady, handleCloseReady))

  if (MAIN_WINDOW_VITE_DEV_SERVER_URL) {
    void mainWindow.loadURL(MAIN_WINDOW_VITE_DEV_SERVER_URL)
  } else {
    void mainWindow.loadFile(path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`))
  }
}

app.whenReady().then(() => {
  const sqliteSmokeToken = process.env.CONGREAD_SQLITE_SMOKE_TOKEN
  if (process.env.CONGREAD_E2E_MODE === '1' && sqliteSmokeToken) {
    try {
      writeSqliteSmokeResult(app.getPath('temp'), sqliteSmokeToken, {
        isPackaged: app.isPackaged,
        asar: app.getAppPath().endsWith('app.asar'),
      })
    } catch {
      process.exitCode = 1
    }
    app.quit()
    return
  }
  closeRepositories = registerIpcHandlers(app.getPath('userData'))
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', () => closeRepositories())
