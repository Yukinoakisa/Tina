import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  JsonRpcErrorCode,
  TINA_SYSTEM_BOT_ID,
  type DaemonEventEnvelope,
  type HarnessAdapter,
  type HarnessId,
  type JsonRpcResponse,
} from '@tina/core';
import { loadDaemonConfig } from '../src/config.js';
import { MockHarnessAdapter } from '../src/harness/adapters.js';
import { TinaDaemon } from '../src/server.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tina-m2-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

let activeAuthToken = '';

async function rpc<R = unknown>(
  baseUrl: string,
  method: string,
  params?: unknown,
): Promise<JsonRpcResponse<R>> {
  const res = await fetch(`${baseUrl}/rpc`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${activeAuthToken}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'm2-rpc', method, params }),
  });
  return (await res.json()) as JsonRpcResponse<R>;
}

describe('M2 daemon capabilities: main<->item sync, preview RPCs, health & runtime metadata', () => {
  it('supports TINA_DATA_DIR, writes 0600 runtime daemon.json with authToken, serves minimal /health and strict loopback CORS', async () => {
    const dir = await makeTempDir();
    const cfg = loadDaemonConfig({
      TINA_DATA_DIR: dir,
      TINA_HTTP_PORT: '0',
    });
    expect(cfg.dataDir).toBe(path.resolve(dir));

    const daemon = new TinaDaemon(cfg);
    await daemon.start();
    activeAuthToken = daemon.authToken;

    try {
      const healthRes = await fetch(`${daemon.httpTransport.baseUrl}/health`, {
        headers: { origin: 'http://127.0.0.1:5173' },
      });
      expect(healthRes.status).toBe(200);
      expect(healthRes.headers.get('access-control-allow-origin')).toBe(
        'http://127.0.0.1:5173',
      );
      const health = (await healthRes.json()) as Record<string, unknown>;
      expect(health['ok']).toBe(true);
      expect(health['service']).toBe('tina-daemon');
      expect(health['version']).toBe('0.1.0');
      expect(health['authToken']).toBeUndefined();

      const optionsRes = await fetch(`${daemon.httpTransport.baseUrl}/rpc`, {
        method: 'OPTIONS',
        headers: { origin: 'http://localhost:5173' },
      });
      expect(optionsRes.status).toBe(204);
      expect(optionsRes.headers.get('access-control-allow-origin')).toBe(
        'http://localhost:5173',
      );

      const runtimeRaw = await fs.readFile(cfg.runtimeInfoPath, 'utf8');
      const runtimeMeta = JSON.parse(runtimeRaw) as {
        pid: number;
        httpUrl: string;
        authToken: string;
      };
      expect(runtimeMeta.pid).toBe(process.pid);
      expect(runtimeMeta.httpUrl).toBe(daemon.httpTransport.baseUrl);
      expect(runtimeMeta.authToken).toBe(daemon.authToken);
      if (process.platform !== 'win32') {
        const stat = await fs.stat(cfg.runtimeInfoPath);
        expect(stat.mode & 0o777).toBe(0o600);
      }
    } finally {
      await daemon.stop();
    }

    await expect(fs.access(cfg.runtimeInfoPath)).rejects.toThrow();
  });

  it('syncs main-session messages linked to an Item into the Item primary session and emits item.message_synced', async () => {
    const dir = await makeTempDir();
    const cfg = loadDaemonConfig({ TINA_DATA_DIR: dir, TINA_HTTP_PORT: '0' });
    const harnesses = new Map<HarnessId, HarnessAdapter>([
      ['mock', new MockHarnessAdapter({ id: 'mock' })],
    ]);
    const daemon = new TinaDaemon(cfg, { harnesses });
    await daemon.start();
    activeAuthToken = daemon.authToken;

    const events: DaemonEventEnvelope[] = [];
    const unsub = daemon.services.eventBus.subscribe((env) => events.push(env));

    try {
      const itemRes = await rpc<{ item: { id: string } }>(
        daemon.httpTransport.baseUrl,
        'items.create',
        { title: 'Sync main chat into Item thread' },
      );
      expect('result' in itemRes).toBe(true);
      const itemId = 'result' in itemRes ? itemRes.result.item.id : '';

      const mainSessionRes = await rpc<{ session: { id: string } }>(
        daemon.httpTransport.baseUrl,
        'sessions.create',
        {
          botId: TINA_SYSTEM_BOT_ID,
          kind: 'bot_main',
          title: 'Tina · Main',
          harnessId: 'mock',
          modelId: 'mock-fast',
        },
      );
      expect('result' in mainSessionRes).toBe(true);
      const mainSessionId =
        'result' in mainSessionRes ? mainSessionRes.result.session.id : '';

      // 1. Explicit linkedItemId sync
      const send1 = await rpc<{
        syncedItemId: string | null;
        syncedSessionId: string | null;
      }>(daemon.httpTransport.baseUrl, 'sessions.send', {
        sessionId: mainSessionId,
        prompt: 'Please check the migration plan',
        linkedItemId: itemId,
      });
      expect('result' in send1).toBe(true);
      const syncedSessionId =
        'result' in send1 ? send1.result.syncedSessionId : null;
      expect('result' in send1 && send1.result.syncedItemId).toBe(itemId);
      expect(syncedSessionId).toBeTruthy();

      // 2. Inline #item_id mention sync
      const send2 = await rpc<{ syncedItemId: string | null }>(
        daemon.httpTransport.baseUrl,
        'sessions.send',
        {
          sessionId: mainSessionId,
          prompt: `Follow up on #${itemId} with rollback steps`,
        },
      );
      expect('result' in send2 && send2.result.syncedItemId).toBe(itemId);

      // Verify Item primary session transcript contains both synced user & assistant turns
      const itemHistory = await rpc<{
        activeTurns: Array<{ role: string; content: string; sourceSessionId?: string }>;
      }>(daemon.httpTransport.baseUrl, 'sessions.history', {
        sessionId: syncedSessionId!,
      });
      expect('result' in itemHistory).toBe(true);
      if ('result' in itemHistory) {
        expect(itemHistory.result.activeTurns.length).toBe(4);
        expect(itemHistory.result.activeTurns[0]?.content).toContain(
          'Please check the migration plan',
        );
        expect(itemHistory.result.activeTurns[0]?.sourceSessionId).toBe(mainSessionId);
        expect(itemHistory.result.activeTurns[2]?.content).toContain('rollback steps');
      }

      expect(events.some((e) => e.event.type === 'item.message_synced')).toBe(true);
    } finally {
      unsub();
      await daemon.stop();
    }
  });

  it('serves safe read-only preview.readFile and preview.readDiff RPCs and blocks path traversal', async () => {
    const dir = await makeTempDir();
    const repoDir = path.join(dir, 'repo');
    const plainDir = path.join(dir, 'plain');
    await fs.mkdir(repoDir, { recursive: true });
    await fs.mkdir(plainDir, { recursive: true });

    await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    await fs.writeFile(path.join(repoDir, 'README.md'), '# Sample\n\nline 1\n', 'utf8');
    await execFileAsync('git', ['add', '.'], { cwd: repoDir });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoDir });

    await fs.writeFile(
      path.join(repoDir, 'README.md'),
      '# Sample\n\nline 1\nline 2 added\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(repoDir, 'dot.png'),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );

    const cfg = loadDaemonConfig({ TINA_DATA_DIR: dir, TINA_HTTP_PORT: '0' });
    const daemon = new TinaDaemon(cfg);
    await daemon.start();
    activeAuthToken = daemon.authToken;

    try {
      // Register repoDir as a project so it enters the server-side preview whitelist
      daemon.services.store.createProject({ name: 'Sample Repo', rootPath: repoDir });

      // Markdown file preview
      const mdRes = await rpc<{
        language: string | null;
        isBinary: boolean;
        content: string | null;
      }>(daemon.httpTransport.baseUrl, 'preview.readFile', {
        path: 'README.md',
        baseDir: repoDir,
      });
      expect('result' in mdRes).toBe(true);
      if ('result' in mdRes) {
        expect(mdRes.result.language).toBe('markdown');
        expect(mdRes.result.isBinary).toBe(false);
        expect(mdRes.result.content).toContain('line 2 added');
      }

      // Binary image preview
      const imgRes = await rpc<{ isBinary: boolean; mimeType: string; base64?: string }>(
        daemon.httpTransport.baseUrl,
        'preview.readFile',
        { path: 'dot.png', baseDir: repoDir },
      );
      expect('result' in imgRes).toBe(true);
      if ('result' in imgRes) {
        expect(imgRes.result.isBinary).toBe(true);
        expect(imgRes.result.mimeType).toBe('image/png');
        expect(imgRes.result.base64).toBeTruthy();
      }

      // Traversal outside baseDir is forbidden
      const escapeRes = await rpc(daemon.httpTransport.baseUrl, 'preview.readFile', {
        path: '../outside.txt',
        baseDir: repoDir,
      });
      expect('error' in escapeRes).toBe(true);
      if ('error' in escapeRes) {
        expect(escapeRes.error.code).toBe(JsonRpcErrorCode.FORBIDDEN);
      }

      // Real Git working tree diff
      const diffRes = await rpc<{
        isGitRepo: boolean;
        branchName: string | null;
        totalAdditions: number;
        files: Array<{ path: string; patch: string }>;
      }>(daemon.httpTransport.baseUrl, 'preview.readDiff', {
        worktreePath: repoDir,
      });
      expect('result' in diffRes).toBe(true);
      if ('result' in diffRes) {
        expect(diffRes.result.isGitRepo).toBe(true);
        expect(diffRes.result.branchName).toBe('main');
        expect(diffRes.result.totalAdditions).toBe(1);
        expect(diffRes.result.files[0]?.path).toBe('README.md');
        expect(diffRes.result.files[0]?.patch).toContain('+line 2 added');
      }

      // Non-Git directory degrades cleanly
      const nonGitRes = await rpc<{ isGitRepo: boolean; files: unknown[] }>(
        daemon.httpTransport.baseUrl,
        'preview.readDiff',
        { worktreePath: plainDir },
      );
      expect('result' in nonGitRes).toBe(true);
      if ('result' in nonGitRes) {
        expect(nonGitRes.result.isGitRepo).toBe(false);
        expect(nonGitRes.result.files).toEqual([]);
      }
    } finally {
      await daemon.stop();
    }
  });
});
