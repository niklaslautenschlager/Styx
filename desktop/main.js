// Electron main process wrapper around the local Styx web server.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { hydratePath, resolveNodeBin } from './lib/env.js'
import { isServerOrigin, isSafeExternalUrl } from './lib/security.js'
import { launchLoginTerminal } from './lib/login-terminal.js'
import { startStyxServer } from './lib/server.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

let mainWindow = null
let server = null
let hydratedEnv = null
let isQuitting = false
let shutdownDone = false

function resolveStyxBin() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'styx', 'bin', 'styx.js')
  }
  return path.resolve(__dirname, '..', 'bin', 'styx.js')
}

function resolveBundledNode() {
  if (!app.isPackaged || !process.resourcesPath) return undefined
  return path.join(
    process.resourcesPath,
    'node',
    process.platform === 'win32' ? 'node.exe' : path.join('bin', 'node'),
  )
}

function assertTrustedSender(event) {
  const senderUrl = event?.senderFrame?.url
  if (!server || !isServerOrigin(senderUrl, server.port)) {
    throw new Error('Blocked IPC request from untrusted origin')
  }
}

function registerIpcHandlers() {
  ipcMain.handle('styx:pick-folder', async (event, defaultPath) => {
    assertTrustedSender(event)
    const opts = { properties: ['openDirectory', 'createDirectory'] }
    if (typeof defaultPath === 'string' && defaultPath.trim() && fs.existsSync(defaultPath)) {
      opts.defaultPath = defaultPath
    }
    const parent = BrowserWindow.fromWebContents(event.sender) ?? mainWindow ?? undefined
    const res = parent
      ? await dialog.showOpenDialog(parent, opts)
      : await dialog.showOpenDialog(opts)
    return res.canceled ? null : (res.filePaths[0] ?? null)
  })

  ipcMain.handle('styx:open-external', async (event, url) => {
    assertTrustedSender(event)
    if (!isSafeExternalUrl(url)) {
      return { ok: false, error: 'Blocked unsafe external URL' }
    }
    await shell.openExternal(url)
    return { ok: true }
  })

  ipcMain.handle('styx:launch-login-terminal', async (event, vendor) => {
    assertTrustedSender(event)
    return launchLoginTerminal(vendor, { env: hydratedEnv ?? process.env })
  })
}

function createWindow(srv) {
  const win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 900,
    minHeight: 600,
    title: 'Styx',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
    },
  })

  win.once('ready-to-show', () => win.show())
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null
  })

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalUrl(url)) {
      shell.openExternal(url).catch(() => {})
    }
    return { action: 'deny' }
  })

  win.webContents.on('will-navigate', (event, url) => {
    if (!isServerOrigin(url, srv.port)) {
      event.preventDefault()
      if (isSafeExternalUrl(url)) {
        shell.openExternal(url).catch(() => {})
      }
    }
  })

  win.webContents.on('will-redirect', (event, url) => {
    if (!isServerOrigin(url, srv.port)) {
      event.preventDefault()
    }
  })

  const entryUrl = `http://127.0.0.1:${srv.port}/?token=${encodeURIComponent(srv.token)}`
  win.loadURL(entryUrl)
  mainWindow = win
  return win
}

async function boot() {
  hydratedEnv = hydratePath(process.env)

  let nodeBin
  try {
    nodeBin = resolveNodeBin(hydratedEnv, { bundledNode: resolveBundledNode() })
  } catch (err) {
    dialog.showErrorBox(
      'Node.js 22.13+ Required',
      `${err.message}\n\nInstall Node.js 22.13 or newer, or set STYX_NODE to a compatible Node binary.`,
    )
    shutdownDone = true
    app.quit()
    return
  }

  const styxBin = resolveStyxBin()
  const token = crypto.randomBytes(24).toString('hex')

  try {
    server = await startStyxServer({
      nodeBin,
      styxBin,
      env: hydratedEnv,
      token,
    })
  } catch (err) {
    dialog.showErrorBox('Failed to Start Styx Server', err.message)
    shutdownDone = true
    app.quit()
    return
  }

  server.onUnexpectedExit(({ code, signal, stderr }) => {
    if (isQuitting) return
    const tail = stderr?.length ? `\n\nLast output:\n${stderr.slice(-15).join('\n')}` : ''
    dialog.showErrorBox(
      'Styx Server Stopped Unexpectedly',
      `The local Styx server exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'none'}).${tail}`,
    )
    isQuitting = true
    shutdownDone = true
    app.quit()
  })

  registerIpcHandlers()
  createWindow(server)
}

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  })

  app.on('before-quit', (event) => {
    if (!server || shutdownDone) return
    event.preventDefault()
    if (isQuitting) return
    isQuitting = true
    server.shutdown().catch(() => {}).finally(() => {
      shutdownDone = true
      app.quit()
    })
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  app.on('activate', () => {
    if (server && !isQuitting && BrowserWindow.getAllWindows().length === 0) {
      createWindow(server)
    }
  })

  const handleSignal = () => {
    if (!isQuitting) app.quit()
  }
  process.on('SIGINT', handleSignal)
  process.on('SIGTERM', handleSignal)

  app.whenReady().then(boot)
}
