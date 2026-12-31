import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Channel, FilterRule, JsonRpcResponse } from '@tina/core';
import { loadDaemonConfig } from '../src/config.js';
import { TinaDaemon } from '../src/server.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'tina-p2-3c-'): Promise<string> {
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
    body: JSON.stringify({ jsonrpc: '2.0', id: 'p2-3c', method, params }),
  });
  return (await res.json()) as JsonRpcResponse<R>;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('P2 Batch 3C: webhook channel live status and filter rule validation', () => {
  it('[P2 #29] reports enabled local webhook channels as connected and disabled ones as disconnected', async () => {
    const root = await makeTempDir();
    const daemon = new TinaDaemon(
      loadDaemonConfig({ TINA_DATA_DIR: path.join(root, 'data'), TINA_HTTP_PORT: '0' }),
    );
    await daemon.start();

    try {
      const created = await rpc<{ channel: Channel }>(
        daemon.httpTransport.baseUrl,
        daemon.authToken,
        'channels.create',
        {
          name: '本地告警 Webhook',
          type: 'webhook',
          enabled: true,
        },
      );
      expect('result' in created).toBe(true);
      const ch = 'result' in created ? created.result.channel : null;
      expect(ch?.status).toBe('connected');

      // Disabling switches status to disconnected
      const disabled = await rpc<{ channel: Channel }>(
        daemon.httpTransport.baseUrl,
        daemon.authToken,
        'channels.update',
        {
          channelId: ch!.id,
          enabled: false,
        },
      );
      expect('result' in disabled).toBe(true);
      if ('result' in disabled) {
        expect(disabled.result.channel.status).toBe('disconnected');
      }

      // Re-enabling restores connected
      const reenabled = await rpc<{ channel: Channel }>(
        daemon.httpTransport.baseUrl,
        daemon.authToken,
        'channels.update',
        {
          channelId: ch!.id,
          enabled: true,
        },
      );
      expect('result' in reenabled).toBe(true);
      if ('result' in reenabled) {
        expect(reenabled.result.channel.status).toBe('connected');
      }
    } finally {
      await daemon.stop();
    }
  });

  it('[P2 #29] rejects empty filter rule pattern and exact duplicate rules under the same channel', async () => {
    const root = await makeTempDir();
    const daemon = new TinaDaemon(
      loadDaemonConfig({ TINA_DATA_DIR: path.join(root, 'data'), TINA_HTTP_PORT: '0' }),
    );
    await daemon.start();

    try {
      const ch1Res = await rpc<{ channel: Channel }>(
        daemon.httpTransport.baseUrl,
        daemon.authToken,
        'channels.create',
        { name: '渠道 A', type: 'webhook', enabled: true },
      );
      const ch2Res = await rpc<{ channel: Channel }>(
        daemon.httpTransport.baseUrl,
        daemon.authToken,
        'channels.create',
        { name: '渠道 B', type: 'webhook', enabled: true },
      );
      const ch1Id = 'result' in ch1Res ? ch1Res.result.channel.id : '';
      const ch2Id = 'result' in ch2Res ? ch2Res.result.channel.id : '';

      // Empty pattern rejected
      const emptyPattern = await rpc<{ filterRule: FilterRule }>(
        daemon.httpTransport.baseUrl,
        daemon.authToken,
        'filterRules.create',
        {
          channelId: ch1Id,
          name: '空规则',
          matchPattern: '   ',
          action: 'drop',
        },
      );
      expect('error' in emptyPattern).toBe(true);
      if ('error' in emptyPattern) {
        expect(emptyPattern.error.message).toContain('不能为空');
      }

      // First valid rule succeeds
      const firstRule = await rpc<{ filterRule: FilterRule }>(
        daemon.httpTransport.baseUrl,
        daemon.authToken,
        'filterRules.create',
        {
          channelId: ch1Id,
          name: '屏蔽刷屏',
          matchPattern: '^ping$',
          action: 'drop',
        },
      );
      expect('result' in firstRule).toBe(true);

      // Exact duplicate under same channel rejected
      const duplicateRule = await rpc<{ filterRule: FilterRule }>(
        daemon.httpTransport.baseUrl,
        daemon.authToken,
        'filterRules.create',
        {
          channelId: ch1Id,
          name: '重复规则',
          matchPattern: '^ping$',
          action: 'drop',
        },
      );
      expect('error' in duplicateRule).toBe(true);
      if ('error' in duplicateRule) {
        expect(duplicateRule.error.message).toContain('完全相同');
      }

      // Same pattern on a DIFFERENT channel is allowed
      const otherChannelRule = await rpc<{ filterRule: FilterRule }>(
        daemon.httpTransport.baseUrl,
        daemon.authToken,
        'filterRules.create',
        {
          channelId: ch2Id,
          name: '渠道 B 屏蔽刷屏',
          matchPattern: '^ping$',
          action: 'drop',
        },
      );
      expect('result' in otherChannelRule).toBe(true);
    } finally {
      await daemon.stop();
    }
  });
});
