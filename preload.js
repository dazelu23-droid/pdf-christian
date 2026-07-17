const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('pdfAPI', {
  openPdf: () => ipcRenderer.invoke('dialog:openPdf'),
  openImage: () => ipcRenderer.invoke('dialog:openImage'),
  saveAs: (suggestedName) => ipcRenderer.invoke('dialog:saveAs', suggestedName),
  writeFile: (filePath, arrayBuffer) => ipcRenderer.invoke('fs:writeFile', filePath, arrayBuffer),
  showError: (title, message) => ipcRenderer.invoke('dialog:error', title, message),
  onMenu: (channel, callback) => {
    ipcRenderer.on(channel, () => callback());
  }
});
