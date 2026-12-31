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
});
