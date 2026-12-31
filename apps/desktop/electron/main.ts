import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, ipcMain, Notification, shell } from 'electron';
import {
  createRpcError,
  JsonRpcErrorCode,
  type DaemonEventEnvelope,
} from '@tina/core';
import {
  DaemonManager,
  resolveDefaultDaemonEntryPath,
  type DaemonEndpointInfo,
} from './daemon-manager.js';
import { DesktopNotificationManager } from './notification-manager.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEV_SERVER_URL = process.env['TINA_DESKTOP_DEV_URL']?.trim() || undefined;
const IS_SMOKE_MODE = process.env['TINA_ELECTRON_SMOKE'] === '1';

// In headless smoke verification mode, hide from macOS Dock before app ready so
// Electron never activates or steals foreground window focus.
if (IS_SMOKE_MODE && process.platform === 'darwin') {
  app.dock?.hide();
}

const defaultDaemonEntry = resolveDefaultDaemonEntryPath(__dirname);

const daemonManager = new DaemonManager({
  daemonEntryPath: process.env['TINA_DAEMON_ENTRY'] ?? defaultDaemonEntry,
});

let cachedEndpoint: DaemonEndpointInfo = daemonManager.currentEndpoint;
let smokeSpawnedDaemonPid: number | null = null;
let mainWindow: BrowserWindow | null = null;
let sseAbortController: AbortController | null = null;

interface SmokePaneMetrics {
  present: boolean;
  width: number;
  height: number;
}

interface SmokeDomSnapshot {
  url: string;
  tinaBridgeType: string;
  daemonHealth: {
    healthy: boolean;
    httpUrl: string;
    wsUrl: string;
    pid: number | null;
    version: string | null;
  } | null;
  rootHtmlLength: number;
  hasErrorBoundary: boolean;
  panes: {
    leftSidebar: SmokePaneMetrics & { hasTinaBot: boolean; hasSettings: boolean };
    centerChat: SmokePaneMetrics & { hasComposer: boolean };
    rightItems: SmokePaneMetrics & { hasItemsHeading: boolean };
  };
}

interface SmokeReport {
  ok: boolean;
  mode: 'dev' | 'start';
  target: string;
  preloadErrors: Array<{ path: string; message: string }>;
  didFailLoad: Array<{ code: number; desc: string; url: string; isMainFrame: boolean }>;
  resourceErrors: Array<{ url: string; error: string; resourceType: string }>;
  consoleErrors: Array<{ level: number; message: string; line: number; sourceId: string }>;
  renderProcessGone: Array<{ reason: string; exitCode: number }>;
  dom: SmokeDomSnapshot | null;
  error?: string;
}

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

function getTargetEntry(): { mode: 'dev' | 'start'; target: string } {
  if (DEV_SERVER_URL) {
    return { mode: 'dev', target: DEV_SERVER_URL };
  }
  return {
    mode: 'start',
    target: path.join(__dirname, '..', 'dist', 'index.html'),
  };
}

function createMainWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 680,
    show: !IS_SMOKE_MODE,
    backgroundColor: '#faf9f6',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: process.platform === 'darwin' ? { x: 14, y: 12 } : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  if (!IS_SMOKE_MODE) {
    win.webContents.on('preload-error', (_event, preloadPath, err) => {
      process.stderr.write(
        `[tina-desktop] preload error (${preloadPath}): ${err.message}\n`,
      );
    });
    win.webContents.on('did-fail-load', (_event, code, desc, url, isMainFrame) => {
      process.stderr.write(
        `[tina-desktop] did-fail-load (${code} ${desc}) url=${url} mainFrame=${isMainFrame}\n`,
      );
    });

    const entry = getTargetEntry();
    if (entry.mode === 'dev') {
      void win.loadURL(entry.target);
    } else {
      void win.loadFile(entry.target);
    }
  }

  mainWindow = win;
  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

  return win;
}

const SMOKE_INSPECT_SCRIPT = `(async () => {
  const root = document.getElementById('root');
  const measure = (selector) => {
    const el = document.querySelector(selector);
    if (!el) return { el: null, present: false, width: 0, height: 0 };
    const rect = el.getBoundingClientRect();
    return {
      el,
      present: true,
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    };
  };

  const left = measure('[data-testid="left-sidebar"]');
  const center = measure('[data-testid="center-chat-pane"]');
  const right = measure('[data-testid="right-items-pane"]');

  let daemonHealth = null;
  if (typeof window.tina === 'object' && window.tina && typeof window.tina.checkDaemonHealth === 'function') {
    try {
      daemonHealth = await window.tina.checkDaemonHealth();
    } catch {
      daemonHealth = null;
    }
  }

  return {
    url: window.location.href,
    tinaBridgeType: typeof window.tina,
    daemonHealth,
    rootHtmlLength: root ? root.innerHTML.length : 0,
    hasErrorBoundary: Boolean(document.querySelector('[data-testid="app-error-boundary"]')),
    panes: {
      leftSidebar: {
        present: left.present,
        width: left.width,
        height: left.height,
        hasTinaBot: Boolean(left.el && /Tina/i.test(left.el.textContent || '')),
        hasSettings: Boolean(left.el && left.el.querySelector('[aria-label="Settings"]')),
      },
      centerChat: {
        present: center.present,
        width: center.width,
        height: center.height,
        hasComposer: Boolean(center.el && center.el.querySelector('textarea')),
      },
      rightItems: {
        present: right.present,
        width: right.width,
        height: right.height,
        hasItemsHeading: Boolean(right.el && /Items/i.test(right.el.textContent || '')),
      },
    },
  };
})()`;

function isSmokeDomReady(dom: SmokeDomSnapshot | null): boolean {
  if (!dom) return false;
  return (
    dom.tinaBridgeType === 'object' &&
    dom.daemonHealth?.healthy === true &&
    dom.rootHtmlLength > 0 &&
    !dom.hasErrorBoundary &&
    dom.panes.leftSidebar.present &&
    dom.panes.leftSidebar.width > 0 &&
    dom.panes.leftSidebar.height > 0 &&
    dom.panes.leftSidebar.hasTinaBot &&
    dom.panes.leftSidebar.hasSettings &&
    dom.panes.centerChat.present &&
    dom.panes.centerChat.width > 0 &&
    dom.panes.centerChat.height > 0 &&
    dom.panes.centerChat.hasComposer &&
    dom.panes.rightItems.present &&
    dom.panes.rightItems.width > 0 &&
    dom.panes.rightItems.height > 0 &&
    dom.panes.rightItems.hasItemsHeading
  );
}

async function runSmokeCheck(win: BrowserWindow): Promise<void> {
  const entry = getTargetEntry();
  const report: SmokeReport = {
    ok: false,
    mode: entry.mode,
    target: entry.target,
    preloadErrors: [],
    didFailLoad: [],
    resourceErrors: [],
    consoleErrors: [],
    renderProcessGone: [],
    dom: null,
  };

  win.webContents.on('preload-error', (_event, preloadPath, err) => {
    report.preloadErrors.push({ path: preloadPath, message: err.message });
  });
  win.webContents.on('did-fail-load', (_event, code, desc, url, isMainFrame) => {
    report.didFailLoad.push({ code, desc, url, isMainFrame });
  });
  win.webContents.on('console-message', (_event, level, message, line, sourceId) => {
    if (level >= 3) {
      report.consoleErrors.push({ level, message, line, sourceId });
    }
  });
  win.webContents.on('render-process-gone', (_event, details) => {
    report.renderProcessGone.push({
      reason: details.reason,
      exitCode: details.exitCode,
    });
  });

  win.webContents.session.webRequest.onErrorOccurred((details) => {
    if (details.error === 'net::ERR_ABORTED') return;
    if (
      details.url.startsWith('file://') ||
      details.url.startsWith('http://127.0.0.1') ||
      details.url.startsWith('http://localhost')
    ) {
      report.resourceErrors.push({
        url: details.url,
        error: details.error,
        resourceType: details.resourceType,
      });
    }
  });

  try {
    if (entry.mode === 'dev') {
      await win.loadURL(entry.target);
    } else {
      await win.loadFile(entry.target);
    }

    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      if (win.isDestroyed()) break;
      try {
        report.dom = (await win.webContents.executeJavaScript(
          SMOKE_INSPECT_SCRIPT,
          true,
        )) as SmokeDomSnapshot;
      } catch (err) {
        report.error = err instanceof Error ? err.message : String(err);
      }

      if (isSmokeDomReady(report.dom)) {
        // Allow async effects/WebSocket subscriptions to settle and surface any errors.
        await new Promise((r) => setTimeout(r, 500));
        if (!win.isDestroyed()) {
          report.dom = (await win.webContents.executeJavaScript(
            SMOKE_INSPECT_SCRIPT,
            true,
          )) as SmokeDomSnapshot;
        }
        break;
      }

      await new Promise((r) => setTimeout(r, 200));
    }
  } catch (err) {
    report.error = err instanceof Error ? err.message : String(err);
  }

  report.ok =
    report.preloadErrors.length === 0 &&
    report.didFailLoad.length === 0 &&
    report.resourceErrors.length === 0 &&
    report.consoleErrors.length === 0 &&
    report.renderProcessGone.length === 0 &&
    !report.error &&
    isSmokeDomReady(report.dom);

  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);

  sseAbortController?.abort();
  if (!win.isDestroyed()) {
    win.destroy();
  }

  // Clean up any daemon process spawned directly by this smoke invocation.
  if (smokeSpawnedDaemonPid) {
    try {
      process.kill(smokeSpawnedDaemonPid, 'SIGTERM');
    } catch {
      // Ignore already exited daemon.
    }
    const killDeadline = Date.now() + 2000;
    while (Date.now() < killDeadline) {
      try {
        process.kill(smokeSpawnedDaemonPid, 0);
        await new Promise((r) => setTimeout(r, 50));
      } catch {
        break;
      }
    }
  }

  app.exit(report.ok ? 0 : 1);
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
    if (cachedEndpoint.spawned && cachedEndpoint.pid) {
      smokeSpawnedDaemonPid = cachedEndpoint.pid;
    }
  } catch (err) {
    process.stderr.write(
      `[tina-desktop] daemon auto-start notice: ${err instanceof Error ? err.message : String(err)}\n`,
    );
  }

  registerIpcHandlers();
  const win = createMainWindow();
  startDaemonNotificationStream();

  if (IS_SMOKE_MODE) {
    await runSmokeCheck(win);
    return;
  }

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
