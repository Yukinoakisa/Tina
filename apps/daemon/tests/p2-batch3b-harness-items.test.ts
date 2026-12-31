import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildTinaSystemPrompt,
  TINA_SYSTEM_BOT_ID,
  type HarnessDescriptor,
  type Item,
  type JsonRpcResponse,
  type Session,
} from '@tina/core';
import { loadDaemonConfig } from '../src/config.js';
import { createDefaultHarnessAdapters } from '../src/harness/adapters.js';
import { TinaDaemon } from '../src/server.js';
import { filterVisibleHarnesses } from '../src/services/control-plane.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'tina-p2-3b-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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
    body: JSON.stringify({ jsonrpc: '2.0', id: 'p2-3b', method, params }),
  });
  return (await res.json()) as JsonRpcResponse<R>;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('P2 Batch 3B: harness availability guard, mock hiding (B1), item title validation, and Tina prompt threshold', () => {
  it('[P2 #24] rejects switching or updating a session to an uninstalled harness while allowing installed ones', async () => {
    const root = await makeTempDir();
    const fakeBinDir = path.join(root, 'empty-bin');
    await fs.mkdir(fakeBinDir, { recursive: true });

    const scanOptions = {
      searchPaths: [fakeBinDir],
      fallbackBinaryPaths: {},
    };
    const cfg = loadDaemonConfig({
      TINA_DATA_DIR: path.join(root, 'data'),
      TINA_HTTP_PORT: '0',
    });
    const daemon = new TinaDaemon(cfg, {
      harnesses: createDefaultHarnessAdapters(scanOptions),
      scanOptions,
    });
    await daemon.start();

    try {
      const created = await rpc<{ session: Session }>(
        daemon.httpTransport.baseUrl,
        daemon.authToken,
        'sessions.create',
        {
          botId: TINA_SYSTEM_BOT_ID,
          kind: 'bot_main',
          title: 'Harness Guard Session',
          harnessId: 'mock',
        },
      );
      expect('result' in created).toBe(true);
      const sessionId = 'result' in created ? created.result.session.id : '';

      // Switching to uninstalled claude must fail with VALIDATION_ERROR
      const switchRes = await rpc(
        daemon.httpTransport.baseUrl,
        daemon.authToken,
        'sessions.switchHarness',
        { sessionId, harnessId: 'claude' },
      );
      expect('error' in switchRes).toBe(true);
      if ('error' in switchRes) {
        expect(switchRes.error.message).toMatch(/not installed|unavailable/i);
      }

      // Updating session harnessId to uninstalled codex must also fail
      const updateRes = await rpc(
        daemon.httpTransport.baseUrl,
        daemon.authToken,
        'sessions.update',
        { sessionId, harnessId: 'codex' },
      );
      expect('error' in updateRes).toBe(true);
      if ('error' in updateRes) {
        expect(updateRes.error.message).toMatch(/not installed|unavailable/i);
      }

      // Mock adapter remains available and allowed
      const switchMock = await rpc<{ session: Session }>(
        daemon.httpTransport.baseUrl,
        daemon.authToken,
        'sessions.switchHarness',
        { sessionId, harnessId: 'mock' },
      );
      expect('result' in switchMock).toBe(true);
    } finally {
      await daemon.stop();
    }
  });

  it('[P2 #27] rejects empty or whitespace-only titles on items.create and trims valid titles', async () => {
    const root = await makeTempDir();
    const cfg = loadDaemonConfig({
      TINA_DATA_DIR: path.join(root, 'data'),
      TINA_HTTP_PORT: '0',
    });
    const daemon = new TinaDaemon(cfg);
    await daemon.start();

    try {
      const emptyRes = await rpc<{ item: Item }>(
        daemon.httpTransport.baseUrl,
        daemon.authToken,
        'items.create',
        { title: '' },
      );
      expect('error' in emptyRes).toBe(true);

      const wsRes = await rpc<{ item: Item }>(
        daemon.httpTransport.baseUrl,
        daemon.authToken,
        'items.create',
        { title: '   \n\t  ' },
      );
      expect('error' in wsRes).toBe(true);

      const okRes = await rpc<{ item: Item }>(
        daemon.httpTransport.baseUrl,
        daemon.authToken,
        'items.create',
        { title: '  修复构建脚本  ' },
      );
      expect('result' in okRes).toBe(true);
      if ('result' in okRes) {
        expect(okRes.result.item.title).toBe('修复构建脚本');
      }
    } finally {
      await daemon.stop();
    }
  });

  it('[B1] hides mock harness in production when >= 1 real engine is available, and exposes mock when 0 real engines or TINA_ENABLE_MOCK=1', () => {
    const makeDesc = (id: HarnessDescriptor['id'], available: boolean): HarnessDescriptor => ({
      id,
      name: id,
      binaryPath: available ? `/bin/${id}` : null,
      version: available ? '1.0.0' : null,
      available,
      capabilities: {
        nativeResume: true,
        hotModelSwitch: true,
        streaming: true,
        thinkingLevels: [],
        structuredEvents: true,
        worktreeAware: true,
      },
      models: [],
      scannedAt: new Date().toISOString(),
    });

    const withReal = [makeDesc('agy', true), makeDesc('claude', false), makeDesc('mock', true)];
    const noReal = [makeDesc('agy', false), makeDesc('claude', false), makeDesc('mock', true)];

    // Production env with >= 1 real engine -> mock hidden
    expect(filterVisibleHarnesses(withReal, {}).map((h) => h.id)).toEqual(['agy', 'claude']);

    // Production env with 0 real engines -> mock kept as fallback
    expect(filterVisibleHarnesses(noReal, {}).map((h) => h.id)).toEqual([
      'agy',
      'claude',
      'mock',
    ]);

    // Explicit opt-in TINA_ENABLE_MOCK=1 -> mock exposed even with real engines
    expect(
      filterVisibleHarnesses(withReal, { TINA_ENABLE_MOCK: '1' }).map((h) => h.id),
    ).toEqual(['agy', 'claude', 'mock']);
  });

  it('includes explicit Item creation threshold rules in Tina coordinator system prompt', () => {
    const prompt = buildTinaSystemPrompt();
    expect(prompt).toContain('Item Creation Threshold');
    expect(prompt).toContain('Do NOT create an Item');
    expect(prompt).toContain('Create an Item (`items.create`) ONLY when');
  });
});
