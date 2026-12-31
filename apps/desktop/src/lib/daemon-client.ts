import {
  JSONRPC_VERSION,
  type DaemonEventEnvelope,
  type JsonRpcResponse,
  type RpcMethodMap,
  type RpcMethodName,
} from '@tina/core';

export const DEFAULT_DAEMON_HTTP_URL = 'http://127.0.0.1:17420';

export type ConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'disconnected';

export interface DaemonClientOptions {
  httpUrl?: string;
  wsUrl?: string;
  authToken?: string | null;
  fetchImpl?: typeof fetch;
  webSocketCtor?: typeof WebSocket;
  eventSourceCtor?: typeof EventSource;
  reconnectBaseMs?: number;
}

export class DaemonRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'DaemonRpcError';
    this.code = code;
    this.data = data;
  }
}

export interface TinaDaemonClientLike {
  readonly httpUrl: string;
  readonly wsUrl: string;
  init(): Promise<{ httpUrl: string; wsUrl: string }>;
  call<M extends RpcMethodName>(
    method: M,
    ...args: undefined extends RpcMethodMap[M]['params']
      ? [params?: RpcMethodMap[M]['params']]
      : [params: RpcMethodMap[M]['params']]
  ): Promise<RpcMethodMap[M]['result']>;
  subscribeEvents(
    onEvent: (envelope: DaemonEventEnvelope) => void,
    onStateChange?: (state: ConnectionState) => void,
  ): () => void;
}

function toWsUrl(httpUrl: string): string {
  const normalized = httpUrl.replace(/\/+$/, '');
  if (normalized.startsWith('https://')) {
    return `${normalized.replace(/^https:\/\//, 'wss://')}/ws`;
  }
  return `${normalized.replace(/^http:\/\//, 'ws://')}/ws`;
}

function resolveDefaultAuthToken(): string | null {
  const envToken =
    typeof import.meta !== 'undefined'
      ? (import.meta.env?.['VITE_TINA_AUTH_TOKEN'] as string | undefined)
      : undefined;
  if (envToken && envToken.trim().length > 0) {
    return envToken.trim();
  }
  return null;
}

function appendQueryParams(
  baseUrl: string,
  params: Record<string, string | number | null | undefined>,
): string {
  const entries = Object.entries(params).filter(
    ([, value]) => value !== null && value !== undefined && String(value).length > 0,
  );
  if (entries.length === 0) return baseUrl;
  const separator = baseUrl.includes('?') ? '&' : '?';
  const query = entries
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join('&');
  return `${baseUrl}${separator}${query}`;
}

function resolveDefaultHttpUrl(): string {
  if (typeof window !== 'undefined') {
    const queryUrl = new URLSearchParams(window.location.search).get('daemonUrl');
    if (queryUrl && /^https?:\/\//.test(queryUrl)) {
      return queryUrl.replace(/\/+$/, '');
    }
  }
  const envUrl =
    typeof import.meta !== 'undefined'
      ? (import.meta.env?.['VITE_TINA_DAEMON_URL'] as string | undefined)
      : undefined;
  if (envUrl && /^https?:\/\//.test(envUrl)) {
    return envUrl.replace(/\/+$/, '');
  }
  return DEFAULT_DAEMON_HTTP_URL;
}

/**
 * Type-safe client for `@tina/daemon`.
 * - Resolves endpoint automatically via Electron `window.tina` bridge or Vite dev defaults.
 * - Executes JSON-RPC 2.0 over HTTP `POST /rpc`.
 * - Streams real-time events via WebSocket `/ws` with automatic reconnect & SSE fallback.
 */
export class TinaDaemonClient implements TinaDaemonClientLike {
  private _httpUrl: string;
  private _wsUrl: string;
  private _authToken: string | null;
  private readonly explicitHttpUrl?: string;
  private readonly explicitWsUrl?: string;
  private readonly explicitAuthToken?: string | null;
  private readonly fetchImpl: typeof fetch;
  private readonly webSocketCtor?: typeof WebSocket;
  private readonly eventSourceCtor?: typeof EventSource;
  private readonly reconnectBaseMs: number;
  private nextId = 1;
  private initPromise: Promise<{ httpUrl: string; wsUrl: string }> | null = null;

  constructor(options: DaemonClientOptions = {}) {
    this.explicitHttpUrl = options.httpUrl?.replace(/\/+$/, '');
    this.explicitWsUrl = options.wsUrl;
    this.explicitAuthToken = options.authToken;
    this._httpUrl = this.explicitHttpUrl ?? resolveDefaultHttpUrl();
    this._wsUrl = this.explicitWsUrl ?? toWsUrl(this._httpUrl);
    this._authToken =
      options.authToken !== undefined ? options.authToken : resolveDefaultAuthToken();
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.webSocketCtor =
      'webSocketCtor' in options
        ? options.webSocketCtor
        : typeof WebSocket !== 'undefined'
          ? WebSocket
          : undefined;
    this.eventSourceCtor =
      'eventSourceCtor' in options
        ? options.eventSourceCtor
        : typeof EventSource !== 'undefined'
          ? EventSource
          : undefined;
    this.reconnectBaseMs = options.reconnectBaseMs ?? 1200;
  }

  get httpUrl(): string {
    return this._httpUrl;
  }

  get wsUrl(): string {
    return this._wsUrl;
  }

  async init(): Promise<{ httpUrl: string; wsUrl: string }> {
    if (this.initPromise) {
      return this.initPromise;
    }

    this.initPromise = (async () => {
      if (typeof window !== 'undefined' && window.tina?.getDaemonEndpoint) {
        try {
          const ep = await window.tina.getDaemonEndpoint();
          if (!this.explicitHttpUrl && ep?.httpUrl) {
            this._httpUrl = ep.httpUrl.replace(/\/+$/, '');
            this._wsUrl = ep.wsUrl || toWsUrl(this._httpUrl);
          }
          if (this.explicitAuthToken === undefined && ep?.authToken) {
            this._authToken = ep.authToken;
          }
        } catch {
          // Fallback to default local endpoint.
        }
      }

      return { httpUrl: this._httpUrl, wsUrl: this._wsUrl };
    })();

    return this.initPromise;
  }

  async call<M extends RpcMethodName>(
    method: M,
    ...args: undefined extends RpcMethodMap[M]['params']
      ? [params?: RpcMethodMap[M]['params']]
      : [params: RpcMethodMap[M]['params']]
  ): Promise<RpcMethodMap[M]['result']> {
    await this.init();
    const id = `rpc_${this.nextId++}`;
    const params = args[0];

    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this._authToken) {
      headers['authorization'] = `Bearer ${this._authToken}`;
    }

    const res = await this.fetchImpl(`${this._httpUrl}/rpc`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: JSONRPC_VERSION,
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      }),
    });

    if (!res.ok) {
      throw new DaemonRpcError(-32603, `Daemon HTTP ${res.status} for ${method}`);
    }

    const payload = (await res.json()) as JsonRpcResponse<RpcMethodMap[M]['result']>;
    if ('error' in payload) {
      throw new DaemonRpcError(
        payload.error.code,
        payload.error.message,
        payload.error.data,
      );
    }
    return payload.result;
  }

  subscribeEvents(
    onEvent: (envelope: DaemonEventEnvelope) => void,
    onStateChange?: (state: ConnectionState) => void,
  ): () => void {
    let closed = false;
    let lastSeq = 0;
    let reconnectAttempt = 0;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let activeWs: WebSocket | null = null;
    let activeSse: EventSource | null = null;
    let wsFailedCount = 0;

    const emitState = (state: ConnectionState): void => {
      if (!closed) {
        onStateChange?.(state);
      }
    };

    const scheduleReconnect = (): void => {
      if (closed) return;
      emitState('reconnecting');
      const delay = Math.min(this.reconnectBaseMs * 2 ** reconnectAttempt, 10_000);
      reconnectAttempt += 1;
      reconnectTimer = setTimeout(() => {
        if (!closed) {
          void connect();
        }
      }, delay);
    };

    const handleEnvelope = (envelope: DaemonEventEnvelope): void => {
      if (typeof envelope.seq === 'number' && envelope.seq > lastSeq) {
        lastSeq = envelope.seq;
      }
      onEvent(envelope);
    };

    const SSE_EVENT_TYPES = [
      'daemon.heartbeat',
      'session.created',
      'session.updated',
      'session.deleted',
      'session.delta',
      'session.reasoning',
      'session.tool_call',
      'session.tool_result',
      'session.turn_completed',
      'session.aborted',
      'session.queue_updated',
      'session.error',
      'session.model_switched',
      'session.harness_switched',
      'session.rewound',
      'session.forked',
      'session.archived',
      'session.rolled_over',
      'memory.distilled',
      'worktree.created',
      'worktree.cleaned',
      'bot.created',
      'bot.updated',
      'bot.deleted',
      'item.created',
      'item.updated',
      'item.deleted',
      'item.event_created',
      'item.tina_wake_status',
      'item.message_synced',
      'approval.created',
      'approval.resolved',
      'approval.cancelled',
      'bot_hop.created',
      'bot_hop.tripped',
      'worker.status',
      'channel.status',
      'cron.triggered',
      'cron.completed',
      'ingress.received',
      'ingress.triaged',
    ] as const;

    const connectSse = (): void => {
      if (!this.eventSourceCtor) {
        scheduleReconnect();
        return;
      }
      const sseUrl = appendQueryParams(`${this._httpUrl}/events`, {
        afterSeq: lastSeq > 0 ? lastSeq : undefined,
        token: this._authToken,
      });
      const sse = new this.eventSourceCtor(sseUrl);
      activeSse = sse;
      const onSseFrame = (ev: Event): void => {
        const msgEv = ev as MessageEvent;
        if (typeof msgEv.data !== 'string') return;
        try {
          const env = JSON.parse(msgEv.data) as DaemonEventEnvelope;
          handleEnvelope(env);
        } catch {
          // Ignore malformed event line.
        }
      };
      sse.onopen = () => {
        reconnectAttempt = 0;
        emitState('connected');
      };
      sse.onmessage = onSseFrame;
      if (typeof sse.addEventListener === 'function') {
        for (const eventType of SSE_EVENT_TYPES) {
          sse.addEventListener(eventType, onSseFrame);
        }
      }
      sse.onerror = () => {
        sse.close();
        activeSse = null;
        scheduleReconnect();
      };
    };

    const connect = async (): Promise<void> => {
      await this.init();
      if (closed) return;

      emitState(reconnectAttempt > 0 ? 'reconnecting' : 'connecting');

      if (!this.webSocketCtor || wsFailedCount >= 2) {
        connectSse();
        return;
      }

      const url = appendQueryParams(this._wsUrl, {
        afterSeq: lastSeq > 0 ? lastSeq : undefined,
        token: this._authToken,
      });
      let opened = false;
      try {
        const ws = new this.webSocketCtor(url);
        activeWs = ws;

        ws.onopen = () => {
          opened = true;
          wsFailedCount = 0;
          reconnectAttempt = 0;
          emitState('connected');
        };

        ws.onmessage = (event) => {
          try {
            const parsed = JSON.parse(String(event.data)) as {
              kind?: string;
              envelope?: DaemonEventEnvelope;
            };
            if (parsed.kind === 'event' && parsed.envelope) {
              handleEnvelope(parsed.envelope);
            }
          } catch {
            // Ignore non-envelope frames.
          }
        };

        ws.onerror = () => {
          if (!opened) {
            wsFailedCount += 1;
          }
        };

        ws.onclose = () => {
          activeWs = null;
          if (!closed) {
            scheduleReconnect();
          }
        };
      } catch {
        wsFailedCount += 1;
        scheduleReconnect();
      }
    };

    void connect();

    return () => {
      closed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (activeWs) {
        activeWs.close();
        activeWs = null;
      }
      if (activeSse) {
        activeSse.close();
        activeSse = null;
      }
      onStateChange?.('disconnected');
    };
  }
}
