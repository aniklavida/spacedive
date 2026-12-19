'use strict'
const { contextBridge: cb, ipcRenderer: ipc } = require('electron')

// Marks overlay: receives marks to draw, sends nothing back.
cb.exposeInMainWorld('spacediveMarks', {
  listen: (fn) => void ipc.on('mark', (_evt, m) => fn(m)),
})
