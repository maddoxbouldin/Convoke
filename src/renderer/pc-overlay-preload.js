'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('pcOverlay', {
  onPresentation(callback) {
    ipcRenderer.on('pc-overlay:presentation', (_event, presentation) => callback(presentation));
  },
  painted() {
    ipcRenderer.send('pc-overlay:painted');
  },
  stop() {
    ipcRenderer.send('pc-overlay:stop');
  },
});
