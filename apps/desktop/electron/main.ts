import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  shell,
} from 'electron';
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
import {
  buildDesktopMenuTemplate,
  type DesktopMenuAction,
} from './menu.js';
import { DesktopNotificationManager } from './notification-manager.js';

const APP_BRAND_NAME = 'Tina';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEV_SERVER_URL = process.env['TINA_DESKTOP_DEV_URL']?.trim() || undefined;
const IS_SMOKE_MODE = process.env['TINA_ELECTRON_SMOKE'] === '1';
const SMOKE_SCREENSHOT_PATH = process.env['TINA_ELECTRON_SMOKE_SCREENSHOT']?.trim() || undefined;

// Set native application name immediately so macOS Dock & menu bar always display "Tina"
// even in `pnpm dev` / `pnpm start` runs.
app.setName(APP_BRAND_NAME);

// In headless smoke verification mode, hide from macOS Dock before app ready so
// Electron never activates or steals foreground window focus.
if (IS_SMOKE_MODE && process.platform === 'darwin') {
  app.dock?.hide();
}

function resolveAppIconPath(): string | null {
  const candidates = [
    path.resolve(__dirname, '..', 'assets', 'icon.png'),
    path.resolve(__dirname, '..', 'assets', 'icon-512.png'),
  ];
  for (const candidate of candidates) {
    if (fsSync.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function loadAppIconImage(): Electron.NativeImage | null {
  const iconPath = resolveAppIconPath();
  if (!iconPath) return null;
  const img = nativeImage.createFromPath(iconPath);
  return img.isEmpty() ? null : img;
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

interface PickedFileInfo {
  name: string;
  path: string;
  kind: 'image' | 'file';
  size: number;
  mimeType?: string;
}

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.heic': 'image/heic',
};

const EXT_BY_IMAGE_MIME: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/svg+xml': '.svg',
  'image/bmp': '.bmp',
  'image/avif': '.avif',
};

function classifyLocalFile(filePath: string): { kind: 'image' | 'file'; mimeType?: string } {
  const ext = path.extname(filePath).toLowerCase();
  const imageMime = IMAGE_MIME_BY_EXT[ext];
  if (imageMime) {
    return { kind: 'image', mimeType: imageMime };
  }
  return { kind: 'file' };
}

interface SmokeDomSnapshot {
  url: string;
  tinaBridgeType: string;
  hasPickFiles: boolean;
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
  branding: {
    appName: string;
    iconLoaded: boolean;
    menuLabels: string[];
  };
  screenshotPath?: string;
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

function dispatchMenuAction(action: DesktopMenuAction): void {
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : createMainWindow();
  if (!IS_SMOKE_MODE) {
    if (win.isMinimized()) {
      win.restore();
    }
    if (!win.isVisible()) {
      win.show();
    }
    win.focus();
  }
  const sendAction = () => {
    if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send('tina:menu-action', { action });
    }
  };
  if (win.webContents.isLoadingMainFrame()) {
    win.webContents.once('did-finish-load', sendAction);
  } else {
    sendAction();
  }
}

function installDesktopBrandingAndMenu(): {
  appName: string;
  iconLoaded: boolean;
  menuLabels: string[];
} {
  app.setName(APP_BRAND_NAME);
  const iconImage = loadAppIconImage();

  if (process.platform === 'darwin') {
    app.setAboutPanelOptions({
      applicationName: APP_BRAND_NAME,
      applicationVersion: app.getVersion(),
      copyright: 'MIT © Yukinoakisa',
    });
    if (!IS_SMOKE_MODE && iconImage) {
      app.dock?.setIcon(iconImage);
    }
  }

  const template = buildDesktopMenuTemplate({
    platform: process.platform,
    appName: APP_BRAND_NAME,
    onAction: dispatchMenuAction,
  });
  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);

  return {
    appName: app.getName(),
    iconLoaded: iconImage !== null,
    menuLabels: menu.items.map((item) => item.label),
  };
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
        const token = daemonManager.authToken ?? cachedEndpoint.authToken;
        const headers: Record<string, string> = { accept: 'text/event-stream' };
        if (token) {
          headers['authorization'] = `Bearer ${token}`;
        }
        const res = await fetch(`${daemonManager.baseUrl}/events`, {
          headers,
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
  const iconImage = loadAppIconImage();
  const win = new BrowserWindow({
    title: APP_BRAND_NAME,
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 680,
    show: !IS_SMOKE_MODE,
    backgroundColor: '#faf9f6',
    ...(iconImage ? { icon: iconImage } : {}),
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: process.platform === 'darwin' ? { x: 14, y: 13 } : undefined,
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
    hasPickFiles: typeof window.tina?.pickFiles === 'function',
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
        hasItemsHeading: Boolean(
          right.el &&
            (right.el.querySelector('[data-testid="right-items-heading"]') ||
              /Items|待办/i.test(right.el.textContent || '')),
        ),
      },
    },
  };
})()`;

function isSmokeDomReady(dom: SmokeDomSnapshot | null): boolean {
  if (!dom) return false;
  return (
    dom.tinaBridgeType === 'object' &&
    dom.hasPickFiles === true &&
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

async function runSmokeCheck(
  win: BrowserWindow,
  branding: { appName: string; iconLoaded: boolean; menuLabels: string[] },
): Promise<void> {
  const entry = getTargetEntry();
  const report: SmokeReport = {
    ok: false,
    mode: entry.mode,
    target: entry.target,
    branding,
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
          if (SMOKE_SCREENSHOT_PATH) {
            try {
              const image = await win.webContents.capturePage();
              await fs.mkdir(path.dirname(SMOKE_SCREENSHOT_PATH), { recursive: true });
              await fs.writeFile(SMOKE_SCREENSHOT_PATH, image.toPNG());
              report.screenshotPath = SMOKE_SCREENSHOT_PATH;
            } catch (captureErr) {
              report.error =
                captureErr instanceof Error ? captureErr.message : String(captureErr);
            }
          }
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
    const runtime = daemonManager.readRuntimeInfo();
    return {
      healthy: health !== null,
      httpUrl: daemonManager.baseUrl,
      wsUrl: daemonManager.wsUrl,
      pid: health?.pid ?? runtime?.pid ?? cachedEndpoint.pid ?? null,
      version: health?.version ?? runtime?.version ?? null,
    };
  });

  ipcMain.handle('tina:open-external', async (_event, targetUrl: string) => {
    if (typeof targetUrl !== 'string') return false;
    try {
      const parsed = new URL(targetUrl);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        await shell.openExternal(parsed.toString());
        return true;
      }
      if (parsed.protocol === 'file:') {
        const localPath = fileURLToPath(parsed);
        const ext = path.extname(localPath).toLowerCase();
        if (ext === '.html' || ext === '.htm') {
          await shell.openExternal(parsed.toString());
          return true;
        }
      }
      return false;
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

  ipcMain.handle('tina:pick-files', async (event): Promise<PickedFileInfo[]> => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? mainWindow;
    const dialogOptions: Electron.OpenDialogOptions = {
      title: 'Attach files or images',
      properties: ['openFile', 'multiSelections'],
    };
    const result = win
      ? await dialog.showOpenDialog(win, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions);
    if (result.canceled || result.filePaths.length === 0) {
      return [];
    }

    const picked: PickedFileInfo[] = [];
    for (const filePath of result.filePaths) {
      try {
        const stat = await fs.stat(filePath);
        if (!stat.isFile()) continue;
        const { kind, mimeType } = classifyLocalFile(filePath);
        picked.push({
          name: path.basename(filePath),
          path: filePath,
          kind,
          size: stat.size,
          ...(mimeType ? { mimeType } : {}),
        });
      } catch {
        // Skip unreadable entries.
      }
    }
    return picked;
  });

  ipcMain.handle(
    'tina:save-clipboard-image',
    async (
      _event,
      payload: { dataBase64?: string; mimeType?: string; fileName?: string },
    ): Promise<PickedFileInfo | null> => {
      if (!payload || typeof payload.dataBase64 !== 'string' || !payload.dataBase64.trim()) {
        return null;
      }
      const rawBase64 = payload.dataBase64.replace(/^data:[^;]+;base64,/, '');
      const buffer = Buffer.from(rawBase64, 'base64');
      if (buffer.length === 0 || buffer.length > 20 * 1024 * 1024) {
        return null;
      }

      const mimeType =
        typeof payload.mimeType === 'string' && payload.mimeType.startsWith('image/')
          ? payload.mimeType
          : 'image/png';
      const ext = EXT_BY_IMAGE_MIME[mimeType] ?? '.png';
      const attachmentsDir = path.join(os.tmpdir(), 'tina-attachments');
      await fs.mkdir(attachmentsDir, { recursive: true });

      const rawName =
        typeof payload.fileName === 'string' && payload.fileName.trim()
          ? path.basename(payload.fileName.trim()).replace(/[^a-zA-Z0-9._-]/g, '_')
          : `pasted-image-${Date.now()}${ext}`;
      const finalName = path.extname(rawName) ? rawName : `${rawName}${ext}`;
      const uniqueName = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}-${finalName}`;
      const targetPath = path.join(attachmentsDir, uniqueName);

      await fs.writeFile(targetPath, buffer);
      return {
        name: finalName,
        path: targetPath,
        kind: 'image',
        size: buffer.length,
        mimeType,
      };
    },
  );

  ipcMain.handle(
    'tina:rpc',
    async (_event, payload: { id?: string | number | null; method?: string; params?: unknown }) => {
      try {
        const token = daemonManager.authToken ?? cachedEndpoint.authToken;
        const headers: Record<string, string> = { 'content-type': 'application/json' };
        if (token) {
          headers['authorization'] = `Bearer ${token}`;
        }
        const res = await fetch(`${daemonManager.baseUrl}/rpc`, {
          method: 'POST',
          headers,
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

  const branding = installDesktopBrandingAndMenu();
  registerIpcHandlers();
  const win = createMainWindow();
  startDaemonNotificationStream();

  if (IS_SMOKE_MODE) {
    await runSmokeCheck(win, branding);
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
