import { afterEach, describe, expect, it, vi } from 'vitest';
import { TinaDaemonClient } from '../src/lib/daemon-client.js';

describe('TinaDaemonClient concurrent init()', () => {
  afterEach(() => {
    delete window.tina;
  });

  it('awaits a single getDaemonEndpoint() call across concurrent RPC invocations', async () => {
    let resolveEndpoint: ((value: {
      httpUrl: string;
      wsUrl: string;
      socketPath: string | null;
      pid: number | null;
      version: string | null;
      spawned: boolean;
      healthy: boolean;
    }) => void) | null = null;

    const getDaemonEndpoint = vi.fn(
      () =>
        new Promise<{
          httpUrl: string;
          wsUrl: string;
          socketPath: string | null;
          pid: number | null;
          version: string | null;
          spawned: boolean;
          healthy: boolean;
        }>((resolve) => {
          resolveEndpoint = resolve;
        }),
    );

    window.tina = {
      platform: 'darwin',
      getDaemonEndpoint,
      checkDaemonHealth: vi.fn(),
      openExternal: vi.fn(),
      windowControl: vi.fn(),
      invokeRpc: vi.fn(),
      onDaemonEvent: vi.fn(() => () => {}),
    };

    const calledUrls: string[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      calledUrls.push(String(input));
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: 'rpc_1', result: { projects: [] } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const client = new TinaDaemonClient({ fetchImpl });

    const p1 = client.call('projects.list');
    const p2 = client.call('bots.list');
    const p3 = client.call('sessions.list');

    // None of the concurrent calls should fire before the IPC endpoint resolves.
    expect(calledUrls).toEqual([]);
    expect(getDaemonEndpoint).toHaveBeenCalledTimes(1);

    resolveEndpoint?.({
      httpUrl: 'http://127.0.0.1:17999',
      wsUrl: 'ws://127.0.0.1:17999/ws',
      socketPath: null,
      pid: 999,
      version: '0.1.0',
      spawned: false,
      healthy: true,
    });

    await Promise.all([p1, p2, p3]);
    expect(calledUrls).toEqual([
      'http://127.0.0.1:17999/rpc',
      'http://127.0.0.1:17999/rpc',
      'http://127.0.0.1:17999/rpc',
    ]);
  });

  it('receives named SSE events (reasoning, tool_call, tool_result, delta) when falling back to EventSource', async () => {
    const listeners = new Map<string, Array<(ev: Event) => void>>();
    const openedUrls: string[] = [];

    class FakeEventSource {
      onopen: (() => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;

      constructor(public readonly url: string) {
        openedUrls.push(url);
        queueMicrotask(() => this.onopen?.());
      }

      addEventListener(type: string, fn: (ev: Event) => void): void {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      }

      close(): void {
        // noop
      }
    }

    const client = new TinaDaemonClient({
      httpUrl: 'http://127.0.0.1:17998',
      webSocketCtor: undefined,
      eventSourceCtor: FakeEventSource as unknown as typeof EventSource,
    });

    const received: string[] = [];
    const unsubscribe = client.subscribeEvents((env) => {
      received.push(env.event.type);
    });

    await new Promise((r) => setTimeout(r, 10));
    expect(openedUrls).toEqual(['http://127.0.0.1:17998/events']);

    for (const type of ['session.reasoning', 'session.tool_call', 'session.tool_result', 'session.delta']) {
      const fns = listeners.get(type) ?? [];
      for (const fn of fns) {
        fn({
          data: JSON.stringify({
            seq: received.length + 1,
            timestamp: new Date().toISOString(),
            event: { type, sessionId: 's1', turnId: 't1', text: 'x', toolCallId: 'c1', toolName: 'bash', ok: true },
          }),
        } as unknown as Event);
      }
    }

    expect(received).toEqual([
      'session.reasoning',
      'session.tool_call',
      'session.tool_result',
      'session.delta',
    ]);
    unsubscribe();
  });

  it('forwards authToken from getDaemonEndpoint() via Authorization Bearer header and WS/SSE token query', async () => {
    window.tina = {
      platform: 'darwin',
      getDaemonEndpoint: vi.fn(async () => ({
        httpUrl: 'http://127.0.0.1:17997',
        wsUrl: 'ws://127.0.0.1:17997/ws',
        socketPath: null,
        authToken: 'secret_local_token_abc',
        pid: 123,
        version: '0.1.0',
        spawned: false,
        healthy: true,
      })),
      checkDaemonHealth: vi.fn(),
      openExternal: vi.fn(),
      windowControl: vi.fn(),
      invokeRpc: vi.fn(),
      onDaemonEvent: vi.fn(() => () => {}),
    };

    const capturedHeaders: Array<Record<string, string>> = [];
    const fetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      capturedHeaders.push((init?.headers ?? {}) as Record<string, string>);
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: 'rpc_1', result: { ok: true, timestamp: 'now' } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const openedWsUrls: string[] = [];
    class FakeWebSocket {
      onopen: (() => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor(public readonly url: string) {
        openedWsUrls.push(url);
        queueMicrotask(() => this.onopen?.());
      }
      close(): void {}
    }

    const client = new TinaDaemonClient({
      fetchImpl,
      webSocketCtor: FakeWebSocket as unknown as typeof WebSocket,
    });
    await client.call('daemon.ping');
    expect(capturedHeaders[0]?.['authorization']).toBe('Bearer secret_local_token_abc');

    const unsub = client.subscribeEvents(() => {});
    await new Promise((r) => setTimeout(r, 10));
    expect(openedWsUrls).toEqual(['ws://127.0.0.1:17997/ws?token=secret_local_token_abc']);
    unsub();
  });

  it('P1 #11: resets lastSeq to 0 and triggers onReconnected when Daemon restarts with a new instanceId', async () => {
    let currentInstanceId = 'inst_first_run';
    let currentStartedAt = '2026-12-31T08:00:00.000Z';

    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/health')) {
        return new Response(
          JSON.stringify({
            ok: true,
            service: 'tina-daemon',
            instanceId: currentInstanceId,
            startedAt: currentStartedAt,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: '1', result: {} }), {
        status: 200,
      });
    }) as unknown as typeof fetch;

    const openedWsUrls: string[] = [];
    const wsInstances: FakeReconnectWs[] = [];

    class FakeReconnectWs {
      onopen: (() => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor(public readonly url: string) {
        openedWsUrls.push(url);
        wsInstances.push(this);
        queueMicrotask(() => {
          this.onopen?.();
          this.onmessage?.({
            data: JSON.stringify({
              kind: 'hello',
              instanceId: currentInstanceId,
              startedAt: currentStartedAt,
            }),
          } as MessageEvent);
        });
      }
      close(): void {
        queueMicrotask(() => this.onclose?.());
      }
    }

    const client = new TinaDaemonClient({
      httpUrl: 'http://127.0.0.1:17996',
      fetchImpl,
      webSocketCtor: FakeReconnectWs as unknown as typeof WebSocket,
      reconnectBaseMs: 15,
    });

    const receivedSeqs: number[] = [];
    const states: string[] = [];
    const reconnects: Array<{ restarted: boolean; transport: string }> = [];

    const unsub = client.subscribeEvents(
      (env) => receivedSeqs.push(env.seq),
      (st) => states.push(st),
      (info) => reconnects.push({ restarted: info.restarted, transport: info.transport }),
    );

    await new Promise((r) => setTimeout(r, 20));
    expect(wsInstances).toHaveLength(1);
    expect(openedWsUrls[0]).toBe('ws://127.0.0.1:17996/ws');
    expect(client.connectionState).toBe('connected');

    // Receive seq 42 from instance 1
    wsInstances[0]!.onmessage?.({
      data: JSON.stringify({
        kind: 'event',
        envelope: {
          seq: 42,
          timestamp: '2026-12-31T08:01:00.000Z',
          event: { type: 'daemon.heartbeat', timestamp: '2026-12-31T08:01:00.000Z' },
        },
      }),
    } as MessageEvent);
    expect(receivedSeqs).toEqual([42]);

    // Simulate Daemon restart (new instanceId) and socket drop
    currentInstanceId = 'inst_second_run';
    currentStartedAt = '2026-12-31T08:05:00.000Z';
    wsInstances[0]!.onclose?.();

    await new Promise((r) => setTimeout(r, 60));

    expect(wsInstances.length).toBeGreaterThanOrEqual(2);
    // Critical: second WS connection must NOT pass stale afterSeq=42 after daemon restart
    expect(openedWsUrls[1]).toBe('ws://127.0.0.1:17996/ws');
    expect(reconnects.some((r) => r.restarted === true)).toBe(true);
    expect(states).toContain('reconnecting');
    expect(client.connectionState).toBe('connected');

    // Verify new event with seq=1 from restarted daemon is delivered
    wsInstances[1]!.onmessage?.({
      data: JSON.stringify({
        kind: 'event',
        envelope: {
          seq: 1,
          timestamp: '2026-12-31T08:05:01.000Z',
          event: { type: 'daemon.heartbeat', timestamp: '2026-12-31T08:05:01.000Z' },
        },
      }),
    } as MessageEvent);
    expect(receivedSeqs).toEqual([42, 1]);

    unsub();
    expect(client.connectionState).toBe('disconnected');
  });

  it('P1 #11: falls back to SSE after 2 WS failures but recovers back to WebSocket instead of locking permanently into SSE', async () => {
    let wsShouldFail = true;
    let wsAttempts = 0;
    let wsOpened = 0;
    let sseOpened = 0;
    let sseClosed = 0;

    class FlakyWebSocket {
      onopen: (() => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor(public readonly url: string) {
        wsAttempts += 1;
        if (wsShouldFail) {
          queueMicrotask(() => {
            this.onerror?.();
            this.onclose?.();
          });
        } else {
          queueMicrotask(() => {
            wsOpened += 1;
            this.onopen?.();
          });
        }
      }
      close(): void {}
    }

    class FallbackEventSource {
      onopen: (() => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(public readonly url: string) {
        queueMicrotask(() => {
          sseOpened += 1;
          this.onopen?.();
        });
      }
      addEventListener(): void {}
      close(): void {
        sseClosed += 1;
      }
    }

    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true, service: 'tina-daemon', instanceId: 'inst_a' }), {
        status: 200,
      }),
    ) as unknown as typeof fetch;

    const client = new TinaDaemonClient({
      httpUrl: 'http://127.0.0.1:17995',
      fetchImpl,
      webSocketCtor: FlakyWebSocket as unknown as typeof WebSocket,
      eventSourceCtor: FallbackEventSource as unknown as typeof EventSource,
      reconnectBaseMs: 10,
      wsRetryAfterSseMs: 30,
    });

    const unsub = client.subscribeEvents(() => {});

    // Wait for 2 failed WS attempts -> temporary SSE fallback
    await new Promise((r) => setTimeout(r, 80));
    expect(wsAttempts).toBeGreaterThanOrEqual(2);
    expect(sseOpened).toBeGreaterThanOrEqual(1);

    // Now WS becomes healthy again; client must probe & upgrade back to WS and close SSE
    wsShouldFail = false;
    await new Promise((r) => setTimeout(r, 80));

    expect(wsOpened).toBeGreaterThanOrEqual(1);
    expect(sseClosed).toBeGreaterThanOrEqual(1);

    unsub();
  });
});
