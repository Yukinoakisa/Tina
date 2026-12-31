import { contextBridge, ipcRenderer } from 'electron';
import type {
  DaemonEventEnvelope,
  JsonRpcRequest,
  JsonRpcResponse,
} from '@tina/core';

export interface TinaDesktopBridge {
  readonly platform: NodeJS.Platform;
  invokeRpc<R = unknown>(request: JsonRpcRequest): Promise<JsonRpcResponse<R>>;
  onDaemonEvent(listener: (envelope: DaemonEventEnvelope) => void): () => void;
}

const bridge: TinaDesktopBridge = {
  platform: process.platform,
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
};

contextBridge.exposeInMainWorld('tinaDesktop', bridge);
