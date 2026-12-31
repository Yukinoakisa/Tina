import { describe, expect, it } from 'vitest';
import { JsonRpcErrorCode } from '@tina/core';
import { loadDaemonConfig } from '../src/config.js';
import { TinaDaemon } from '../src/server.js';

describe('@tina/daemon skeleton', () => {
  it('loads default daemon config from TINA_HOME', () => {
    const cfg = loadDaemonConfig({
      TINA_HOME: '/tmp/tina-daemon-test',
      TINA_HTTP_PORT: '4321',
    });
    expect(cfg.socketPath).toBe('/tmp/tina-daemon-test/run/daemon.sock');
    expect(cfg.dbPath).toBe('/tmp/tina-daemon-test/state/tina.db');
    expect(cfg.httpPort).toBe(4321);
  });

  it('dispatches daemon.ping and returns METHOD_NOT_FOUND for unknown RPC methods', async () => {
    const cfg = loadDaemonConfig({ TINA_HOME: '/tmp/tina-daemon-test' });
    const daemon = new TinaDaemon(cfg);

    const pingRes = await daemon.router.dispatch({
      jsonrpc: '2.0',
      id: 'req-1',
      method: 'daemon.ping',
    });
    expect('result' in pingRes).toBe(true);
    if ('result' in pingRes) {
      expect((pingRes.result as { ok: boolean }).ok).toBe(true);
    }

    const unknownRes = await daemon.router.dispatch({
      jsonrpc: '2.0',
      id: 'req-2',
      method: 'nonexistent.method',
    });
    expect('error' in unknownRes).toBe(true);
    if ('error' in unknownRes) {
      expect(unknownRes.error.code).toBe(JsonRpcErrorCode.METHOD_NOT_FOUND);
    }
  });
});
