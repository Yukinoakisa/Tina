import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, ipcMain, shell } from 'electron';
import { createRpcError, JsonRpcErrorCode } from '@tina/core';
import { DaemonManager, type DaemonEndpointInfo } from './daemon-manager.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEV_SERVER_URL = process.env['TINA_DESKTOP_DEV_URL'];

const defaultDaemonEntry = path.resolve(
  __dirname,
  '..',
  '..',
  'daemon',
  'dist',
  'index.js',
);

const daemonManager = new DaemonManager({
  daemonEntryPath: process.env['TINA_DAEMON_ENTRY'] ?? defaultDaemonEntry,
});

let cachedEndpoint: DaemonEndpointInfo = daemonManager.currentEndpoint;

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

function registerIpcHandlers(): void {
  ipcMain.handle('tina:get-endpoint', async () => {
    try {
      cachedEndpoint = await daemonManager.ensureRunning();
    } catch {
      cachedEndpoint = daemonManager.currentEndpoint;
    }
    return cachedEndpoint;
  });

  ipcMain.handle('tina:check-health', async () => {
    const health = await daemonManager.probeHealth();
    return {
      healthy: health !== null,
      httpUrl: daemonManager.baseUrl,
      wsUrl: daemonManager.wsUrl,
      pid: health?.pid ?? null,
      version: health?.version ?? null,
    };
  });

  ipcMain.handle('tina:open-external', async (_event, targetUrl: string) => {
    if (typeof targetUrl !== 'string') return false;
    try {
      const parsed = new URL(targetUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return false;
      }
      await shell.openExternal(parsed.toString());
      return true;
    } catch {
      return false;
    }
  });

  ipcMain.handle(
    'tina:window-control',
    (event, action: 'minimize' | 'maximize' | 'close') => {
      const win = BrowserWindow.fromWebContents(event.sender);
      if (!win) return false;
      if (action === 'minimize') {
        win.minimize();
      } else if (action === 'maximize') {
        if (win.isMaximized()) {
          win.unmaximize();
        } else {
          win.maximize();
        }
      } else if (action === 'close') {
        win.close();
      }
      return true;
    },
  );

  ipcMain.handle(
    'tina:rpc',
    async (_event, payload: { id?: string | number | null; method?: string; params?: unknown }) => {
      try {
        const res = await fetch(`${daemonManager.baseUrl}/rpc`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: payload?.id ?? null,
            method: payload?.method ?? '',
            params: payload?.params,
          }),
        });
        return (await res.json()) as unknown;
      } catch (err) {
        return createRpcError(
          payload?.id ?? null,
          JsonRpcErrorCode.INTERNAL_ERROR,
          err instanceof Error ? err.message : 'Failed to reach Tina daemon',
        );
      }
    },
  );
}

void app.whenReady().then(async () => {
  try {
    cachedEndpoint = await daemonManager.ensureRunning();
  } catch (err) {
    process.stderr.write(
      `[tina-desktop] daemon auto-start notice: ${err instanceof Error ? err.message : String(err)}\n`,
    );
  }

  registerIpcHandlers();
  createMainWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
});

// Keep the detached background daemon running even after all UI windows close.
app.on('window-all-closed', () => {
  daemonManager.onAllWindowsClosed();
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
