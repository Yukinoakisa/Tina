import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  TINA_SYSTEM_BOT_ID,
  type JsonRpcResponse,
  type PreviewDiffResult,
  type Session,
} from '@tina/core';
import { loadDaemonConfig } from '../src/config.js';
import { TinaDaemon } from '../src/server.js';
import { readPreviewDiff } from '../src/services/preview.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix = 'tina-p2-3a-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initTempGitRepo(repoDir: string): Promise<string> {
  await fs.mkdir(repoDir, { recursive: true });
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  await fs.writeFile(path.join(repoDir, 'index.ts'), 'export const ok = true;\n', 'utf8');
  await execFileAsync('git', ['add', '.'], { cwd: repoDir });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoDir });
  const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: repoDir });
  return stdout.trim();
}

async function rpc<R = unknown>(
  baseUrl: string,
  authToken: string,
  method: string,
  params?: unknown,
): Promise<JsonRpcResponse<R>> {
  const res = await fetch(`${baseUrl}/rpc`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${authToken}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'p2-3a', method, params }),
  });
  return (await res.json()) as JsonRpcResponse<R>;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('P2 Batch 3A: sessions.update validation and preview.readDiff commitSha errors', () => {
  it('rejects empty or whitespace-only session titles and trims valid renames', async () => {
    const root = await makeTempDir();
    const cfg = loadDaemonConfig({
      TINA_DATA_DIR: path.join(root, 'data'),
      TINA_HTTP_PORT: '0',
    });
    const daemon = new TinaDaemon(cfg);
    await daemon.start();

    try {
      const created = await rpc<{ session: Session }>(
        daemon.httpTransport.baseUrl,
        daemon.authToken,
        'sessions.create',
        {
          botId: TINA_SYSTEM_BOT_ID,
          kind: 'bot_main',
          title: 'Initial Title',
        },
      );
      expect('result' in created).toBe(true);
      const sessionId = 'result' in created ? created.result.session.id : '';

      const emptyRes = await rpc<{ session: Session }>(
        daemon.httpTransport.baseUrl,
        daemon.authToken,
        'sessions.update',
        { sessionId, title: '' },
      );
      expect('error' in emptyRes).toBe(true);
      if ('error' in emptyRes) {
        expect(emptyRes.error.message).toMatch(/empty/i);
      }

      const spacesRes = await rpc<{ session: Session }>(
        daemon.httpTransport.baseUrl,
        daemon.authToken,
        'sessions.update',
        { sessionId, title: '   \t\n  ' },
      );
      expect('error' in spacesRes).toBe(true);

      const nullRes = await rpc<{ session: Session }>(
        daemon.httpTransport.baseUrl,
        daemon.authToken,
        'sessions.update',
        { sessionId, title: null },
      );
      expect('error' in nullRes).toBe(true);

      const renamed = await rpc<{ session: Session }>(
        daemon.httpTransport.baseUrl,
        daemon.authToken,
        'sessions.update',
        { sessionId, title: '  新会话标题  ' },
      );
      expect('result' in renamed).toBe(true);
      if ('result' in renamed) {
        expect(renamed.result.session.title).toBe('新会话标题');
      }
    } finally {
      await daemon.stop();
    }
  });

  it('returns NOT_FOUND when preview.readDiff receives a non-existent commitSha instead of swallowing it as clean', async () => {
    const root = await makeTempDir();
    const repoDir = path.join(root, 'repo');
    const headSha = await initTempGitRepo(repoDir);

    // Valid HEAD commit succeeds
    const validDiff = await readPreviewDiff({
      worktreePath: repoDir,
      commitSha: headSha.slice(0, 8),
    });
    expect(validDiff.isGitRepo).toBe(true);
    expect(validDiff.mode).toBe('commit');
    expect(validDiff.filesChanged).toBe(1);

    // Non-existent hex SHA throws NOT_FOUND (not empty clean diff)
    await expect(
      readPreviewDiff({
        worktreePath: repoDir,
        commitSha: 'deadbeef1234',
      }),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });

    // Also verify via RPC
    const cfg = loadDaemonConfig({
      TINA_DATA_DIR: path.join(root, 'data'),
      TINA_HTTP_PORT: '0',
    });
    const daemon = new TinaDaemon(cfg);
    await daemon.start();

    try {
      const proj = await rpc<{ project: { id: string } }>(
        daemon.httpTransport.baseUrl,
        daemon.authToken,
        'projects.create',
        { name: 'repo', rootPath: repoDir, defaultBranch: 'main' },
      );
      expect('result' in proj).toBe(true);

      const badDiffRes = await rpc<PreviewDiffResult>(
        daemon.httpTransport.baseUrl,
        daemon.authToken,
        'preview.readDiff',
        { worktreePath: repoDir, commitSha: '000000000000' },
      );
      expect('error' in badDiffRes).toBe(true);
      if ('error' in badDiffRes) {
        expect(badDiffRes.error.message).toMatch(/commit not found/i);
      }
    } finally {
      await daemon.stop();
    }
  });
});
