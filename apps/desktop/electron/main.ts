import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, ipcMain, Notification, shell } from 'electron';
import {
  createRpcError,
  JsonRpcErrorCode,
  type DaemonEventEnvelope,
} from '@tina/core';
import { DaemonManager, type DaemonEndpointInfo } from './daemon-manager.js';
import { DesktopNotificationManager } from './notification-manager.js';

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
let mainWindow: BrowserWindow | null = null;
let sseAbortController: AbortController | null = null;

function focusMainWindowAndNavigateItem(itemId: string): void {
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : createMainWindow();
  if (win.isMinimized()) {
    win.restore();
  }
  win.show();
  win.focus();
  if (!win.webContents.isDestroyed()) {
    win.webContents.send('tina:navigate-item', { itemId });
  }
}

const notificationManager = new DesktopNotificationManager({
  notificationFactory: {
    isSupported: () => Notification.isSupported(),
    create: (payload) => {
      const n = new Notification({
        title: payload.title,
        body: payload.body,
      });
      return {
        show: () => n.show(),
        onClick: (handler) => {
          n.on('click', handler);
        },
      };
    },
  },
  onFocusAndNavigateItem: focusMainWindowAndNavigateItem,
});

function startDaemonNotificationStream(): void {
  if (sseAbortController) {
    sseAbortController.abort();
  }
  const controller = new AbortController();
  sseAbortController = controller;

  const connect = async (): Promise<void> => {
    while (!controller.signal.aborted) {
      try {
        const res = await fetch(`${daemonManager.baseUrl}/events`, {
          headers: { accept: 'text/event-stream' },
          signal: controller.signal,
        });
        if (!res.ok || !res.body) {
          throw new Error(`SSE HTTP ${res.status}`);
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (!controller.signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split('\n\n');
          buffer = frames.pop() ?? '';

          for (const frame of frames) {
            const dataLine = frame
              .split('\n')
              .find((l) => l.startsWith('data: '));
            if (!dataLine) continue;
            try {
              const envelope = JSON.parse(
                dataLine.slice('data: '.length),
              ) as DaemonEventEnvelope;
              notificationManager.handleDaemonEvent(envelope);
            } catch {
              // Ignore malformed SSE payload.
            }
          }
        }
      } catch {
        if (controller.signal.aborted) return;
        await new Promise((r) => setTimeout(r, 2500));
      }
    }
  };

  void connect();
}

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

  mainWindow = win;
  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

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
  startDaemonNotificationStream();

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
    sseAbortController?.abort();
    app.quit();
  }
});
