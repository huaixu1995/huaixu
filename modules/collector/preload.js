'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('collectorWorkbench', {
  request: (action, payload = {}) => ipcRenderer.invoke('collector-request', action, payload),
  onState: (callback) => ipcRenderer.on('collector-state', (_event, state) => callback(state)),
  onPickResult: (callback) => ipcRenderer.on('collector-pick-result', (_event, result) => callback(result)),
  onMessage: (callback) => ipcRenderer.on('collector-message', (_event, message) => callback(message)),
  onContext: (callback) => ipcRenderer.on('collector-context', (_event, context) => callback(context)),
  onReturnReview: (callback) => ipcRenderer.on('collector-return-review', (_event, context) => callback(context)),
});
