import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type {
  DaemonEventEnvelope,
  JsonRpcRequest,
  JsonRpcResponse,
} from '@tina/core';

export interface TinaDaemonEndpoint {
  httpUrl: string;
  wsUrl: string;
  socketPath: string | null;
  authToken?: string | null;
  pid: number | null;
  version: string | null;
  spawned: boolean;
  healthy: boolean;
}

export interface TinaHealthStatus {
  healthy: boolean;
  httpUrl: string;
  wsUrl: string;
  pid: number | null;
  version: string | null;
}

export interface TinaPickedFile {
  name: string;
  path: string;
  kind: 'image' | 'file';
  size: number;
  mimeType?: string;
}

export type TinaMenuAction =
  | 'open-settings'
  | 'toggle-command-palette'
  | 'toggle-sidebar';

export interface TinaBridge {
  readonly platform: NodeJS.Platform;
  getDaemonEndpoint(): Promise<TinaDaemonEndpoint>;
  checkDaemonHealth(): Promise<TinaHealthStatus>;
  openExternal(url: string): Promise<boolean>;
  windowControl(action: 'minimize' | 'maximize' | 'close'): Promise<boolean>;
  pickFiles(): Promise<TinaPickedFile[]>;
  saveClipboardImage(payload: {
    dataBase64: string;
    mimeType?: string;
    fileName?: string;
  }): Promise<TinaPickedFile | null>;
  getPathForFile(file: File): string | null;
  invokeRpc<R = unknown>(request: JsonRpcRequest): Promise<JsonRpcResponse<R>>;
  onDaemonEvent(listener: (envelope: DaemonEventEnvelope) => void): () => void;
  onNavigateItem(listener: (payload: { itemId: string }) => void): () => void;
  onMenuAction(listener: (payload: { action: TinaMenuAction }) => void): () => void;
}

const tinaBridge: TinaBridge = {
  platform: process.platform,
  getDaemonEndpoint(): Promise<TinaDaemonEndpoint> {
    return ipcRenderer.invoke('tina:get-endpoint') as Promise<TinaDaemonEndpoint>;
  },
  checkDaemonHealth(): Promise<TinaHealthStatus> {
    return ipcRenderer.invoke('tina:check-health') as Promise<TinaHealthStatus>;
  },
  openExternal(url: string): Promise<boolean> {
    return ipcRenderer.invoke('tina:open-external', url) as Promise<boolean>;
  },
  windowControl(action: 'minimize' | 'maximize' | 'close'): Promise<boolean> {
    return ipcRenderer.invoke('tina:window-control', action) as Promise<boolean>;
  },
  pickFiles(): Promise<TinaPickedFile[]> {
    return ipcRenderer.invoke('tina:pick-files') as Promise<TinaPickedFile[]>;
  },
  saveClipboardImage(payload: {
    dataBase64: string;
    mimeType?: string;
    fileName?: string;
  }): Promise<TinaPickedFile | null> {
    return ipcRenderer.invoke(
      'tina:save-clipboard-image',
      payload,
    ) as Promise<TinaPickedFile | null>;
  },
  getPathForFile(file: File): string | null {
    try {
      if (webUtils && typeof webUtils.getPathForFile === 'function') {
        const resolved = webUtils.getPathForFile(file);
        if (resolved) return resolved;
      }
    } catch {
      // Fallback to legacy File.path property when available.
    }
    const legacyPath = (file as File & { path?: unknown }).path;
    return typeof legacyPath === 'string' && legacyPath.length > 0 ? legacyPath : null;
  },
  invokeRpc<R = unknown>(request: JsonRpcRequest): Promise<JsonRpcResponse<R>> {
    return ipcRenderer.invoke('tina:rpc', request) as Promise<JsonRpcResponse<R>>;
  },
  onDaemonEvent(listener: (envelope: DaemonEventEnvelope) => void): () => void {
    const handler = (_event: Electron.IpcRendererEvent, envelope: DaemonEventEnvelope) => {
      listener(envelope);
    };
    ipcRenderer.on('tina:event', handler);
    return () => {
      ipcRenderer.removeListener('tina:event', handler);
    };
  },
  onNavigateItem(listener: (payload: { itemId: string }) => void): () => void {
    const handler = (_event: Electron.IpcRendererEvent, payload: { itemId: string }) => {
      listener(payload);
    };
    ipcRenderer.on('tina:navigate-item', handler);
    return () => {
      ipcRenderer.removeListener('tina:navigate-item', handler);
    };
  },
  onMenuAction(listener: (payload: { action: TinaMenuAction }) => void): () => void {
    const handler = (
      _event: Electron.IpcRendererEvent,
      payload: { action: TinaMenuAction },
    ) => {
      listener(payload);
    };
    ipcRenderer.on('tina:menu-action', handler);
    return () => {
      ipcRenderer.removeListener('tina:menu-action', handler);
    };
  },
};

contextBridge.exposeInMainWorld('tina', tinaBridge);
contextBridge.exposeInMainWorld('tinaDesktop', tinaBridge);
