import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  JSONRPC_VERSION,
  TINA_SYSTEM_BOT_ID,
  type Approval,
  type Bot,
  type Channel,
  type DaemonEventEnvelope,
  type HarnessAdapter,
  type HarnessId,
  type Item,
  type ItemEvent,
  type Session,
  type TranscriptTurnSummary,
} from '@tina/core';
import { loadDaemonConfig } from '../src/config.js';
import { MockHarnessAdapter } from '../src/harness/adapters.js';
import { TinaDaemon } from '../src/server.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'tina-item-events-'): Promise<string> {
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
  const payload = (await res.json()) as {
    result?: T;
    error?: { code: number; message: string };
  };
  if (payload.error) {
    throw new Error(`RPC ${payload.error.code}: ${payload.error.message}`);
  }
  return payload.result as T;
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3000,
  intervalMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

describe('Item Event Stream (item_events), Silent Tina Wake & Anti-Duplication', () => {
  it('records full lifecycle events (created, dispatched with linkedSessionId, progress, deliverable, status_changed, ingress) without creating Tina item_primary sessions', async () => {
    const dataDir = await makeTempDir();
    const cfg = loadDaemonConfig({ TINA_DATA_DIR: dataDir, TINA_HTTP_PORT: '0' });
    const daemon = new TinaDaemon(cfg, {
      harnesses: new Map<HarnessId, HarnessAdapter>([
        ['mock', new MockHarnessAdapter({ id: 'mock' })],
      ]),
    });
    await daemon.start();

    const receivedEvents: DaemonEventEnvelope[] = [];
    const unsub = daemon.services.eventBus.subscribe((env) => receivedEvents.push(env));

    try {
      const baseUrl = daemon.httpTransport.baseUrl;
      const token = daemon.authToken;

      // 1. Create specialist Bot ("Jace")
      const { bot: jace } = await rpcCall<{ bot: Bot }>(baseUrl, token, 'bots.create', {
        name: 'Jace',
        description: 'Frontend & backend engineer',
        defaultHarnessId: 'mock',
      });

      // 2. Create Item -> automatically logs `created` event and does NOT create any Tina item_primary session
      const { item } = await rpcCall<{ item: Item }>(baseUrl, token, 'items.create', {
        title: 'Build Hello World demo page',
        summary: 'Deliver a clean static HTML page',
      });

      const sessionsAfterCreate = await rpcCall<{ sessions: Session[] }>(
        baseUrl,
        token,
        'sessions.list',
        { itemId: item.id },
      );
      expect(sessionsAfterCreate.sessions).toHaveLength(0);

      // 3. Dispatch specialist Bot via sessions.dispatch -> logs `dispatched` event carrying linkedSessionId
      const dispatched = await rpcCall<{ session: Session; created: boolean }>(
        baseUrl,
        token,
        'sessions.dispatch',
        {
          botId: jace.id,
          itemId: item.id,
          prompt: 'Create hello-world.html with clean styling',
          execute: false,
        },
      );
      expect(dispatched.created).toBe(true);

      // 4. Add structured progress & deliverable events via items.addEvent
      const { event: progEvt } = await rpcCall<{ event: ItemEvent }>(
        baseUrl,
        token,
        'items.addEvent',
        {
          itemId: item.id,
          kind: 'progress',
          authorBotId: jace.id,
          linkedSessionId: dispatched.session.id,
          content: 'Completed layout prototype and responsive styles.',
        },
      );
      expect(progEvt.authorRole).toBe('bot');
      expect(progEvt.linkedSessionId).toBe(dispatched.session.id);

      const { event: delivEvt } = await rpcCall<{ event: ItemEvent }>(
        baseUrl,
        token,
        'items.addEvent',
        {
          itemId: item.id,
          kind: 'deliverable',
          authorRole: 'tina',
          authorBotId: TINA_SYSTEM_BOT_ID,
          content: '## 交付物\n\n- [hello-world.html](file:///workspace/hello-world.html)',
        },
      );
      expect(delivEvt.kind).toBe('deliverable');

      // 5. Update status & close Item -> logs `status_changed`, never archives specialist session
      const updated = await rpcCall<{ item: Item }>(baseUrl, token, 'items.update', {
        itemId: item.id,
        expectedVersion: item.version,
        status: 'waiting',
      });
      expect(updated.item.status).toBe('waiting');

      const closed = await rpcCall<{ item: Item; archivedSessions: Session[] }>(
        baseUrl,
        token,
        'items.close',
        {
          itemId: item.id,
          status: 'done',
          distillMemory: false,
        },
      );
      expect(closed.item.status).toBe('done');
      expect(closed.archivedSessions).toHaveLength(0);
      expect(daemon.services.store.getSession(dispatched.session.id)?.status).not.toBe(
        'archived',
      );

      // 6. Verify items.events returns full ordered timeline
      const timeline = await rpcCall<{
        item: Item;
        events: ItemEvent[];
        approvals: Approval[];
      }>(baseUrl, token, 'items.events', { itemId: item.id });

      expect(timeline.item.id).toBe(item.id);
      expect(timeline.events.map((e) => e.kind)).toEqual([
        'created',
        'dispatched',
        'progress',
        'deliverable',
        'status_changed',
        'status_changed',
      ]);

      const dispatchEvent = timeline.events.find((e) => e.kind === 'dispatched');
      expect(dispatchEvent?.authorBotId).toBe(jace.id);
      expect(dispatchEvent?.linkedSessionId).toBe(dispatched.session.id);

      // 7. Legacy item created directly in SQLite without item_events returns empty list gracefully
      const legacyItem = daemon.services.store.createItem({ title: 'Legacy pre-migration item' });
      const legacyTimeline = await rpcCall<{ item: Item; events: ItemEvent[] }>(
        baseUrl,
        token,
        'items.events',
        { itemId: legacyItem.id },
      );
      expect(legacyTimeline.item.id).toBe(legacyItem.id);
      expect(legacyTimeline.events).toEqual([]);

      // 8. Ingress NEW_ITEM and UPDATE_ITEM also write clear item_events
      const { channel } = await rpcCall<{ channel: Channel }>(
        baseUrl,
        token,
        'channels.create',
        {
          name: 'Webhook Ingress',
          type: 'webhook',
          enabled: true,
          debounceMs: 0,
          configJson: JSON.stringify({ debounceEnabled: false }),
        },
      );
      const sim1 = await rpcCall<{ triage: { decision: string; itemId: string | null } | null }>(
        baseUrl,
        token,
        'ingress.simulate',
        {
          channelId: channel.id,
          senderName: 'Alice',
          conversationId: 'conv_alpha',
          text: 'Please investigate checkout latency spike',
          mentionsBot: true,
        },
      );
      expect(sim1.triage?.decision).toBe('NEW_ITEM');
      const ingressItemId = sim1.triage!.itemId!;

      const sim2 = await rpcCall<{ triage: { decision: string; itemId: string | null } | null }>(
        baseUrl,
        token,
        'ingress.simulate',
        {
          channelId: channel.id,
          senderName: 'Alice',
          conversationId: 'conv_alpha',
          text: `Follow up on #${ingressItemId}: p99 jumped to 4.2s`,
          mentionsBot: true,
        },
      );
      expect(sim2.triage?.decision).toBe('UPDATE_ITEM');

      const ingressTimeline = await rpcCall<{ events: ItemEvent[] }>(
        baseUrl,
        token,
        'items.events',
        { itemId: ingressItemId },
      );
      expect(ingressTimeline.events.map((e) => e.kind)).toEqual([
        'created',
        'progress',
        'progress',
      ]);
      expect(ingressTimeline.events[1]?.content).toContain('checkout latency spike');
      expect(ingressTimeline.events[2]?.content).toContain('p99 jumped to 4.2s');

      expect(
        receivedEvents.filter((e) => e.event.type === 'item.event_created').length,
      ).toBeGreaterThanOrEqual(9);
    } finally {
      unsub();
      await daemon.stop();
    }
  });

  it('items.comment writes owner_comment immediately, silently wakes Tina to write tina_reply without touching main chat or creating item_primary, and works on done items', async () => {
    const dataDir = await makeTempDir();
    const attachFile = path.join(dataDir, 'spec-note.md');
    await fs.writeFile(attachFile, '# Spec\nPlease adjust border radius.\n', 'utf8');

    const capturedPrompts: string[] = [];
    const capturedSystemPrompts: string[] = [];

    const mockAdapter = new MockHarnessAdapter({
      id: 'mock',
      chunkDelayMs: 5,
      responder: (req) => {
        capturedPrompts.push(req.prompt);
        if (req.systemPrompt) capturedSystemPrompts.push(req.systemPrompt);
        return {
          chunks: ['收到，已核对最新进展：\n\n- **状态**：正常推进中\n- 已记录你的补充要求。'],
        };
      },
    });

    const cfg = loadDaemonConfig({ TINA_DATA_DIR: dataDir, TINA_HTTP_PORT: '0' });
    const daemon = new TinaDaemon(cfg, {
      harnesses: new Map<HarnessId, HarnessAdapter>([['mock', mockAdapter]]),
    });
    await daemon.start();

    const busEvents: DaemonEventEnvelope[] = [];
    const unsub = daemon.services.eventBus.subscribe((env) => busEvents.push(env));

    try {
      const baseUrl = daemon.httpTransport.baseUrl;
      const token = daemon.authToken;

      // Ensure Tina's main chat exists so we can assert zero message pollution
      const { session: mainSession } = await rpcCall<{ session: Session }>(
        baseUrl,
        token,
        'sessions.create',
        {
          botId: TINA_SYSTEM_BOT_ID,
          kind: 'bot_main',
          title: 'Tina · Main',
          harnessId: 'mock',
          modelId: 'mock-fast',
        },
      );

      const { item } = await rpcCall<{ item: Item }>(baseUrl, token, 'items.create', {
        title: 'Refine onboarding flow',
        summary: 'Polish step transitions',
      });

      // Reject empty comment
      await expect(
        rpcCall(baseUrl, token, 'items.comment', { itemId: item.id, content: '   ' }),
      ).rejects.toThrow(/empty/i);

      // Reject forbidden attachment path
      await expect(
        rpcCall(baseUrl, token, 'items.comment', {
          itemId: item.id,
          content: 'See key',
          attachments: [{ path: path.join(os.homedir(), '.ssh', 'id_rsa') }],
        }),
      ).rejects.toThrow(/restricted/i);

      // Valid comment with safe attachment -> 0ms immediate owner_comment
      const commentRes = await rpcCall<{
        item: Item;
        event: ItemEvent;
        wakeTriggered: boolean;
      }>(baseUrl, token, 'items.comment', {
        itemId: item.id,
        content: '进度怎么样了？附件里有圆角调整说明。',
        attachments: [{ path: attachFile, mimeType: 'text/markdown' }],
      });

      expect(commentRes.wakeTriggered).toBe(true);
      expect(commentRes.event.kind).toBe('owner_comment');
      expect(commentRes.event.authorRole).toBe('owner');
      expect(commentRes.event.metadata?.['attachments']).toEqual([
        { path: attachFile, mimeType: 'text/markdown' },
      ]);

      // Wait for silent Tina wake to finish and write tina_reply
      await waitForCondition(() =>
        busEvents.some(
          (e) =>
            e.event.type === 'item.tina_wake_status' &&
            e.event.itemId === item.id &&
            e.event.status === 'idle',
        ),
      );

      const wakeStatuses = busEvents
        .filter(
          (e) => e.event.type === 'item.tina_wake_status' && e.event.itemId === item.id,
        )
        .map((e) => (e.event.type === 'item.tina_wake_status' ? e.event.status : ''));
      expect(wakeStatuses).toEqual(['running', 'idle']);

      const afterComment = await rpcCall<{ events: ItemEvent[] }>(
        baseUrl,
        token,
        'items.events',
        { itemId: item.id },
      );
      expect(afterComment.events.map((e) => e.kind)).toEqual([
        'created',
        'owner_comment',
        'tina_reply',
      ]);
      const replyEvent = afterComment.events[2]!;
      expect(replyEvent.authorRole).toBe('tina');
      expect(replyEvent.authorBotId).toBe(TINA_SYSTEM_BOT_ID);
      expect(replyEvent.content).toContain('已核对最新进展');

      // Main session MUST remain completely untouched (0 turns!)
      const mainHistory = await rpcCall<{ activeTurns: TranscriptTurnSummary[] }>(
        baseUrl,
        token,
        'sessions.history',
        { sessionId: mainSession.id },
      );
      expect(mainHistory.activeTurns).toHaveLength(0);

      // NO Tina item_primary pseudo-session created!
      const itemSessions = await rpcCall<{ sessions: Session[] }>(
        baseUrl,
        token,
        'sessions.list',
        { itemId: item.id },
      );
      expect(itemSessions.sessions).toHaveLength(0);

      // Wake prompt included silent instruction, item context, and attachment
      expect(capturedPrompts[0]).toContain('SILENT ITEM WAKE');
      expect(capturedPrompts[0]).toContain('spec-note.md');
      expect(capturedSystemPrompts[0]).toContain('Local Control Plane HTTP JSON-RPC Quick Reference');
      expect(capturedSystemPrompts[0]).toContain('Anti-Duplication Rules');

      // Close item to `done`, then verify commenting on a `done` item STILL works and wakes Tina!
      await rpcCall(baseUrl, token, 'items.close', {
        itemId: item.id,
        status: 'done',
        distillMemory: false,
      });

      const doneCommentRes = await rpcCall<{ event: ItemEvent; wakeTriggered: boolean }>(
        baseUrl,
        token,
        'items.comment',
        {
          itemId: item.id,
          content: '复盘一下刚才的实现，必要的话帮我重开改下阴影。',
        },
      );
      expect(doneCommentRes.event.kind).toBe('owner_comment');
      expect(doneCommentRes.wakeTriggered).toBe(true);

      await waitForCondition(
        () =>
          busEvents.filter(
            (e) =>
              e.event.type === 'item.tina_wake_status' &&
              e.event.itemId === item.id &&
              e.event.status === 'idle',
          ).length >= 2,
      );

      const afterDoneComment = await rpcCall<{ events: ItemEvent[] }>(
        baseUrl,
        token,
        'items.events',
        { itemId: item.id },
      );
      expect(afterDoneComment.events.map((e) => e.kind)).toEqual([
        'created',
        'owner_comment',
        'tina_reply',
        'status_changed',
        'owner_comment',
        'tina_reply',
      ]);

      // Main session STILL has 0 turns
      const mainHistoryAfter = await rpcCall<{ activeTurns: TranscriptTurnSummary[] }>(
        baseUrl,
        token,
        'sessions.history',
        { sessionId: mainSession.id },
      );
      expect(mainHistoryAfter.activeTurns).toHaveLength(0);
    } finally {
      unsub();
      await daemon.stop();
    }
  });

  it('approvals.create and approvals.resolve log item_events and silently wake Tina without duplicating explicit tina_reply RPC writes', async () => {
    const dataDir = await makeTempDir();
    let baseUrl = '';
    let token = '';

    const baseMock = new MockHarnessAdapter({ id: 'mock' });
    const rpcCallingAdapter: HarnessAdapter = {
      id: 'mock',
      supportsMidTurnSteer: false,
      probe: () => baseMock.probe(),
      async run(req) {
        const events = (async function* () {
          yield {
            type: 'turn_started' as const,
            turnId: req.turnId,
            externalSessionId: `ext_${req.turnId}`,
          };
          if (req.itemId && baseUrl && token) {
            await fetch(`${baseUrl}/rpc`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${token}`,
              },
              body: JSON.stringify({
                jsonrpc: JSONRPC_VERSION,
                id: 'tina-explicit-reply',
                method: 'items.addEvent',
                params: {
                  itemId: req.itemId,
                  kind: 'tina_reply',
                  authorRole: 'tina',
                  authorBotId: TINA_SYSTEM_BOT_ID,
                  content: '已按你的拍板方案（方案 A）继续推进！',
                },
              }),
            });
          }
          yield {
            type: 'text_delta' as const,
            turnId: req.turnId,
            text: '(fallback text that should NOT be duplicated)',
          };
          yield {
            type: 'turn_completed' as const,
            turnId: req.turnId,
            finalText: '(fallback text that should NOT be duplicated)',
          };
        })();
        return {
          events,
          abort: async () => undefined,
        };
      },
    };

    const cfg = loadDaemonConfig({ TINA_DATA_DIR: dataDir, TINA_HTTP_PORT: '0' });
    const daemon = new TinaDaemon(cfg, {
      harnesses: new Map<HarnessId, HarnessAdapter>([['mock', rpcCallingAdapter]]),
    });
    await daemon.start();
    baseUrl = daemon.httpTransport.baseUrl;
    token = daemon.authToken;

    const busEvents: DaemonEventEnvelope[] = [];
    const unsub = daemon.services.eventBus.subscribe((env) => busEvents.push(env));

    try {
      const { item } = await rpcCall<{ item: Item }>(baseUrl, token, 'items.create', {
        title: 'Choose API pagination strategy',
      });

      const { approval } = await rpcCall<{ approval: Approval; item: Item }>(
        baseUrl,
        token,
        'approvals.create',
        {
          itemId: item.id,
          title: '选择分页方案',
          prompt: 'cursor 分页还是 offset 分页？',
          options: [
            { id: 'cursor', label: '方案 A：Cursor 分页', style: 'primary' },
            { id: 'offset', label: '方案 B：Offset 分页', style: 'secondary' },
          ],
          recommendedOptionId: 'cursor',
        },
      );

      await rpcCall(baseUrl, token, 'approvals.resolve', {
        approvalId: approval.id,
        selectedOptionId: 'cursor',
        userNote: '按推荐来',
      });

      await waitForCondition(() =>
        busEvents.some(
          (e) =>
            e.event.type === 'item.tina_wake_status' &&
            e.event.itemId === item.id &&
            e.event.status === 'idle',
        ),
      );

      const timeline = await rpcCall<{ events: ItemEvent[] }>(
        baseUrl,
        token,
        'items.events',
        { itemId: item.id },
      );

      expect(timeline.events.map((e) => e.kind)).toEqual([
        'created',
        'approval_created',
        'approval_resolved',
        'tina_reply',
      ]);
      expect(timeline.events[2]?.content).toContain('方案 A：Cursor 分页');
      expect(timeline.events[2]?.content).toContain('按推荐来');
      // Only ONE tina_reply (no duplicate fallback!)
      const replies = timeline.events.filter((e) => e.kind === 'tina_reply');
      expect(replies).toHaveLength(1);
      expect(replies[0]?.content).toContain('已按你的拍板方案（方案 A）继续推进');
    } finally {
      unsub();
      await daemon.stop();
    }
  });

  it('records error notice as tina_reply and emits error wake status when silent Tina wake fails', async () => {
    const dataDir = await makeTempDir();
    const baseMock = new MockHarnessAdapter({ id: 'mock' });
    const failingAdapter: HarnessAdapter = {
      id: 'mock',
      supportsMidTurnSteer: false,
      probe: () => baseMock.probe(),
      async run(req) {
        const events = (async function* () {
          yield {
            type: 'error' as const,
            turnId: req.turnId,
            message: 'simulated engine timeout',
          };
        })();
        return {
          events,
          abort: async () => undefined,
        };
      },
    };

    const cfg = loadDaemonConfig({ TINA_DATA_DIR: dataDir, TINA_HTTP_PORT: '0' });
    const daemon = new TinaDaemon(cfg, {
      harnesses: new Map<HarnessId, HarnessAdapter>([['mock', failingAdapter]]),
    });
    await daemon.start();

    const busEvents: DaemonEventEnvelope[] = [];
    const unsub = daemon.services.eventBus.subscribe((env) => busEvents.push(env));

    try {
      const baseUrl = daemon.httpTransport.baseUrl;
      const token = daemon.authToken;

      const { item } = await rpcCall<{ item: Item }>(baseUrl, token, 'items.create', {
        title: 'Handle silent wake failure',
      });

      await rpcCall(baseUrl, token, 'items.comment', {
        itemId: item.id,
        content: '请帮我核查状态',
      });

      await waitForCondition(() =>
        busEvents.some(
          (e) =>
            e.event.type === 'item.tina_wake_status' &&
            e.event.itemId === item.id &&
            e.event.status === 'error',
        ),
      );

      const timeline = await rpcCall<{ events: ItemEvent[] }>(
        baseUrl,
        token,
        'items.events',
        { itemId: item.id },
      );
      expect(timeline.events.map((e) => e.kind)).toEqual([
        'created',
        'owner_comment',
        'tina_reply',
      ]);
      expect(timeline.events[2]?.content).toContain('simulated engine timeout');
    } finally {
      unsub();
      await daemon.stop();
    }
  });

  it('sessions.dispatch returns immediately asynchronously with workerId, logs unique dispatched, auto-writes deliverable and wakes Tina upon completion, prevents duplicate/post-done dispatched, and supports wait: true', async () => {
    const dataDir = await makeTempDir();
    const wakePrompts: string[] = [];

    const baseMock = new MockHarnessAdapter({ id: 'mock' });
    const delayedAdapter: HarnessAdapter = {
      id: 'mock',
      supportsMidTurnSteer: false,
      probe: () => baseMock.probe(),
      async run(req) {
        if (req.botId === TINA_SYSTEM_BOT_ID) {
          wakePrompts.push(req.prompt);
          const events = (async function* () {
            yield {
              type: 'turn_started' as const,
              turnId: req.turnId,
              externalSessionId: `ext_${req.turnId}`,
            };
            yield {
              type: 'text_delta' as const,
              turnId: req.turnId,
              text: '已验收杰斯的交付成果，一切达标。',
            };
            yield {
              type: 'turn_completed' as const,
              turnId: req.turnId,
              finalText: '已验收杰斯的交付成果，一切达标。',
            };
          })();
          return { events, abort: async () => undefined };
        }

        // Specialist Bot takes ~220ms so we can verify async dispatch returns immediately
        let aborted = false;
        const events = (async function* () {
          yield {
            type: 'turn_started' as const,
            turnId: req.turnId,
            externalSessionId: `ext_${req.turnId}`,
          };
          for (let i = 0; i < 11; i++) {
            if (aborted || req.signal.aborted) {
              yield { type: 'aborted' as const, turnId: req.turnId };
              return;
            }
            await new Promise((r) => setTimeout(r, 20));
          }
          const finalReply = `已完成页面交付：hello-world.html（prompt: ${req.prompt}）`;
          yield { type: 'text_delta' as const, turnId: req.turnId, text: finalReply };
          yield { type: 'turn_completed' as const, turnId: req.turnId, finalText: finalReply };
        })();
        return {
          events,
          abort: async () => {
            aborted = true;
          },
        };
      },
    };

    const cfg = loadDaemonConfig({ TINA_DATA_DIR: dataDir, TINA_HTTP_PORT: '0' });
    const daemon = new TinaDaemon(cfg, {
      harnesses: new Map<HarnessId, HarnessAdapter>([['mock', delayedAdapter]]),
    });
    await daemon.start();

    const busEvents: DaemonEventEnvelope[] = [];
    const unsub = daemon.services.eventBus.subscribe((env) => busEvents.push(env));

    try {
      const baseUrl = daemon.httpTransport.baseUrl;
      const token = daemon.authToken;

      const { bot: jace } = await rpcCall<{ bot: Bot }>(baseUrl, token, 'bots.create', {
        name: '杰斯',
        description: 'Frontend engineer',
        defaultHarnessId: 'mock',
      });

      const { item } = await rpcCall<{ item: Item }>(baseUrl, token, 'items.create', {
        title: '制作 Hello World 页面',
      });

      // 1. Default sessions.dispatch is non-blocking async and returns far faster than the 220ms turn
      const t0 = Date.now();
      const dispatched = await rpcCall<{
        session: Session;
        sessionId: string;
        created: boolean;
        workerId?: string;
        status?: string;
        async?: boolean;
        turn?: unknown;
      }>(baseUrl, token, 'sessions.dispatch', {
        botId: jace.id,
        itemId: item.id,
        prompt: '实现 hello-world.html',
      });
      const elapsedMs = Date.now() - t0;

      expect(elapsedMs).toBeLessThan(150);
      expect(dispatched.created).toBe(true);
      expect(dispatched.sessionId).toBe(dispatched.session.id);
      expect(dispatched.workerId).toBeTruthy();
      expect(dispatched.status).toBe('started');
      expect(dispatched.async).toBe(true);
      expect(dispatched.turn).toBeUndefined();

      // Only ONE dispatched event exists immediately
      const rightAfterDispatch = await rpcCall<{ events: ItemEvent[] }>(
        baseUrl,
        token,
        'items.events',
        { itemId: item.id },
      );
      const dispatchedEventsBefore = rightAfterDispatch.events.filter(
        (e) => e.kind === 'dispatched',
      );
      expect(dispatchedEventsBefore).toHaveLength(1);
      expect(dispatchedEventsBefore[0]?.linkedSessionId).toBe(dispatched.sessionId);

      // 2. Manual duplicate items.addEvent(kind: 'dispatched', linkedSessionId) is idempotent (no duplicate row, no extra broadcast)
      const eventCountBeforeManual = busEvents.filter(
        (e) => e.event.type === 'item.event_created' && e.event.itemId === item.id,
      ).length;
      const manualDup = await rpcCall<{ event: ItemEvent }>(
        baseUrl,
        token,
        'items.addEvent',
        {
          itemId: item.id,
          kind: 'dispatched',
          authorRole: 'tina',
          authorBotId: TINA_SYSTEM_BOT_ID,
          linkedSessionId: dispatched.sessionId,
          content: '重复派发给杰斯（应被幂等忽略）',
        },
      );
      expect(manualDup.event.id).toBe(dispatchedEventsBefore[0]?.id);
      const eventCountAfterManual = busEvents.filter(
        (e) => e.event.type === 'item.event_created' && e.event.itemId === item.id,
      ).length;
      expect(eventCountAfterManual).toBe(eventCountBeforeManual);

      // 3. Wait for specialist background run -> auto-writes `deliverable` + wakes Tina (`tina_reply`)
      await waitForCondition(() =>
        busEvents.some(
          (e) =>
            e.event.type === 'item.tina_wake_status' &&
            e.event.itemId === item.id &&
            e.event.status === 'idle',
        ),
      );

      const afterCompletion = await rpcCall<{ events: ItemEvent[] }>(
        baseUrl,
        token,
        'items.events',
        { itemId: item.id },
      );
      expect(afterCompletion.events.map((e) => e.kind)).toEqual([
        'created',
        'dispatched',
        'deliverable',
        'tina_reply',
      ]);

      const deliverableEvent = afterCompletion.events.find((e) => e.kind === 'deliverable');
      expect(deliverableEvent?.authorRole).toBe('bot');
      expect(deliverableEvent?.authorBotId).toBe(jace.id);
      expect(deliverableEvent?.linkedSessionId).toBe(dispatched.sessionId);
      expect(deliverableEvent?.content).toContain('已完成页面交付：hello-world.html');
      expect(deliverableEvent?.metadata?.['workerId']).toBe(dispatched.workerId);

      // Duplicate deliverable with the same workerId is also idempotent
      const dupDeliverable = await rpcCall<{ event: ItemEvent }>(
        baseUrl,
        token,
        'items.addEvent',
        {
          itemId: item.id,
          kind: 'deliverable',
          authorRole: 'bot',
          authorBotId: jace.id,
          linkedSessionId: dispatched.sessionId,
          content: 'duplicate deliverable',
          metadata: { workerId: dispatched.workerId },
        },
      );
      expect(dupDeliverable.event.id).toBe(deliverableEvent?.id);

      // Verify Tina callback wake received specialist context and wrote tina_reply
      expect(wakePrompts).toHaveLength(1);
      expect(wakePrompts[0]).toContain('杰斯');
      expect(wakePrompts[0]).toContain(dispatched.sessionId);
      expect(wakePrompts[0]).toContain('已完成页面交付');
      expect(
        afterCompletion.events.find((e) => e.kind === 'tina_reply')?.content,
      ).toContain('已验收杰斯的交付成果');

      // 4. Close Item to `done`, then verify calling items.addEvent(kind: 'dispatched') NEVER appends a ghost dispatched after `done`
      await rpcCall(baseUrl, token, 'items.close', {
        itemId: item.id,
        status: 'done',
        distillMemory: false,
      });

      const postDoneRes = await rpcCall<{ event: ItemEvent }>(
        baseUrl,
        token,
        'items.addEvent',
        {
          itemId: item.id,
          kind: 'dispatched',
          authorRole: 'tina',
          authorBotId: TINA_SYSTEM_BOT_ID,
          content: '幽灵派发（不应出现在已完成下方）',
        },
      );
      expect(postDoneRes.event.id).toBe(dispatchedEventsBefore[0]?.id);

      const finalTimeline = await rpcCall<{ events: ItemEvent[] }>(
        baseUrl,
        token,
        'items.events',
        { itemId: item.id },
      );
      expect(finalTimeline.events.filter((e) => e.kind === 'dispatched')).toHaveLength(1);
      expect(finalTimeline.events[finalTimeline.events.length - 1]?.kind).toBe(
        'status_changed',
      );

      // Item closed without any prior dispatched rejects ghost dispatched with CONFLICT
      const { item: neverDispatchedItem } = await rpcCall<{ item: Item }>(
        baseUrl,
        token,
        'items.create',
        { title: 'Closed without dispatch' },
      );
      await rpcCall(baseUrl, token, 'items.close', {
        itemId: neverDispatchedItem.id,
        status: 'done',
        distillMemory: false,
      });
      await expect(
        rpcCall(baseUrl, token, 'items.addEvent', {
          itemId: neverDispatchedItem.id,
          kind: 'dispatched',
          content: 'Should be rejected after done',
        }),
      ).rejects.toThrow(/completed item/i);

      // 5. Synchronous compatibility mode (`wait: true`) still awaits full turn completion
      const { item: syncItem } = await rpcCall<{ item: Item }>(
        baseUrl,
        token,
        'items.create',
        { title: 'Sync wait compatibility check' },
      );
      const syncDispatched = await rpcCall<{
        session: Session;
        sessionId: string;
        workerId?: string;
        status?: string;
        async?: boolean;
        turn?: { text: string; workerId: string };
      }>(baseUrl, token, 'sessions.dispatch', {
        botId: jace.id,
        itemId: syncItem.id,
        prompt: '同步模式测试',
        wait: true,
      });
      expect(syncDispatched.async).toBe(false);
      expect(syncDispatched.status).toBe('completed');
      expect(syncDispatched.turn?.text).toContain('同步模式测试');
      expect(syncDispatched.workerId).toBe(syncDispatched.turn?.workerId);

      // Wait briefly for the background wake from syncItem so shutdown is clean
      await waitForCondition(() =>
        busEvents.some(
          (e) =>
            e.event.type === 'item.tina_wake_status' &&
            e.event.itemId === syncItem.id &&
            e.event.status === 'idle',
        ),
      );
    } finally {
      unsub();
      await daemon.stop();
    }
  });

  it('records progress error event (never deliverable) on specialist failure and skips deliverable when manually stopped', async () => {
    const dataDir = await makeTempDir();
    const baseMock = new MockHarnessAdapter({ id: 'mock' });
    let mode: 'fail' | 'hang' = 'fail';

    const testAdapter: HarnessAdapter = {
      id: 'mock',
      supportsMidTurnSteer: false,
      probe: () => baseMock.probe(),
      async run(req) {
        if (mode === 'fail') {
          const events = (async function* () {
            yield {
              type: 'turn_started' as const,
              turnId: req.turnId,
              externalSessionId: `ext_${req.turnId}`,
            };
            await new Promise((r) => setTimeout(r, 20));
            yield {
              type: 'error' as const,
              turnId: req.turnId,
              message: 'specialist build crashed',
            };
          })();
          return { events, abort: async () => undefined };
        }

        let aborted = false;
        const events = (async function* () {
          yield {
            type: 'turn_started' as const,
            turnId: req.turnId,
            externalSessionId: `ext_${req.turnId}`,
          };
          while (!aborted && !req.signal.aborted) {
            await new Promise((r) => setTimeout(r, 15));
          }
          yield { type: 'aborted' as const, turnId: req.turnId };
        })();
        return {
          events,
          abort: async () => {
            aborted = true;
          },
        };
      },
    };

    const cfg = loadDaemonConfig({ TINA_DATA_DIR: dataDir, TINA_HTTP_PORT: '0' });
    const daemon = new TinaDaemon(cfg, {
      harnesses: new Map<HarnessId, HarnessAdapter>([['mock', testAdapter]]),
    });
    await daemon.start();

    const busEvents: DaemonEventEnvelope[] = [];
    const unsub = daemon.services.eventBus.subscribe((env) => busEvents.push(env));

    try {
      const baseUrl = daemon.httpTransport.baseUrl;
      const token = daemon.authToken;

      const { bot: jace } = await rpcCall<{ bot: Bot }>(baseUrl, token, 'bots.create', {
        name: '杰斯',
        defaultHarnessId: 'mock',
      });

      // Case A: Specialist fails -> records error `progress` event, NO `deliverable`, NO unhandled rejection
      const { item: failItem } = await rpcCall<{ item: Item }>(
        baseUrl,
        token,
        'items.create',
        { title: 'Failing specialist task' },
      );
      const dispFail = await rpcCall<{ sessionId: string; workerId: string }>(
        baseUrl,
        token,
        'sessions.dispatch',
        {
          botId: jace.id,
          itemId: failItem.id,
          prompt: 'trigger failure',
        },
      );
      await waitForCondition(() =>
        busEvents.some(
          (e) =>
            e.event.type === 'worker.status' &&
            e.event.workerId === dispFail.workerId &&
            e.event.status === 'failed',
        ),
      );
      // Give background catch handler a tick to persist progress error event
      await waitForCondition(() =>
        daemon.services.store
          .listItemEvents(failItem.id)
          .some((ev) => ev.kind === 'progress' && ev.metadata?.['error'] === true),
      );
      const failEvents = daemon.services.store.listItemEvents(failItem.id);
      expect(failEvents.some((ev) => ev.kind === 'deliverable')).toBe(false);
      expect(
        failEvents.find((ev) => ev.kind === 'progress')?.content,
      ).toContain('specialist build crashed');

      // Case B: Specialist manually stopped -> NO `deliverable` written
      mode = 'hang';
      const { item: stopItem } = await rpcCall<{ item: Item }>(
        baseUrl,
        token,
        'items.create',
        { title: 'Stopped specialist task' },
      );
      const dispStop = await rpcCall<{ sessionId: string; workerId: string }>(
        baseUrl,
        token,
        'sessions.dispatch',
        {
          botId: jace.id,
          itemId: stopItem.id,
          prompt: 'long task to stop',
        },
      );
      const stopRes = await rpcCall<{ stopped: boolean }>(
        baseUrl,
        token,
        'sessions.stop',
        { sessionId: dispStop.sessionId, reason: 'user_stop' },
      );
      expect(stopRes.stopped).toBe(true);
      await new Promise((r) => setTimeout(r, 40));
      const stopEvents = daemon.services.store.listItemEvents(stopItem.id);
      expect(stopEvents.some((ev) => ev.kind === 'deliverable')).toBe(false);
    } finally {
      unsub();
      await daemon.stop();
    }
  });
});
