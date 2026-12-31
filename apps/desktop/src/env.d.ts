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

export interface TinaDesktopBridge {
  readonly platform: NodeJS.Platform;
  getDaemonEndpoint(): Promise<TinaDaemonEndpoint>;
  checkDaemonHealth(): Promise<TinaHealthStatus>;
  openExternal(url: string): Promise<boolean>;
  windowControl(action: 'minimize' | 'maximize' | 'close'): Promise<boolean>;
  pickFiles?(): Promise<TinaPickedFile[]>;
  saveClipboardImage?(payload: {
    dataBase64: string;
    mimeType?: string;
    fileName?: string;
  }): Promise<TinaPickedFile | null>;
  getPathForFile?(file: File): string | null;
  invokeRpc<R = unknown>(request: JsonRpcRequest): Promise<JsonRpcResponse<R>>;
  onDaemonEvent(listener: (envelope: DaemonEventEnvelope) => void): () => void;
  onNavigateItem?(listener: (payload: { itemId: string }) => void): () => void;
  onMenuAction?(listener: (payload: { action: TinaMenuAction }) => void): () => void;
}

declare global {
  interface Window {
    tina?: TinaDesktopBridge;
    tinaDesktop?: TinaDesktopBridge;
  }
}
