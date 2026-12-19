'use strict'
const electron = require('electron')

electron.contextBridge.exposeInMainWorld('spaceArea', {
  finish: (rect) => electron.ipcRenderer.send('selection', rect),
})
