import { contextBridge, ipcRenderer } from 'electron';
import type {
  DaemonEventEnvelope,
  JsonRpcRequest,
  JsonRpcResponse,
} from '@tina/core';

export interface TinaDaemonEndpoint {
  httpUrl: string;
  wsUrl: string;
  socketPath: string | null;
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

export interface TinaBridge {
  readonly platform: NodeJS.Platform;
  getDaemonEndpoint(): Promise<TinaDaemonEndpoint>;
  checkDaemonHealth(): Promise<TinaHealthStatus>;
  openExternal(url: string): Promise<boolean>;
  windowControl(action: 'minimize' | 'maximize' | 'close'): Promise<boolean>;
  invokeRpc<R = unknown>(request: JsonRpcRequest): Promise<JsonRpcResponse<R>>;
  onDaemonEvent(listener: (envelope: DaemonEventEnvelope) => void): () => void;
  onNavigateItem(listener: (payload: { itemId: string }) => void): () => void;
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
};

contextBridge.exposeInMainWorld('tina', tinaBridge);
contextBridge.exposeInMainWorld('tinaDesktop', tinaBridge);
