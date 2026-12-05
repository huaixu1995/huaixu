const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('daogouWorkbench', {
  action: (name, value = '') => ipcRenderer.send('market-action', name, value),
  quickAddSelection: (status) => ipcRenderer.invoke('selection-quick-add', status),
  onMarketState: (callback) => {
    ipcRenderer.on('market-state', (_event, state) => callback(state));
  },
});
