const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('petAPI', {
  startDrag: () => ipcRenderer.send('pet:drag-start'),
  endDrag: () => ipcRenderer.send('pet:drag-end'),
  getSprites: () => ipcRenderer.invoke('pet:get-sprites'),
  getInitialState: () => ipcRenderer.invoke('pet:get-initial-state'),
  onStateChange: (callback) => {
    ipcRenderer.on('pet:state', (_event, payload) => callback(payload));
  },
  onSpritesUpdate: (callback) => {
    ipcRenderer.on('pet:sprites', (_event, sprites) => callback(sprites));
  },
  onEyeMove: (callback) => {
    ipcRenderer.on('pet:eye', (_event, offset) => callback(offset));
  },
  onSnap: (callback) => {
    ipcRenderer.on('pet:snap', () => callback());
  },
});
