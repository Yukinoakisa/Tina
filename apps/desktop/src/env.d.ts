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

declare global {
  interface Window {
    tinaDesktop?: TinaDesktopBridge;
  }
}
