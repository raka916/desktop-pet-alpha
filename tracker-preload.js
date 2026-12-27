const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('trackerAPI', {
  sendHandData: (data) => ipcRenderer.send('hand:update', data),
  sendGesture: (gesture) => ipcRenderer.send('hand:gesture', gesture),
  sendStatus: (status) => ipcRenderer.send('hand:status', status),
  onToggleTracking: (callback) => {
    ipcRenderer.on('tracker:toggle', (_event, enabled) => callback(enabled));
  },
  onVisibilityChange: (callback) => {
    ipcRenderer.on('tracker:visible', (_event, visible) => callback(visible));
  },
  getInitialConfig: () => ipcRenderer.invoke('tracker:get-config'),
});
