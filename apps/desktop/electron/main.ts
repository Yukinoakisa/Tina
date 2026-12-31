import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, ipcMain } from 'electron';
import { createRpcError, JsonRpcErrorCode } from '@tina/core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEV_SERVER_URL = process.env['TINA_DESKTOP_DEV_URL'];

function createMainWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 680,
    backgroundColor: '#faf9f6',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: process.platform === 'darwin' ? { x: 14, y: 12 } : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  if (DEV_SERVER_URL) {
    void win.loadURL(DEV_SERVER_URL);
  } else {
    void win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  }

  return win;
}

function registerIpcStubs(): void {
  ipcMain.handle('tina:rpc', async (_event, payload: { id?: string | number; method?: string }) => {
    if (payload?.method === 'daemon.ping') {
      return {
        jsonrpc: '2.0',
        id: payload.id ?? null,
        result: { ok: true, timestamp: new Date().toISOString() },
      };
    }

    return createRpcError(
      payload?.id ?? null,
      JsonRpcErrorCode.METHOD_NOT_FOUND,
      `Daemon transport not connected yet for method: ${payload?.method ?? 'unknown'}`,
    );
  });
}

void app.whenReady().then(() => {
  registerIpcStubs();
  createMainWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
