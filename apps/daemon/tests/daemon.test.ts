import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { JsonRpcErrorCode } from '@tina/core';
import { loadDaemonConfig } from '../src/config.js';
import { TinaDaemon } from '../src/server.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('@tina/daemon config & RPC basics', () => {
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
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tina-basic-test-'));
    tempDirs.push(dir);
    const cfg = loadDaemonConfig({ TINA_HOME: dir, TINA_HTTP_PORT: '0' });
    const daemon = new TinaDaemon(cfg);

    try {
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
    } finally {
      await daemon.stop();
    }
  });
});
