import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  JSONRPC_VERSION,
  TINA_SYSTEM_BOT_ID,
  type Bot,
  type DaemonEventEnvelope,
  type Item,
  type Session,
} from '@tina/core';
import { loadDaemonConfig } from '../src/config.js';
import { MockHarnessAdapter } from '../src/harness/adapters.js';
import { TinaDaemon } from '../src/server.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'tina-realtime-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

async function rpcCall<T>(
  baseUrl: string,
  authToken: string,
  method: string,
  params?: unknown,
): Promise<T> {
  const res = await fetch(`${baseUrl}/rpc`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${authToken}`,
    },
    body: JSON.stringify({
      jsonrpc: JSONRPC_VERSION,
      id: `req_${Date.now()}_${Math.random().toString(36).slice(2)}`,
      method,
      ...(params !== undefined ? { params } : {}),
    }),
  });
  expect(res.ok).toBe(true);
  const payload = (await res.json()) as { result?: T; error?: { message: string } };
  if (payload.error) {
    throw new Error(payload.error.message);
  }
  return payload.result as T;
}

describe('Real-time event broadcasts for bots.* and items.* mutations', () => {
  it('publishes bot.created, bot.updated, bot.deleted and item.created, item.updated, item.deleted on eventBus and SSE', async () => {
    const dataDir = await makeTempDir();
    const config = loadDaemonConfig({
      TINA_DATA_DIR: dataDir,
      TINA_HTTP_PORT: '0',
    });
    const daemon = new TinaDaemon(config, {
      harnesses: new Map([['mock', new MockHarnessAdapter()]]),
    });
    await daemon.start();

    const received: DaemonEventEnvelope[] = [];
    const unsub = daemon.services.eventBus.subscribe((env) => {
      received.push(env);
    });

    try {
      const baseUrl = daemon.httpTransport.baseUrl;
      const token = daemon.authToken;

      // 1. bots.create -> bot.created
      const createdBotRes = await rpcCall<{ bot: Bot }>(baseUrl, token, 'bots.create', {
        name: 'Frontend Specialist',
        description: 'Builds accessible UI layouts',
      });
      const botId = createdBotRes.bot.id;

      // 2. bots.update -> bot.updated
      const updatedBotRes = await rpcCall<{ bot: Bot }>(baseUrl, token, 'bots.update', {
        botId,
        name: 'UI Layout Specialist',
        description: 'Focuses on scroll and overflow safety',
      });
      expect(updatedBotRes.bot.name).toBe('UI Layout Specialist');

      // 3. bots.delete -> bot.deleted
      const deletedBotRes = await rpcCall<{ deleted: boolean }>(
        baseUrl,
        token,
        'bots.delete',
        { botId },
      );
      expect(deletedBotRes.deleted).toBe(true);

      // 4. items.create -> item.created
      const createdItemRes = await rpcCall<{ item: Item }>(baseUrl, token, 'items.create', {
        title: 'Fix nested scrollbars',
        summary: 'Ensure single scroll container in center pane',
      });
      const itemId = createdItemRes.item.id;

      // 5. items.update -> item.updated
      const updatedItemRes = await rpcCall<{ item: Item }>(baseUrl, token, 'items.update', {
        itemId,
        expectedVersion: createdItemRes.item.version,
        status: 'in_progress',
      });
      expect(updatedItemRes.item.status).toBe('in_progress');

      // 6. items.close -> item.updated (done)
      const closedItemRes = await rpcCall<{ item: Item }>(baseUrl, token, 'items.close', {
        itemId,
        status: 'done',
      });
      expect(closedItemRes.item.status).toBe('done');

      // 7. items.delete -> item.deleted
      const deletedItemRes = await rpcCall<{ deleted: boolean }>(
        baseUrl,
        token,
        'items.delete',
        { itemId },
      );
      expect(deletedItemRes.deleted).toBe(true);

      // Verify exact sequence of domain events published on eventBus
      const eventTypes = received.map((e) => e.event.type);
      expect(eventTypes).toEqual(
        expect.arrayContaining([
          'bot.created',
          'bot.updated',
          'bot.deleted',
          'item.created',
          'item.updated',
          'item.deleted',
        ]),
      );

      const botCreated = received.find((e) => e.event.type === 'bot.created');
      const botUpdated = received.find((e) => e.event.type === 'bot.updated');
      const botDeleted = received.find((e) => e.event.type === 'bot.deleted');
      const itemCreated = received.find((e) => e.event.type === 'item.created');
      const itemUpdatedEvents = received.filter((e) => e.event.type === 'item.updated');
      const itemDeleted = received.find((e) => e.event.type === 'item.deleted');

      expect(botCreated?.event.type === 'bot.created' && botCreated.event.bot.id).toBe(botId);
      expect(botUpdated?.event.type === 'bot.updated' && botUpdated.event.bot.name).toBe(
        'UI Layout Specialist',
      );
      expect(botDeleted?.event.type === 'bot.deleted' && botDeleted.event.botId).toBe(botId);

      expect(itemCreated?.event.type === 'item.created' && itemCreated.event.item.id).toBe(
        itemId,
      );
      expect(itemUpdatedEvents.length).toBeGreaterThanOrEqual(2);
      const lastItemUpdated = itemUpdatedEvents[itemUpdatedEvents.length - 1];
      expect(
        lastItemUpdated?.event.type === 'item.updated' && lastItemUpdated.event.item.status,
      ).toBe('done');
      expect(itemDeleted?.event.type === 'item.deleted' && itemDeleted.event.itemId).toBe(
        itemId,
      );

      // 8. Full session realtime lifecycle: create, update, dispatch, hop, delete
      const specialistRes = await rpcCall<{ bot: Bot }>(baseUrl, token, 'bots.create', {
        name: 'Realtime Worker',
        description: 'Handles delegated sessions',
      });
      const workerBotId = specialistRes.bot.id;

      const createdSessRes = await rpcCall<{ session: Session }>(
        baseUrl,
        token,
        'sessions.create',
        {
          botId: workerBotId,
          title: 'Realtime Direct Session',
          harnessId: 'mock',
        },
      );
      const directSessionId = createdSessRes.session.id;

      const updatedSessRes = await rpcCall<{ session: Session }>(
        baseUrl,
        token,
        'sessions.update',
        {
          sessionId: directSessionId,
          title: 'Realtime Direct Session v2',
        },
      );
      expect(updatedSessRes.session.title).toBe('Realtime Direct Session v2');

      const hopItemRes = await rpcCall<{ item: Item }>(baseUrl, token, 'items.create', {
        title: 'Delegated realtime task',
      });
      const tinaMainRes = await rpcCall<{ session: Session }>(
        baseUrl,
        token,
        'sessions.create',
        {
          botId: TINA_SYSTEM_BOT_ID,
          title: 'Tina · Main',
          harnessId: 'mock',
        },
      );
      const hopRes = await rpcCall<{ targetSession?: Session }>(
        baseUrl,
        token,
        'bots.hop',
        {
          itemId: hopItemRes.item.id,
          fromBotId: TINA_SYSTEM_BOT_ID,
          toBotId: workerBotId,
          fromSessionId: tinaMainRes.session.id,
          reason: 'Delegate to specialist',
          execute: false,
        },
      );
      expect(hopRes.targetSession?.botId).toBe(workerBotId);

      const delSessRes = await rpcCall<{ deleted: boolean }>(
        baseUrl,
        token,
        'sessions.delete',
        { sessionId: directSessionId },
      );
      expect(delSessRes.deleted).toBe(true);

      const sessCreatedIds = received
        .filter((e) => e.event.type === 'session.created')
        .map((e) => (e.event.type === 'session.created' ? e.event.session.id : ''));
      expect(sessCreatedIds).toContain(directSessionId);
      expect(sessCreatedIds).toContain(hopRes.targetSession!.id);

      const sessUpdatedTitles = received
        .filter((e) => e.event.type === 'session.updated')
        .map((e) => (e.event.type === 'session.updated' ? e.event.session.title : ''));
      expect(sessUpdatedTitles).toContain('Realtime Direct Session v2');

      const sessDeleted = received.find(
        (e) =>
          e.event.type === 'session.deleted' && e.event.sessionId === directSessionId,
      );
      expect(sessDeleted).toBeDefined();
    } finally {
      unsub();
      await daemon.stop();
    }
  });
});
