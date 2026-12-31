import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  TINA_SYSTEM_BOT_ID,
  type Channel,
  type DaemonEventEnvelope,
  type IngressAggregateStats,
  type IngressProcessResult,
  type Item,
  type JsonRpcResponse,
  type Session,
  type TriageResult,
} from '@tina/core';
import { loadDaemonConfig } from '../src/config.js';
import type {
  FeishuMessageReceiveEvent,
  FeishuWsClientFactory,
  FeishuWsClientHandlers,
} from '../src/ingress/feishu-ws-adapter.js';
import { TinaDaemon } from '../src/server.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tina-m4-ingress-'));
  tempDirs.push(dir);
  return dir;
}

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
    body: JSON.stringify({ jsonrpc: '2.0', id: 'm4-ingress', method, params }),
  });
  return (await res.json()) as JsonRpcResponse<R>;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('M4 Generic Message Proxy Gateway (Webhook, Feishu WS, Prefilter+Debounce, Triage)', () => {
  it('enforces Webhook secret auth (401/200), dedupes messageId, applies pre-filter rules, and coalesces rapid bursts via debounce', async () => {
    const dir = await makeTempDir();
    const cfg = loadDaemonConfig({ TINA_DATA_DIR: dir, TINA_HTTP_PORT: '0' });
    const daemon = new TinaDaemon(cfg);
    await daemon.start();
    activeAuthToken = daemon.authToken;

    try {
      // Create Webhook channel with secret, blocked chat, allowlist, keyword block, and 40ms test debounce
      const chRes = await rpc<{ channel: Channel }>(
        daemon.httpTransport.baseUrl,
        'channels.create',
        {
          name: 'CI & Ops Webhook',
          type: 'webhook',
          enabled: true,
          debounceMs: 40,
          configJson: JSON.stringify({
            secret: 'top-secret-token',
            debounceEnabled: true,
            allowMentionsBot: true,
            blockedConversations: ['spam-room'],
            allowedConversations: ['eng-alerts'],
            blockedKeywords: ['ignore-me'],
          }),
        },
      );
      expect('result' in chRes).toBe(true);
      const ch = 'result' in chRes ? chRes.result.channel : null;
      const webhookUrl = `${daemon.httpTransport.baseUrl}/ingress/webhook/${ch!.id}`;

      // 1. Missing/wrong token -> 401
      const unauthRes = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'Alert!', conversationId: 'eng-alerts' }),
      });
      expect(unauthRes.status).toBe(401);

      const wrongTokenRes = await fetch(webhookUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer wrong-token',
        },
        body: JSON.stringify({ text: 'Alert!', conversationId: 'eng-alerts' }),
      });
      expect(wrongTokenRes.status).toBe(401);

      // 2. Blacklisted conversation blocked (200 receipt with prefilter.action = blocked)
      const blockedChatRes = await fetch(webhookUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-tina-token': 'top-secret-token',
        },
        body: JSON.stringify({
          messageId: 'm_blocked_chat',
          conversationId: 'spam-room',
          senderId: 'u1',
          text: 'Need help',
          mentionsBot: true,
        }),
      });
      expect(blockedChatRes.status).toBe(200);
      const blockedChatBody = (await blockedChatRes.json()) as {
        prefilter: { action: string };
      };
      expect(blockedChatBody.prefilter.action).toBe('blocked');

      // 3. Conversation outside allowlist blocked unless @me force-allow
      const notAllowedRes = await fetch(webhookUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer top-secret-token',
        },
        body: JSON.stringify({
          messageId: 'm_not_allowlist',
          conversationId: 'random-room',
          senderId: 'u1',
          text: 'Please investigate database lock',
          mentionsBot: false,
          bypassDebounce: true,
        }),
      });
      const notAllowedBody = (await notAllowedRes.json()) as {
        prefilter: { action: string };
      };
      expect(notAllowedBody.prefilter.action).toBe('blocked');

      // Same conversation WITH mentionsBot: true -> @me force-allow passes!
      const mentionPassRes = await fetch(webhookUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer top-secret-token',
        },
        body: JSON.stringify({
          messageId: 'm_mention_pass',
          conversationId: 'random-room',
          senderId: 'u1',
          text: 'Please investigate database lock immediately',
          mentionsBot: true,
          bypassDebounce: true,
        }),
      });
      expect(mentionPassRes.status).toBe(200);
      const mentionPassBody = (await mentionPassRes.json()) as {
        prefilter: { action: string };
        triage: TriageResult;
      };
      expect(mentionPassBody.prefilter.action).toBe('passed');
      expect(mentionPassBody.triage.decision).toBe('NEW_ITEM');

      // 4. Duplicate messageId deduped
      const dupRes = await fetch(webhookUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer top-secret-token',
        },
        body: JSON.stringify({
          messageId: 'm_mention_pass',
          conversationId: 'random-room',
          senderId: 'u1',
          text: 'Please investigate database lock immediately',
          mentionsBot: true,
          bypassDebounce: true,
        }),
      });
      const dupBody = (await dupRes.json()) as { prefilter: { action: string } };
      expect(dupBody.prefilter.action).toBe('deduped');

      // 5. Blocked keyword drops message
      const kwBlockedRes = await fetch(webhookUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer top-secret-token',
        },
        body: JSON.stringify({
          messageId: 'm_kw_block',
          conversationId: 'eng-alerts',
          senderId: 'u2',
          text: 'This is ignore-me noise',
          mentionsBot: false,
          bypassDebounce: true,
        }),
      });
      const kwBody = (await kwBlockedRes.json()) as { prefilter: { action: string } };
      expect(kwBody.prefilter.action).toBe('blocked');

      // 6. Debounce coalescing: send 3 rapid burst messages from same sender & conversation
      for (const [idx, part] of ['Build failed on main', 'Error in auth.spec.ts', 'Please check logs'].entries()) {
        const burstRes = await fetch(webhookUrl, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer top-secret-token',
          },
          body: JSON.stringify({
            messageId: `m_burst_${idx}`,
            conversationId: 'eng-alerts',
            senderId: 'ci-bot',
            senderName: 'CI Runner',
            text: part,
            mentionsBot: false,
          }),
        });
        expect(burstRes.status).toBe(202);
      }

      // Wait for 40ms debounce window to flush
      await new Promise((r) => setTimeout(r, 140));

      const recentRes = await rpc<{ results: TriageResult[] }>(
        daemon.httpTransport.baseUrl,
        'ingress.recent',
        { channelId: ch!.id },
      );
      expect('result' in recentRes).toBe(true);
      const mergedResult =
        'result' in recentRes
          ? recentRes.result.results.find((r) => r.mergedCount === 3)
          : undefined;
      expect(mergedResult).toBeDefined();
      expect(mergedResult?.decision).toBe('NEW_ITEM');
      expect(mergedResult?.replyDraft).toBeTruthy();

      // Verify coalesced text was written cleanly into the Item's 3rd-pane primary session
      const histRes = await rpc<{ activeTurns: Array<{ content: string }> }>(
        daemon.httpTransport.baseUrl,
        'sessions.history',
        { sessionId: mergedResult!.sessionId! },
      );
      expect('result' in histRes).toBe(true);
      if ('result' in histRes) {
        const combined = histRes.result.activeTurns[0]?.content ?? '';
        expect(combined).toContain('Build failed on main');
        expect(combined).toContain('Error in auth.spec.ts');
        expect(combined).toContain('Please check logs');
        expect(combined).toContain('merged 3 messages');
      }

      // Verify exact ingress.stats counts
      const statsRes = await rpc<{ stats: IngressAggregateStats }>(
        daemon.httpTransport.baseUrl,
        'ingress.stats',
        { channelId: ch!.id },
      );
      expect('result' in statsRes).toBe(true);
      if ('result' in statsRes) {
        expect(statsRes.result.stats.blocked).toBe(3);
        expect(statsRes.result.stats.deduped).toBe(1);
        expect(statsRes.result.stats.merged).toBe(2);
        expect(statsRes.result.stats.passed).toBe(2);
        expect(statsRes.result.stats.createdItem).toBe(2);
      }
    } finally {
      await daemon.stop();
    }
  });

  it('connects official Feishu WS adapter with mock WSClient, routes IGNORE / UPDATE_ITEM / NEW_ITEM with replyDraft, and never creates a left-sidebar proxy session', async () => {
    const dir = await makeTempDir();
    const cfg = loadDaemonConfig({ TINA_DATA_DIR: dir, TINA_HTTP_PORT: '0' });

    let startedCount = 0;
    let stoppedCount = 0;
    let activeHandlers: FeishuWsClientHandlers | null = null;

    const mockFeishuFactory: FeishuWsClientFactory = () => ({
      async start(handlers) {
        startedCount += 1;
        activeHandlers = handlers;
        handlers.onStatusChange?.('connected', null);
      },
      async stop() {
        stoppedCount += 1;
        activeHandlers = null;
      },
    });

    const daemon = new TinaDaemon(cfg, { feishuClientFactory: mockFeishuFactory });
    await daemon.start();
    activeAuthToken = daemon.authToken;

    const events: DaemonEventEnvelope[] = [];
    const unsub = daemon.services.eventBus.subscribe((env) => events.push(env));

    try {
      // Seed an existing Item to verify UPDATE_ITEM routing
      const existingItemRes = await rpc<{ item: Item }>(
        daemon.httpTransport.baseUrl,
        'items.create',
        { title: 'Checkout payment timeout bug' },
      );
      const existingItem = 'result' in existingItemRes ? existingItemRes.result.item : null;

      // Create enabled official Feishu WS channel (0ms debounce for deterministic immediate triage)
      const chRes = await rpc<{ channel: Channel }>(
        daemon.httpTransport.baseUrl,
        'channels.create',
        {
          name: 'Feishu Team Bot',
          type: 'feishu_ws',
          enabled: true,
          debounceMs: 0,
          configJson: JSON.stringify({
            appId: 'cli_test_app',
            appSecret: 'test_secret_value',
            debounceEnabled: false,
          }),
        },
      );
      expect('result' in chRes).toBe(true);
      const feishuChannel = 'result' in chRes ? chRes.result.channel : null;
      expect(startedCount).toBe(1);
      expect(feishuChannel?.status).toBe('connected');
      expect(activeHandlers).not.toBeNull();

      // 1. Emit Feishu im.message.receive_v1 noise -> IGNORE
      const noiseEv: FeishuMessageReceiveEvent = {
        event_id: 'fev_1',
        sender: { sender_id: { open_id: 'ou_alice' } },
        message: {
          message_id: 'om_noise',
          chat_id: 'oc_group_1',
          chat_type: 'group',
          message_type: 'text',
          content: JSON.stringify({ text: '收到' }),
        },
      };
      await activeHandlers!.onMessageReceive(noiseEv);

      // 2. Emit Feishu event matching existing Item via #item_id -> UPDATE_ITEM
      const updateEv: FeishuMessageReceiveEvent = {
        event_id: 'fev_2',
        sender: { sender_id: { open_id: 'ou_bob' } },
        message: {
          message_id: 'om_update',
          chat_id: 'oc_group_1',
          chat_type: 'group',
          message_type: 'text',
          content: JSON.stringify({
            text: `@_user_1 Update on #${existingItem!.id}: reproduced in staging with 504`,
          }),
          mentions: [{ key: '@_user_1', name: 'Tina' }],
        },
      };
      await activeHandlers!.onMessageReceive(updateEv);

      // 3. Emit Feishu event for a brand-new task -> NEW_ITEM
      const newEv: FeishuMessageReceiveEvent = {
        event_id: 'fev_3',
        sender: { sender_id: { open_id: 'ou_carol' } },
        message: {
          message_id: 'om_new',
          chat_id: 'oc_group_2',
          chat_type: 'group',
          message_type: 'text',
          content: JSON.stringify({
            text: '@_user_1 Please add CSV export to the billing report',
          }),
          mentions: [{ key: '@_user_1', name: 'Tina' }],
        },
      };
      await activeHandlers!.onMessageReceive(newEv);

      // Verify all 3 triage decisions recorded with accurate stats
      const statsRes = await rpc<{ stats: IngressAggregateStats }>(
        daemon.httpTransport.baseUrl,
        'ingress.stats',
        { channelId: feishuChannel!.id },
      );
      expect('result' in statsRes).toBe(true);
      if ('result' in statsRes) {
        expect(statsRes.result.stats.ignored).toBe(1);
        expect(statsRes.result.stats.updatedItem).toBe(1);
        expect(statsRes.result.stats.createdItem).toBe(1);
      }

      const recentRes = await rpc<{ results: TriageResult[] }>(
        daemon.httpTransport.baseUrl,
        'ingress.recent',
        { channelId: feishuChannel!.id },
      );
      expect('result' in recentRes).toBe(true);
      if ('result' in recentRes) {
        const byMsg = new Map(recentRes.result.results.map((r) => [r.messageId, r]));
        expect(byMsg.get('om_noise')?.decision).toBe('IGNORE');
        expect(byMsg.get('om_noise')?.replyDraft).toBeNull();
        expect(byMsg.get('om_update')?.decision).toBe('UPDATE_ITEM');
        expect(byMsg.get('om_update')?.itemId).toBe(existingItem!.id);
        expect(byMsg.get('om_update')?.replyDraft).toContain(existingItem!.id);
        expect(byMsg.get('om_new')?.decision).toBe('NEW_ITEM');
        expect(byMsg.get('om_new')?.itemId).toBeTruthy();
        expect(byMsg.get('om_new')?.replyDraft).toContain('CSV export');
      }

      // STRICT INVARIANT: Left sidebar never receives any message-proxy session (`bot_main` or `direct`)
      const sessionsRes = await rpc<{ sessions: Session[] }>(
        daemon.httpTransport.baseUrl,
        'sessions.list',
      );
      expect('result' in sessionsRes).toBe(true);
      if ('result' in sessionsRes) {
        const nonItemSessions = sessionsRes.result.sessions.filter(
          (s) => s.kind !== 'item_primary',
        );
        expect(nonItemSessions).toHaveLength(0);
        // Every created session is strictly an Item-scoped primary session under Tina
        for (const s of sessionsRes.result.sessions) {
          expect(s.kind).toBe('item_primary');
          expect(s.botId).toBe(TINA_SYSTEM_BOT_ID);
          expect(s.itemId).toBeTruthy();
        }
      }

      // Verify disabling Feishu WS channel disconnects cleanly
      await rpc(daemon.httpTransport.baseUrl, 'channels.update', {
        channelId: feishuChannel!.id,
        enabled: false,
      });
      expect(stoppedCount).toBe(1);
      expect(daemon.services.ingress.feishuWs.getConnectedChannelIds()).toHaveLength(0);

      // Verify ingress.simulate RPC works end-to-end
      const simRes = await rpc<IngressProcessResult>(
        daemon.httpTransport.baseUrl,
        'ingress.simulate',
        {
          channelId: feishuChannel!.id,
          senderName: 'QA Engineer',
          conversationId: 'oc_qa',
          text: 'Please investigate staging API 500 error',
          mentionsBot: true,
        },
      );
      expect('result' in simRes).toBe(true);
      if ('result' in simRes) {
        expect(simRes.result.triage?.decision).toBe('NEW_ITEM');
        expect(simRes.result.triage?.replyDraft).toContain('QA Engineer');
      }

      expect(events.some((e) => e.event.type === 'ingress.triaged')).toBe(true);
    } finally {
      unsub();
      await daemon.stop();
    }
  });
});
