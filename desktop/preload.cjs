'use strict'

const { contextBridge, ipcRenderer } = require('electron')

const api = Object.freeze({
  isDesktop: true,
  platform: process.platform,
  pickFolder(defaultPath) {
    return ipcRenderer.invoke('styx:pick-folder', typeof defaultPath === 'string' ? defaultPath : undefined)
  },
  openExternal(url) {
    return ipcRenderer.invoke('styx:open-external', typeof url === 'string' ? url : '')
  },
  launchLoginTerminal(vendor) {
    return ipcRenderer.invoke('styx:launch-login-terminal', typeof vendor === 'string' ? vendor : '')
  },
})

contextBridge.exposeInMainWorld('styxDesktop', api)
