'use strict'
const electron = require('electron')

// Bridge between the bar page and the main process. The page sees only this object.
const bridge = {
  call(name, payload) {
    return electron.ipcRenderer.invoke('control', name, payload)
  },
  audio(samples) {
    electron.ipcRenderer.send('pcm', samples)
  },
  reply(id, payload) {
    electron.ipcRenderer.send('reply', id, payload)
  },
  listen(fn) {
    electron.ipcRenderer.on('event', (_evt, ...rest) => fn(...rest))
  },
}
electron.contextBridge.exposeInMainWorld('spacedive', bridge)
