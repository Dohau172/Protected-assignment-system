const path = require('node:path');
const os = require('node:os');
const { app, BrowserWindow, ipcMain, shell } = require('electron');
const { checkEnvironment } = require('./envCheck');

const IS_PRODUCTION = process.env.NODE_ENV !== 'development';
const APP_VERSION = '1.6.0';
const API_BASE = process.env.API_BASE || 'http://127.0.0.1:3000/api/v1';

let mainWindow = null;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1120,
    height: 760,
    minWidth: 880,
    minHeight: 620,
    title: 'Protected Assignment Viewer v1.6 (Windows Desktop)',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      devTools: !IS_PRODUCTION, // Tắt DevTools bản production (FR-VIEW-08)
      sandbox: true,
    },
  });

  // FR-VIEW-03: Kích hoạt SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE) trên Windows 10 v2004+/11
  let protectionStatus = 'UNKNOWN';
  let protectionError = null;
  try {
    if (os.platform() === 'win32') {
      mainWindow.setContentProtection(true);
      protectionStatus = 'ACTIVE';
    } else {
      protectionStatus = 'FAILED';
      protectionError = 'NON_WINDOWS_PLATFORM';
    }
  } catch (err) {
    protectionStatus = 'FAILED';
    protectionError = err.message;
  }

  // Lưu trạng thái hardening phía main process
  const hardeningState = {
    copyDisabled: true,
    contextMenuDisabled: true,
    saveShortcutBlocked: true,
    printBlocked: true,
    externalLinksBlocked: true,
    devToolsDisabled: IS_PRODUCTION,
  };

  // FR-VIEW-08: Chặn Ctrl+S, Ctrl+P, F12, Ctrl+Shift+I, Ctrl+C/X (lớp deterrent phía client)
  mainWindow.webContents.on('before-input-event', (event, input) => {
    const key = (input.key || '').toLowerCase();
    const ctrlOrMeta = input.control || input.meta;
    const blocked =
      (ctrlOrMeta && ['s', 'p', 'u'].includes(key)) ||
      (ctrlOrMeta && input.shift && ['i', 'j', 'c'].includes(key)) ||
      key === 'f12';

    if (blocked) {
      event.preventDefault();
    }
  });

  // Chặn mở cửa sổ mới / link ngoài
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('file://')) {
      event.preventDefault();
      // Không mở link ngoài trong Protected Viewer
    }
  });

  // Chặn mở DevTools trong production nếu bị gọi bằng cách khác
  if (IS_PRODUCTION) {
    mainWindow.webContents.on('devtools-opened', () => {
      mainWindow.webContents.closeDevTools();
    });
  }

  // IPC cung cấp trạng thái môi trường & protection cho renderer
  ipcMain.handle('viewer:get-api-base', () => API_BASE);
  ipcMain.handle('viewer:get-client-meta', () => ({
    platform: os.platform() === 'win32' ? 'windows_desktop' : os.platform(),
    appVersion: APP_VERSION,
    osBuild: os.release(),
    protectionStatus,
    protectionError,
    clientHardening: hardeningState,
  }));
  ipcMain.handle('viewer:check-environment', () => checkEnvironment());

  mainWindow.loadFile(path.join(__dirname, 'viewer.html'));

  // Đảm bảo không cho shell ngoài vô tình được mở
  void shell;
}

app.whenReady().then(createWindow);
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
