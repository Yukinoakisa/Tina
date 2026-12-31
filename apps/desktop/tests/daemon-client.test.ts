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
});
