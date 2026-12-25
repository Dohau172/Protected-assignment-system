const { contextBridge, ipcRenderer } = require('electron');

/**
 * Cầu nối bảo mật tối thiểu giữa Electron Main Process và Viewer UI.
 */
contextBridge.exposeInMainWorld('protectedViewer', {
  getApiBase: () => ipcRenderer.invoke('viewer:get-api-base'),
  getClientMeta: () => ipcRenderer.invoke('viewer:get-client-meta'),
  checkEnvironment: () => ipcRenderer.invoke('viewer:check-environment'),
});
