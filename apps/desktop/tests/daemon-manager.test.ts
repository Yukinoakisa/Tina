// @vitest-environment node
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  DaemonManager,
  resolveDefaultDaemonEntryPath,
  resolveDefaultNodeExecutable,
} from '../electron/daemon-manager.js';

describe('Electron DaemonManager lifecycle', () => {
  it('reuses an already running healthy daemon without spawning a new process', async () => {
    const spawnImpl = vi.fn();
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        ok: true,
        service: 'tina-daemon',
        version: '0.1.0',
        pid: 43210,
        httpUrl: 'http://127.0.0.1:17420',
        wsUrl: 'ws://127.0.0.1:17420/ws',
        socketPath: '/tmp/tina/run/daemon.sock',
      }),
    }));

    const manager = new DaemonManager({
      httpHost: '127.0.0.1',
      httpPort: 17420,
      fetchImpl,
      spawnImpl,
    });

    const endpoint = await manager.ensureRunning();
    expect(endpoint.healthy).toBe(true);
    expect(endpoint.spawned).toBe(false);
    expect(endpoint.pid).toBe(43210);
    expect(endpoint.httpUrl).toBe('http://127.0.0.1:17420');
    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it('spawns a detached background daemon when unreachable and polls /health until ready', async () => {
    let probeCount = 0;
    const unref = vi.fn();
    const spawnImpl = vi.fn(() => ({
      pid: 55123,
      unref,
    }));

    const fetchImpl = vi.fn(async () => {
      probeCount += 1;
      // Initial probe fails, first poll fails, second poll succeeds
      if (probeCount < 3) {
        throw new Error('ECONNREFUSED');
      }
      return {
        ok: true,
        json: async () => ({
          ok: true,
          service: 'tina-daemon',
          version: '0.1.0',
          pid: 55123,
          httpUrl: 'http://127.0.0.1:17420',
          wsUrl: 'ws://127.0.0.1:17420/ws',
        }),
      };
    });

    const manager = new DaemonManager({
      httpHost: '127.0.0.1',
      httpPort: 17420,
      dataDir: '/tmp/tina-electron-test',
      daemonEntryPath: '/fake/apps/daemon/dist/index.js',
      pollIntervalMs: 1,
      startupTimeoutMs: 500,
      fetchImpl,
      spawnImpl,
      sleepImpl: async () => {},
      fileExistsImpl: () => true,
    });

    const endpoint = await manager.ensureRunning();
    expect(endpoint.healthy).toBe(true);
    expect(endpoint.spawned).toBe(true);
    expect(endpoint.pid).toBe(55123);

    expect(spawnImpl).toHaveBeenCalledTimes(1);
    const spawnArgs = spawnImpl.mock.calls[0] as unknown as [
      string,
      string[],
      { detached?: boolean; stdio?: string; env?: Record<string, string> },
    ];
    expect(spawnArgs[1]).toEqual(['/fake/apps/daemon/dist/index.js']);
    expect(spawnArgs[2].detached).toBe(true);
    expect(spawnArgs[2].stdio).toBe('ignore');
    expect(spawnArgs[2].env?.['TINA_HTTP_PORT']).toBe('17420');
    expect(spawnArgs[2].env?.['TINA_AUTH_TOKEN']).toMatch(/^[a-f0-9]{64}$/);
    expect(endpoint.authToken).toBe(spawnArgs[2].env?.['TINA_AUTH_TOKEN']);
    expect(unref).toHaveBeenCalledTimes(1);

    // Closing all Electron windows intentionally keeps the background daemon alive
    const killSpy = vi.spyOn(process, 'kill');
    const closeStatus = manager.onAllWindowsClosed();
    expect(closeStatus).toEqual({ daemonKeptAlive: true, pid: 55123 });
    expect(killSpy).not.toHaveBeenCalled();
    killSpy.mockRestore();
  });

  it('resolves apps/daemon/dist/index.js from dist-electron regardless of process.cwd()', () => {
    const fakeDistElectron = path.resolve('/workspace/tina/apps/desktop/dist-electron');
    expect(resolveDefaultDaemonEntryPath(fakeDistElectron)).toBe(
      path.resolve('/workspace/tina/apps/daemon/dist/index.js'),
    );
  });

  it('avoids using Electron executable as nodeExecutable when running inside Electron', () => {
    expect(
      resolveDefaultNodeExecutable(
        { TINA_NODE_EXECUTABLE: '/usr/local/bin/node22' },
        { electron: '34.2.0' },
        '/Applications/Electron.app/Contents/MacOS/Electron',
      ),
    ).toBe('/usr/local/bin/node22');

    expect(
      resolveDefaultNodeExecutable(
        { npm_node_execpath: '/usr/bin/node' },
        { electron: '34.2.0' },
        '/Applications/Electron.app/Contents/MacOS/Electron',
      ),
    ).toBe('/usr/bin/node');

    expect(
      resolveDefaultNodeExecutable(
        {},
        { electron: '34.2.0' },
        '/Applications/Electron.app/Contents/MacOS/Electron',
      ),
    ).toBe('node');

    expect(
      resolveDefaultNodeExecutable({}, {}, '/usr/local/bin/node'),
    ).toBe('/usr/local/bin/node');
  });
});
