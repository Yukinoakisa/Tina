import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import {
  TINA_SYSTEM_BOT_ID,
  type HarnessAdapter,
  type HarnessDescriptor,
  type HarnessId,
  type HarnessRunHandle,
  type HarnessRunInput,
  type HarnessStreamEvent,
} from '@tina/core';
import { loadDaemonConfig } from '../src/config.js';
import { terminateChildProcessTree } from '../src/harness/adapters.js';
import { TinaDaemon } from '../src/server.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'tina-p1-2a-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Harness adapter that spawns a real detached Node child process (sleeping indefinitely)
 * so shutdown tests can verify zero orphan processes and zero deadlocks.
 */
class DetachedChildHarnessAdapter implements HarnessAdapter {
  readonly id: HarnessId = 'mock';
  readonly displayName = 'Detached Child Harness';
  readonly spawnedPids: number[] = [];

  async probe(): Promise<HarnessDescriptor> {
    return {
      id: this.id,
      name: this.displayName,
      binaryPath: process.execPath,
      version: '1.0.0',
      available: true,
      capabilities: {
        nativeResume: false,
        hotModelSwitch: false,
        streaming: true,
        thinkingLevels: ['medium'],
        structuredEvents: true,
        worktreeAware: false,
      },
      models: await this.listModels(),
      scannedAt: new Date().toISOString(),
    };
  }

  supportsNativeResume(): boolean {
    return false;
  }

  async listModels() {
    return [
      {
        id: 'mock-child',
        displayName: 'Mock Child',
        harnessId: this.id,
        supportsThinking: false,
      },
    ];
  }

  async run(input: HarnessRunInput): Promise<HarnessRunHandle> {
    const child = spawn(
      process.execPath,
      ['-e', 'process.stdout.write("ready\\n"); setInterval(() => {}, 1000);'],
      {
        cwd: input.cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      },
    );

    if (child.pid) {
      this.spawnedPids.push(child.pid);
    }

    await new Promise<void>((resolve) => {
      child.stdout?.once('data', () => resolve());
      child.once('exit', () => resolve());
    });

    let aborted = false;
    let abortPromise: Promise<void> | null = null;
    const abort = async (): Promise<void> => {
      aborted = true;
      if (!abortPromise) {
        abortPromise = terminateChildProcessTree(child, 250);
      }
      await abortPromise;
    };

    input.signal.addEventListener('abort', () => {
      void abort();
    }, { once: true });

    const events = (async function* (): AsyncGenerator<HarnessStreamEvent> {
      yield { type: 'turn_started' };
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve();
          return;
        }
        child.once('exit', () => resolve());
        child.once('close', () => resolve());
      });
      if (aborted || input.signal.aborted) {
        yield { type: 'aborted', reason: 'daemon_shutdown' };
      } else {
        yield { type: 'turn_completed', finalText: 'done' };
      }
    })();

    return {
      pid: child.pid,
      events,
      abort,
    };
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

describe('P1 #10 & #11 backend: graceful shutdown & daemon instance identity', () => {
  it('P1 #10: TinaDaemon.stop() aborts active runs + silent wakes, kills detached children, and closes live WS/SSE/Unix connections without deadlock', async () => {
    const dir = await makeTempDir();
    const adapter = new DetachedChildHarnessAdapter();
    const cfg = loadDaemonConfig({ TINA_DATA_DIR: dir, TINA_HTTP_PORT: '0' });
    const daemon = new TinaDaemon(cfg, {
      harnesses: new Map<HarnessId, HarnessAdapter>([['mock', adapter]]),
    });

    await daemon.start();

    const session = daemon.services.store.createSession({
      botId: TINA_SYSTEM_BOT_ID,
      kind: 'bot_main',
      title: 'Shutdown Test Session',
      harnessId: 'mock',
      modelId: 'mock-child',
    });

    const item = daemon.services.controlPlane.createItem({
      title: 'Shutdown Wake Item',
    });

    // 1. Open live WebSocket client (keep-alive connection)
    const ws = new WebSocket(
      `${daemon.httpTransport.wsUrl}?token=${encodeURIComponent(daemon.authToken)}`,
    );
    const wsHello = await new Promise<Record<string, unknown>>((resolve, reject) => {
      ws.once('error', reject);
      ws.once('message', (data) => {
        resolve(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
      });
    });
    expect(wsHello['kind']).toBe('hello');
    expect(typeof wsHello['instanceId']).toBe('string');
    expect(typeof wsHello['startedAt']).toBe('string');

    // 2. Open live SSE stream (keep-alive HTTP response)
    const sseAbort = new AbortController();
    const sseRes = await fetch(
      `${daemon.httpTransport.baseUrl}/events?token=${encodeURIComponent(daemon.authToken)}`,
      { signal: sseAbort.signal },
    );
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('x-tina-instance-id')).toBe(daemon.services.instanceId);
    const sseReader = sseRes.body?.getReader();
    const firstChunk = await sseReader?.read();
    const sseText = new TextDecoder().decode(firstChunk?.value);
    expect(sseText).toContain('event: daemon.hello');
    expect(sseText).toContain(daemon.services.instanceId);

    // 3. Open live Unix Socket subscription
    const unixClient = net.createConnection(cfg.socketPath);
    await new Promise<void>((resolve, reject) => {
      unixClient.once('connect', () => resolve());
      unixClient.once('error', reject);
    });
    unixClient.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'events.subscribe', params: {} })}\n`,
    );

    // 4. Launch an active session turn, queue a second turn, and trigger a silent Tina item wake
    const turnPromise = daemon.services.controlPlane
      .sendMessage({
        sessionId: session.id,
        prompt: 'run long task',
      })
      .catch(() => undefined);

    // Wait for first detached child process to spawn
    const deadline = Date.now() + 3000;
    while (adapter.spawnedPids.length < 1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(adapter.spawnedPids.length).toBeGreaterThanOrEqual(1);

    // Queue a pending follow-up message on the busy session
    const queuedRes = await daemon.services.controlPlane.sendMessage({
      sessionId: session.id,
      prompt: 'queued message that must be cleared on shutdown',
      deliveryMode: 'queue',
    });
    expect(queuedRes.queued).toBe(true);

    // Trigger a silent Tina item wake (spawns second detached child process)
    await daemon.services.controlPlane.commentOnItem({
      itemId: item.id,
      content: 'please inspect this while daemon stops',
    });
    const wakeDeadline = Date.now() + 3000;
    while (adapter.spawnedPids.length < 2 && Date.now() < wakeDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(adapter.spawnedPids.length).toBe(2);
    for (const pid of adapter.spawnedPids) {
      expect(isPidAlive(pid)).toBe(true);
    }

    // 5. Stop daemon while WS, SSE, Unix socket, active session run, and silent item wake are ALL live
    const stopStart = Date.now();
    await daemon.stop();
    const stopElapsedMs = Date.now() - stopStart;

    await turnPromise;
    sseAbort.abort();
    ws.terminate();
    unixClient.destroy();

    expect(stopElapsedMs).toBeLessThan(4000);
    // Zero orphan child processes
    for (const pid of adapter.spawnedPids) {
      expect(isPidAlive(pid)).toBe(false);
    }
  });

  it('P1 #11: /health exposes unique instanceId and startedAt per daemon start without leaking authToken', async () => {
    const dir1 = await makeTempDir();
    const dir2 = await makeTempDir();
    const d1 = new TinaDaemon(loadDaemonConfig({ TINA_DATA_DIR: dir1, TINA_HTTP_PORT: '0' }));
    const d2 = new TinaDaemon(loadDaemonConfig({ TINA_DATA_DIR: dir2, TINA_HTTP_PORT: '0' }));

    await d1.start();
    await d2.start();
    try {
      const r1 = await fetch(`${d1.httpTransport.baseUrl}/health`);
      const r2 = await fetch(`${d2.httpTransport.baseUrl}/health`);
      const b1 = (await r1.json()) as Record<string, unknown>;
      const b2 = (await r2.json()) as Record<string, unknown>;

      expect(b1['ok']).toBe(true);
      expect(typeof b1['instanceId']).toBe('string');
      expect(typeof b1['startedAt']).toBe('string');
      expect(b1['authToken']).toBeUndefined();
      expect(b2['authToken']).toBeUndefined();
      expect(b1['instanceId']).not.toBe(b2['instanceId']);
    } finally {
      await Promise.all([d1.stop(), d2.stop()]);
    }
  });
});
