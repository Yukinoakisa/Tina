import {
  JSONRPC_VERSION,
  type DaemonEventEnvelope,
  type JsonRpcResponse,
  type RpcMethodMap,
  type RpcMethodName,
} from '@tina/core';

export const DEFAULT_DAEMON_HTTP_URL = 'http://127.0.0.1:17420';

export type ConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'disconnected';

export interface SubscribeEventsReconnectInfo {
  restarted: boolean;
  transport: 'ws' | 'sse';
  instanceId?: string | null;
}

export interface DaemonClientOptions {
  httpUrl?: string;
  wsUrl?: string;
  authToken?: string | null;
  fetchImpl?: typeof fetch;
  webSocketCtor?: typeof WebSocket;
  eventSourceCtor?: typeof EventSource;
  reconnectBaseMs?: number;
  wsRetryAfterSseMs?: number;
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
  readonly connectionState?: ConnectionState;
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
    onReconnected?: (info: SubscribeEventsReconnectInfo) => void,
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
  private readonly wsRetryAfterSseMs: number;
  private _connectionState: ConnectionState = 'disconnected';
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
    this.wsRetryAfterSseMs = options.wsRetryAfterSseMs ?? 30_000;
  }

  get httpUrl(): string {
    return this._httpUrl;
  }

  get wsUrl(): string {
    return this._wsUrl;
  }

  get connectionState(): ConnectionState {
    return this._connectionState;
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
    onReconnected?: (info: SubscribeEventsReconnectInfo) => void,
  ): () => void {
    let closed = false;
    let lastSeq = 0;
    let reconnectAttempt = 0;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let wsProbeTimer: ReturnType<typeof setTimeout> | null = null;
    let activeWs: WebSocket | null = null;
    let probeWs: WebSocket | null = null;
    let activeSse: EventSource | null = null;
    let wsFailedCount = 0;
    let sseFallbackCycles = 0;
    let hasConnectedOnce = false;
    let wasDisconnectedSinceConnect = false;
    let pendingRestarted = false;
    let knownInstanceId: string | null = null;
    let knownStartedAt: string | null = null;
    let healthAbortController: AbortController | null = null;

    const emitState = (state: ConnectionState): void => {
      this._connectionState = state;
      if (!closed) {
        onStateChange?.(state);
      }
    };

    const clearWsProbe = (): void => {
      if (wsProbeTimer) {
        clearTimeout(wsProbeTimer);
        wsProbeTimer = null;
      }
      if (probeWs) {
        const oldProbe = probeWs;
        probeWs = null;
        try {
          oldProbe.onopen = null;
          oldProbe.onmessage = null;
          oldProbe.onerror = null;
          oldProbe.onclose = null;
          oldProbe.close();
        } catch {
          // Ignore probe close errors.
        }
      }
    };

    const applyDaemonIdentity = (identity: {
      instanceId?: unknown;
      startedAt?: unknown;
    }): boolean => {
      const nextInstanceId =
        typeof identity.instanceId === 'string' && identity.instanceId.trim().length > 0
          ? identity.instanceId.trim()
          : null;
      const nextStartedAt =
        typeof identity.startedAt === 'string' && identity.startedAt.trim().length > 0
          ? identity.startedAt.trim()
          : null;

      let restarted = false;
      if (knownInstanceId && nextInstanceId && nextInstanceId !== knownInstanceId) {
        restarted = true;
      } else if (
        !nextInstanceId &&
        knownStartedAt &&
        nextStartedAt &&
        nextStartedAt !== knownStartedAt
      ) {
        restarted = true;
      }

      if (nextInstanceId) {
        knownInstanceId = nextInstanceId;
      }
      if (nextStartedAt) {
        knownStartedAt = nextStartedAt;
      }

      if (restarted) {
        lastSeq = 0;
        wsFailedCount = 0;
        sseFallbackCycles = 0;
        pendingRestarted = true;
      }

      return restarted;
    };

    const probeHealthIdentity = async (): Promise<boolean> => {
      if (closed) return false;
      healthAbortController?.abort();
      const ctrl = new AbortController();
      healthAbortController = ctrl;
      const timeout = setTimeout(() => ctrl.abort(), 1500);
      try {
        const res = await this.fetchImpl(`${this._httpUrl}/health`, {
          method: 'GET',
          signal: ctrl.signal,
        });
        if (!res.ok) return false;
        const payload = (await res.json()) as {
          instanceId?: unknown;
          startedAt?: unknown;
        };
        return applyDaemonIdentity(payload);
      } catch {
        return false;
      } finally {
        clearTimeout(timeout);
        if (healthAbortController === ctrl) {
          healthAbortController = null;
        }
      }
    };

    const scheduleReconnect = (): void => {
      if (closed) return;
      clearWsProbe();
      if (hasConnectedOnce) {
        wasDisconnectedSinceConnect = true;
      }
      emitState('reconnecting');
      const delay = Math.min(this.reconnectBaseMs * 2 ** reconnectAttempt, 10_000);
      reconnectAttempt += 1;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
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
      'approval.updated',
      'bot_hop.created',
      'bot_hop.tripped',
      'worker.status',
      'channel.status',
      'cron.triggered',
      'cron.completed',
      'ingress.received',
      'ingress.triaged',
    ] as const;

    const attachWsHandlers = (
      ws: WebSocket,
      connectAfterSeq: number,
      isProbe: boolean,
    ): void => {
      let opened = false;
      let restartReconnectPending = false;
      let emittedReconnectOnOpen = false;

      ws.onopen = () => {
        if (closed) {
          ws.close();
          return;
        }
        opened = true;
        if (isProbe) {
          probeWs = null;
          if (activeSse) {
            const oldSse = activeSse;
            activeSse = null;
            oldSse.onopen = null;
            oldSse.onmessage = null;
            oldSse.onerror = null;
            oldSse.close();
          }
          clearWsProbe();
          activeWs = ws;
        }
        wsFailedCount = 0;
        sseFallbackCycles = 0;
        reconnectAttempt = 0;
        const shouldNotifyReconnect =
          !isProbe && (wasDisconnectedSinceConnect || pendingRestarted);
        const restarted = pendingRestarted;
        hasConnectedOnce = true;
        wasDisconnectedSinceConnect = false;
        pendingRestarted = false;
        emitState('connected');
        if (shouldNotifyReconnect) {
          emittedReconnectOnOpen = true;
          onReconnected?.({
            restarted,
            transport: 'ws',
            instanceId: knownInstanceId,
          });
        }
        if (!knownInstanceId && !knownStartedAt) {
          void probeHealthIdentity();
        }
      };

      ws.onmessage = (event) => {
        try {
          const parsed = JSON.parse(String(event.data)) as {
            kind?: string;
            envelope?: DaemonEventEnvelope;
            instanceId?: unknown;
            startedAt?: unknown;
          };
          if (parsed.kind === 'hello') {
            const restarted = applyDaemonIdentity(parsed);
            if (restarted) {
              if (connectAfterSeq > 0) {
                // Connected with stale afterSeq against a restarted daemon; reconnect with afterSeq=0.
                restartReconnectPending = true;
                ws.close();
                return;
              }
              if (!emittedReconnectOnOpen) {
                emittedReconnectOnOpen = true;
              }
              pendingRestarted = false;
              onReconnected?.({
                restarted: true,
                transport: 'ws',
                instanceId: knownInstanceId,
              });
            }
            return;
          }
          if (parsed.kind === 'event' && parsed.envelope) {
            handleEnvelope(parsed.envelope);
          }
        } catch {
          // Ignore non-envelope frames.
        }
      };

      ws.onerror = () => {
        if (!opened && !isProbe) {
          wsFailedCount += 1;
        }
      };

      ws.onclose = () => {
        if (isProbe && !opened) {
          if (probeWs === ws) {
            probeWs = null;
          }
          if (!closed && activeSse) {
            scheduleWsRecoveryProbe();
          }
          return;
        }
        if (activeWs === ws) {
          activeWs = null;
        }
        if (closed) return;
        if (restartReconnectPending) {
          wasDisconnectedSinceConnect = true;
          void connect();
          return;
        }
        scheduleReconnect();
      };
    };

    const scheduleWsRecoveryProbe = (): void => {
      if (closed || !this.webSocketCtor || !activeSse) return;
      if (wsProbeTimer) clearTimeout(wsProbeTimer);
      wsProbeTimer = setTimeout(() => {
        wsProbeTimer = null;
        if (closed || !this.webSocketCtor || !activeSse || activeWs) return;
        const probeAfterSeq = lastSeq;
        const probeUrl = appendQueryParams(this._wsUrl, {
          afterSeq: probeAfterSeq > 0 ? probeAfterSeq : undefined,
          token: this._authToken,
        });
        try {
          const ws = new this.webSocketCtor(probeUrl);
          probeWs = ws;
          attachWsHandlers(ws, probeAfterSeq, true);
        } catch {
          scheduleWsRecoveryProbe();
        }
      }, this.wsRetryAfterSseMs);
    };

    const connectSse = (): void => {
      if (!this.eventSourceCtor) {
        wsFailedCount = 0;
        scheduleReconnect();
        return;
      }
      const connectAfterSeq = lastSeq;
      const sseUrl = appendQueryParams(`${this._httpUrl}/events`, {
        afterSeq: connectAfterSeq > 0 ? connectAfterSeq : undefined,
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
      const onSseHello = (ev: Event): void => {
        const msgEv = ev as MessageEvent;
        if (typeof msgEv.data !== 'string') return;
        try {
          const hello = JSON.parse(msgEv.data) as {
            instanceId?: unknown;
            startedAt?: unknown;
          };
          const restarted = applyDaemonIdentity(hello);
          if (restarted) {
            if (connectAfterSeq > 0 || this.webSocketCtor) {
              clearWsProbe();
              sse.onopen = null;
              sse.onmessage = null;
              sse.onerror = null;
              sse.close();
              if (activeSse === sse) activeSse = null;
              wasDisconnectedSinceConnect = true;
              void connect();
              return;
            }
            pendingRestarted = false;
            onReconnected?.({
              restarted: true,
              transport: 'sse',
              instanceId: knownInstanceId,
            });
          }
        } catch {
          // Ignore malformed hello frame.
        }
      };
      sse.onopen = () => {
        if (closed) {
          sse.close();
          return;
        }
        reconnectAttempt = 0;
        const shouldNotifyReconnect = wasDisconnectedSinceConnect || pendingRestarted;
        const restarted = pendingRestarted;
        hasConnectedOnce = true;
        wasDisconnectedSinceConnect = false;
        pendingRestarted = false;
        emitState('connected');
        if (shouldNotifyReconnect) {
          onReconnected?.({
            restarted,
            transport: 'sse',
            instanceId: knownInstanceId,
          });
        }
        if (this.webSocketCtor) {
          scheduleWsRecoveryProbe();
        }
      };
      sse.onmessage = onSseFrame;
      if (typeof sse.addEventListener === 'function') {
        sse.addEventListener('daemon.hello', onSseHello);
        for (const eventType of SSE_EVENT_TYPES) {
          sse.addEventListener(eventType, onSseFrame);
        }
      }
      sse.onerror = () => {
        clearWsProbe();
        sse.close();
        if (activeSse === sse) {
          activeSse = null;
        }
        scheduleReconnect();
      };
    };

    const connect = async (): Promise<void> => {
      await this.init();
      if (closed) return;

      emitState(hasConnectedOnce || reconnectAttempt > 0 ? 'reconnecting' : 'connecting');

      if (hasConnectedOnce || reconnectAttempt > 0) {
        await probeHealthIdentity();
        if (closed) return;
      }

      if (!this.webSocketCtor) {
        connectSse();
        return;
      }

      if (wsFailedCount >= 2) {
        if (sseFallbackCycles < 2) {
          sseFallbackCycles += 1;
          connectSse();
          return;
        }
        // Never stay locked in SSE permanently: periodically reset and retry WebSocket.
        wsFailedCount = 0;
        sseFallbackCycles = 0;
      }

      const connectAfterSeq = lastSeq;
      const url = appendQueryParams(this._wsUrl, {
        afterSeq: connectAfterSeq > 0 ? connectAfterSeq : undefined,
        token: this._authToken,
      });
      try {
        const ws = new this.webSocketCtor(url);
        activeWs = ws;
        attachWsHandlers(ws, connectAfterSeq, false);
      } catch {
        wsFailedCount += 1;
        scheduleReconnect();
      }
    };

    void connect();

    return () => {
      closed = true;
      healthAbortController?.abort();
      healthAbortController = null;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      clearWsProbe();
      if (activeWs) {
        activeWs.close();
        activeWs = null;
      }
      if (activeSse) {
        activeSse.close();
        activeSse = null;
      }
      this._connectionState = 'disconnected';
      onStateChange?.('disconnected');
    };
  }
}
