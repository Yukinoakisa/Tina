import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TINA_SYSTEM_BOT_ID,
  type Bot,
  type DaemonEventEnvelope,
  type HarnessDescriptor,
  type Item,
  type ItemEvent,
  type RpcMethodMap,
  type RpcMethodName,
  type Session,
} from '@tina/core';
import { App } from '../src/App.js';
import type {
  ConnectionState,
  SubscribeEventsReconnectInfo,
  TinaDaemonClientLike,
} from '../src/lib/daemon-client.js';

function createReconnectMockClient() {
  const now = '2026-12-31T08:00:00.000Z';
  const bots: Bot[] = [
    {
      id: TINA_SYSTEM_BOT_ID,
      slug: 'tina',
      name: 'Tina',
      role: 'coordinator',
      description: 'Built-in coordinator',
      avatar: null,
      defaultHarnessId: 'mock',
      defaultModelId: 'mock-fast',
      defaultThinkingLevel: 'medium',
      soulPath: '/data/memory/bots/tina/SOUL.md',
      memoryPath: '/data/memory/bots/tina/MEMORY.md',
      maxHops: 6,
      tokenBudget: 120000,
      isSystem: true,
      isBuiltin: true,
      createdAt: now,
      updatedAt: now,
    },
  ];
  const sessions: Session[] = [
    {
      id: 'sess_main_1',
      botId: TINA_SYSTEM_BOT_ID,
      itemId: null,
      projectId: null,
      kind: 'bot_main',
      title: 'Tina · Main',
      harnessId: 'mock',
      modelId: 'mock-fast',
      thinkingLevel: 'medium',
      worktreePath: null,
      branchName: null,
      jsonlPath: '/data/transcripts/sess_main_1.jsonl',
      parentSessionId: null,
      forkFromTurnId: null,
      externalSessionId: null,
      handoffSummary: null,
      status: 'idle',
      createdAt: now,
      updatedAt: now,
      lastActivityAt: now,
      archivedAt: null,
    },
  ];
  let items: Item[] = [
    {
      id: 'item_open_1',
      title: 'Tracked Reconnect Item',
      summary: 'Initial summary',
      projectId: null,
      ownerBotId: TINA_SYSTEM_BOT_ID,
      assigneeBotId: null,
      parentItemId: null,
      status: 'in_progress',
      priority: 'normal',
      sourceChannel: null,
      sourceRef: null,
      version: 1,
      createdAt: now,
      updatedAt: now,
      closedAt: null,
    },
  ];
  let itemEvents: ItemEvent[] = [
    {
      id: 'ie_1',
      itemId: 'item_open_1',
      kind: 'created',
      authorRole: 'system',
      authorBotId: TINA_SYSTEM_BOT_ID,
      linkedSessionId: null,
      content: 'Initial item event',
      metadata: null,
      createdAt: now,
    },
  ];
  const harnesses: HarnessDescriptor[] = [
    {
      id: 'mock',
      name: 'Mock',
      available: true,
      version: '1.0.0',
      binaryPath: '/usr/local/bin/mock',
      models: [
        {
          id: 'mock-fast',
          baseModelId: 'mock-fast',
          displayName: 'Mock Fast',
          harnessId: 'mock',
          supportsThinking: false,
          efforts: [],
        },
      ],
    },
  ];

  let stateHandler: ((s: ConnectionState) => void) | null = null;
  let reconnectHandler: ((info: SubscribeEventsReconnectInfo) => void) | null = null;
  const callCounts: Record<string, number> = {};

  const client: TinaDaemonClientLike = {
    httpUrl: 'http://127.0.0.1:17631',
    wsUrl: 'ws://127.0.0.1:17631/ws',
    init: vi.fn(async () => ({
      httpUrl: 'http://127.0.0.1:17631',
      wsUrl: 'ws://127.0.0.1:17631/ws',
    })),
    subscribeEvents: vi.fn(
      (
        _onEvent: (env: DaemonEventEnvelope) => void,
        onState?: (s: ConnectionState) => void,
        onReconnected?: (info: SubscribeEventsReconnectInfo) => void,
      ) => {
        stateHandler = onState ?? null;
        reconnectHandler = onReconnected ?? null;
        onState?.('connected');
        return () => {};
      },
    ),
    call: vi.fn(async <M extends RpcMethodName>(method: M, params?: unknown) => {
      callCounts[method] = (callCounts[method] ?? 0) + 1;
      switch (method) {
        case 'projects.list':
          return { projects: [] } as RpcMethodMap[M]['result'];
        case 'bots.list':
          return { bots } as RpcMethodMap[M]['result'];
        case 'sessions.list':
          return { sessions } as RpcMethodMap[M]['result'];
        case 'sessions.history':
          return {
            sessionId: (params as { sessionId: string }).sessionId,
            activeTurns: [],
          } as RpcMethodMap[M]['result'];
        case 'sessions.queueList':
          return {
            sessionId: (params as { sessionId: string }).sessionId,
            queue: [],
          } as RpcMethodMap[M]['result'];
        case 'items.list':
          return { items } as RpcMethodMap[M]['result'];
        case 'items.events':
          return {
            item: items[0]!,
            events: itemEvents,
            approvals: [],
          } as RpcMethodMap[M]['result'];
        case 'approvals.list':
          return { approvals: [] } as RpcMethodMap[M]['result'];
        case 'harness.scan':
          return { harnesses } as RpcMethodMap[M]['result'];
        case 'settings.get':
          return {
            settings: { guardrails: { maxHops: 6, tokenBudget: 120000 } },
          } as RpcMethodMap[M]['result'];
        case 'usage.summary':
          return {
            totalInputTokens: 0,
            totalOutputTokens: 0,
            totalTokens: 0,
            totalCostUsd: 0,
            entries: [],
          } as RpcMethodMap[M]['result'];
        case 'cronJobs.list':
          return { jobs: [] } as RpcMethodMap[M]['result'];
        case 'channels.list':
          return { channels: [] } as RpcMethodMap[M]['result'];
        case 'filterRules.list':
          return { filterRules: [] } as RpcMethodMap[M]['result'];
        case 'ingress.stats':
          return {
            stats: {
              received: 0,
              blocked: 0,
              deduped: 0,
              merged: 0,
              passed: 0,
              ignored: 0,
              updatedItem: 0,
              createdItem: 0,
              byChannel: [],
            },
          } as RpcMethodMap[M]['result'];
        case 'ingress.recent':
          return { results: [] } as RpcMethodMap[M]['result'];
        default:
          return {} as RpcMethodMap[M]['result'];
      }
    }) as TinaDaemonClientLike['call'],
  };

  return {
    client,
    callCounts,
    emitState: (s: ConnectionState) => stateHandler?.(s),
    emitReconnected: (info: SubscribeEventsReconnectInfo) => reconnectHandler?.(info),
    pushServerItemEvent: (content: string) => {
      itemEvents = [
        ...itemEvents,
        {
          id: `ie_${itemEvents.length + 1}`,
          itemId: 'item_open_1',
          kind: 'tina_reply',
          authorRole: 'tina',
          authorBotId: TINA_SYSTEM_BOT_ID,
          linkedSessionId: null,
          content,
          metadata: null,
          createdAt: '2026-12-31T08:05:00.000Z',
        },
      ];
    },
    addServerItem: (title: string) => {
      items = [
        ...items,
        {
          id: `item_missed_${items.length + 1}`,
          title,
          summary: 'Created while disconnected',
          projectId: null,
          ownerBotId: TINA_SYSTEM_BOT_ID,
          assigneeBotId: null,
          parentItemId: null,
          status: 'in_progress',
          priority: 'normal',
          sourceChannel: null,
          sourceRef: null,
          version: 1,
          createdAt: '2026-12-31T08:05:00.000Z',
          updatedAt: '2026-12-31T08:05:00.000Z',
          closedAt: null,
        },
      ];
    },
  };
}

describe('P1 #11 frontend disconnect banner and full state resync on reconnect', () => {
  beforeEach(() => {
    window.localStorage.clear();
    delete window.tina;
  });

  it('hides banner while connected, displays restrained banner on reconnecting/disconnected, and resyncs items/history/queue/item_events on reconnect', async () => {
    const user = userEvent.setup();
    const mock = createReconnectMockClient();

    render(<App client={mock.client} />);

    // Open the item so selectedItemId is set
    const itemBtn = await screen.findByText('Tracked Reconnect Item');
    await user.click(itemBtn);
    await screen.findByText('Initial item event');

    // Connected state: zero visual clutter
    expect(screen.queryByTestId('daemon-connection-banner')).toBeNull();

    const itemsCallsBefore = mock.callCounts['items.list'] ?? 0;
    const historyCallsBefore = mock.callCounts['sessions.history'] ?? 0;
    const queueCallsBefore = mock.callCounts['sessions.queueList'] ?? 0;
    const itemEventsCallsBefore = mock.callCounts['items.events'] ?? 0;

    // Daemon drops -> reconnecting banner shown
    act(() => {
      mock.emitState('reconnecting');
    });
    const banner = await screen.findByTestId('daemon-connection-banner');
    expect(banner.textContent).toContain('与后台服务断开，正在重连…');

    // While disconnected, new item & item_event occurred on daemon
    mock.addServerItem('Missed Item During Outage');
    mock.pushServerItemEvent('Missed reply recovered after reconnect');

    // Full disconnect state
    act(() => {
      mock.emitState('disconnected');
    });
    expect(screen.getByTestId('daemon-connection-banner').textContent).toContain(
      '与后台服务连接已断开',
    );

    // Daemon recovers -> banner vanishes AND full state + active session + open item resync
    act(() => {
      mock.emitState('connected');
      mock.emitReconnected({ restarted: true, transport: 'ws', instanceId: 'inst_2' });
    });

    await waitFor(() => {
      expect(screen.queryByTestId('daemon-connection-banner')).toBeNull();
    });

    await waitFor(() => {
      expect(mock.callCounts['items.list'] ?? 0).toBeGreaterThan(itemsCallsBefore);
      expect(mock.callCounts['sessions.history'] ?? 0).toBeGreaterThan(historyCallsBefore);
      expect(mock.callCounts['sessions.queueList'] ?? 0).toBeGreaterThan(queueCallsBefore);
      expect(mock.callCounts['items.events'] ?? 0).toBeGreaterThan(itemEventsCallsBefore);
    });

    expect(await screen.findByText('Missed reply recovered after reconnect')).toBeTruthy();
  });
});
