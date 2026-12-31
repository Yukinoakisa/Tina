import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TINA_SYSTEM_BOT_ID,
  type Bot,
  type DaemonEventEnvelope,
  type HarnessDescriptor,
  type Item,
  type QueuedMessage,
  type RpcMethodMap,
  type RpcMethodName,
  type Session,
  type TranscriptTurnSummary,
} from '@tina/core';
import { App } from '../src/App.js';
import type {
  ConnectionState,
  TinaDaemonClientLike,
} from '../src/lib/daemon-client.js';

function createQueueMockClient() {
  const now = '2026-12-31T08:00:00.000Z';
  const calls: Array<{ method: string; params: unknown }> = [];
  let seq = 1;
  let qCounter = 1;

  const bots: Bot[] = [
    {
      id: TINA_SYSTEM_BOT_ID,
      slug: 'tina',
      name: 'Tina',
      role: 'coordinator',
      description: 'Built-in coordinator',
      avatar: null,
      defaultHarnessId: 'agy',
      defaultModelId: 'alpha-pro',
      defaultThinkingLevel: 'high',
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

  const harnesses: HarnessDescriptor[] = [
    {
      id: 'agy',
      name: 'AGY',
      available: true,
      version: '1.0.0',
      binaryPath: '/usr/local/bin/agy',
      capabilities: {
        nativeResume: true,
        hotModelSwitch: true,
        streaming: true,
        thinkingLevels: ['low', 'high'],
        structuredEvents: true,
        worktreeAware: true,
      },
      models: [
        {
          id: 'alpha-pro',
          baseModelId: 'alpha-pro',
          displayName: 'Alpha Pro',
          harnessId: 'agy',
          supportsThinking: true,
          efforts: [
            { level: 'low', label: 'Low', resolvedModelId: 'alpha-pro-low' },
            { level: 'high', label: 'High', resolvedModelId: 'alpha-pro-high' },
          ],
        },
      ],
      scannedAt: now,
    },
  ];

  const sessions: Session[] = [
    {
      id: 'sess_q_main',
      botId: TINA_SYSTEM_BOT_ID,
      itemId: null,
      projectId: null,
      kind: 'bot_main',
      title: 'Tina · Main',
      harnessId: 'agy',
      modelId: 'alpha-pro',
      thinkingLevel: 'high',
      worktreePath: '/workspace/tina',
      branchName: 'main',
      jsonlPath: '/data/transcripts/sess_q_main.jsonl',
      parentSessionId: null,
      forkFromTurnId: null,
      externalSessionId: 'ext_main_1',
      handoffSummary: null,
      status: 'idle',
      createdAt: now,
      updatedAt: now,
      lastActivityAt: now,
      archivedAt: null,
    },
    {
      id: 'sess_q_item',
      botId: TINA_SYSTEM_BOT_ID,
      itemId: 'item_q_1',
      projectId: null,
      kind: 'item_primary',
      title: 'Item Thread',
      harnessId: 'agy',
      modelId: 'alpha-pro',
      thinkingLevel: 'high',
      worktreePath: '/workspace/tina',
      branchName: 'main',
      jsonlPath: '/data/transcripts/sess_q_item.jsonl',
      parentSessionId: null,
      forkFromTurnId: null,
      externalSessionId: 'ext_item_1',
      handoffSummary: null,
      status: 'streaming',
      createdAt: now,
      updatedAt: now,
      lastActivityAt: now,
      archivedAt: null,
    },
  ];

  const items: Item[] = [
    {
      id: 'item_q_1',
      projectId: null,
      title: 'Queue Item Task',
      summary: 'Test queue card inside Item pane',
      status: 'in_progress',
      priority: 'normal',
      ownerBotId: TINA_SYSTEM_BOT_ID,
      assigneeBotId: TINA_SYSTEM_BOT_ID,
      parentItemId: null,
      sourceChannel: null,
      sourceRef: null,
      version: 1,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    },
  ];

  const turnsBySession: Record<string, TranscriptTurnSummary[]> = {
    sess_q_main: [
      {
        turnId: 'turn_interrupted_prev',
        role: 'assistant',
        content: '已经分析了前两个模块，正在检查第三个模块…',
        reasoning: '先看控制面再看前端。',
        thinkingDurationMs: 600,
        aborted: true,
        interrupted: true,
        timestamp: now,
      },
    ],
    sess_q_item: [],
  };

  const queuesBySession: Record<string, QueuedMessage[]> = {
    sess_q_main: [],
    sess_q_item: [],
  };

  let listener: ((env: DaemonEventEnvelope) => void) | null = null;

  const emit = (event: DaemonEventEnvelope['event']) => {
    listener?.({
      seq: seq++,
      timestamp: new Date().toISOString(),
      event,
    });
  };

  const client: TinaDaemonClientLike = {
    httpUrl: 'http://127.0.0.1:17599',
    wsUrl: 'ws://127.0.0.1:17599/ws',
    init: vi.fn(async () => ({
      httpUrl: 'http://127.0.0.1:17599',
      wsUrl: 'ws://127.0.0.1:17599/ws',
    })),
    subscribeEvents: vi.fn((onEvent, onState) => {
      listener = onEvent;
      onState?.('connected' as ConnectionState);
      return () => {
        listener = null;
      };
    }),
    call: vi.fn(async <M extends RpcMethodName>(method: M, params?: unknown) => {
      calls.push({ method, params });
      switch (method) {
        case 'projects.list':
          return { projects: [] } as RpcMethodMap[M]['result'];
        case 'bots.list':
          return { bots } as RpcMethodMap[M]['result'];
        case 'sessions.list':
          return { sessions: sessions.map((s) => ({ ...s })) } as RpcMethodMap[M]['result'];
        case 'sessions.history': {
          const { sessionId } = params as { sessionId: string };
          return {
            sessionId,
            activeTurns: [...(turnsBySession[sessionId] ?? [])],
          } as RpcMethodMap[M]['result'];
        }
        case 'sessions.queueList': {
          const { sessionId } = params as { sessionId: string };
          return {
            sessionId,
            queue: [...(queuesBySession[sessionId] ?? [])],
          } as RpcMethodMap[M]['result'];
        }
        case 'sessions.send': {
          const p = params as {
            sessionId: string;
            prompt: string;
            attachments?: Array<{ path: string; mimeType?: string }>;
            deliveryMode?: 'queue' | 'interrupt';
          };
          const sess = sessions.find((s) => s.id === p.sessionId)!;
          if (sess.status === 'streaming' && p.deliveryMode !== 'interrupt') {
            const queueItem: QueuedMessage = {
              queueId: `q_${qCounter++}`,
              sessionId: p.sessionId,
              content: p.prompt,
              ...(p.attachments ? { attachments: p.attachments } : {}),
              createdAt: new Date().toISOString(),
            };
            queuesBySession[p.sessionId] = [
              ...(queuesBySession[p.sessionId] ?? []),
              queueItem,
            ];
            emit({
              type: 'session.queue_updated',
              sessionId: p.sessionId,
              queue: [...queuesBySession[p.sessionId]!],
            });
            return {
              session: { ...sess },
              queued: true,
              queueItem,
              queueLength: queuesBySession[p.sessionId]!.length,
            } as RpcMethodMap[M]['result'];
          }
          return {
            session: { ...sess },
            turn: {
              turnId: 'turn_normal',
              workerId: 'wrk_1',
              text: 'Done',
              aborted: false,
            },
          } as RpcMethodMap[M]['result'];
        }
        case 'sessions.queueRemove': {
          const p = params as { sessionId: string; queueId: string };
          queuesBySession[p.sessionId] = (queuesBySession[p.sessionId] ?? []).filter(
            (q) => q.queueId !== p.queueId,
          );
          emit({
            type: 'session.queue_updated',
            sessionId: p.sessionId,
            queue: [...queuesBySession[p.sessionId]!],
          });
          return {
            sessionId: p.sessionId,
            removed: true,
            queue: [...queuesBySession[p.sessionId]!],
          } as RpcMethodMap[M]['result'];
        }
        case 'sessions.queueInterruptNow': {
          const p = params as { sessionId: string; queueId: string };
          const list = queuesBySession[p.sessionId] ?? [];
          const target = list.find((q) => q.queueId === p.queueId)!;
          queuesBySession[p.sessionId] = list.filter((q) => q.queueId !== p.queueId);
          emit({
            type: 'session.queue_updated',
            sessionId: p.sessionId,
            queue: [...queuesBySession[p.sessionId]!],
          });
          return {
            session: sessions.find((s) => s.id === p.sessionId)!,
            interrupted: true,
            queueItem: target,
            queue: [...queuesBySession[p.sessionId]!],
          } as RpcMethodMap[M]['result'];
        }
        case 'sessions.stop':
          return { stopped: true, workerIds: ['wrk_1'] } as RpcMethodMap[M]['result'];
        case 'items.list':
          return { items } as RpcMethodMap[M]['result'];
        case 'items.events': {
          const { itemId } = params as { itemId: string };
          return {
            item: items.find((i) => i.id === itemId) ?? items[0]!,
            events: [],
            approvals: [],
          } as RpcMethodMap[M]['result'];
        }
        case 'items.comment': {
          const { itemId, content } = params as { itemId: string; content: string };
          return {
            item: items.find((i) => i.id === itemId) ?? items[0]!,
            event: {
              id: `ievt_${Date.now()}`,
              itemId,
              kind: 'owner_comment',
              authorRole: 'owner',
              authorBotId: null,
              linkedSessionId: null,
              content,
              metadata: null,
              createdAt: now,
            },
            wakeTriggered: true,
          } as RpcMethodMap[M]['result'];
        }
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

  return { client, calls, emit, sessions, queuesBySession };
}

describe('Default queueing, queue card UI, and interrupt-now interactions (Center & Right Item panes)', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('keeps composer enabled while streaming, shows Stop + Queue Send buttons when typing, enqueues on Enter, renders queue card with interrupt-now & remove, and hides card when empty', async () => {
    const user = userEvent.setup();
    const { client, calls, emit, sessions } = createQueueMockClient();
    render(<App client={client} />);

    // 1. Interrupted persisted turn shows subtle "已中断" badge alongside partial text
    const interruptedTurn = await screen.findByTestId('assistant-turn-turn_interrupted_prev');
    expect(within(interruptedTurn).getByTestId('turn-interrupted-badge-turn_interrupted_prev')).toHaveTextContent(
      '已中断',
    );
    expect(interruptedTurn).toHaveTextContent('已经分析了前两个模块');

    // 2. Empty queue -> queue card completely hidden (zero footprint)
    expect(screen.queryByTestId('queued-messages-card')).not.toBeInTheDocument();

    // 3. Simulate active streaming on main session
    sessions[0]!.status = 'streaming';
    act(() => {
      emit({
        type: 'worker.status',
        workerId: 'wrk_live_1',
        sessionId: 'sess_q_main',
        status: 'running',
      });
      emit({
        type: 'session.delta',
        sessionId: 'sess_q_main',
        turnId: 'turn_live_1',
        text: '正在输出中…',
      });
    });

    // Running + empty input -> Stop button visible, Queue Send hidden
    expect(await screen.findByTestId('stop-generation-btn')).toBeInTheDocument();
    expect(screen.queryByTestId('queue-send-btn')).not.toBeInTheDocument();

    // Composer textarea is NEVER disabled while streaming
    const composer = screen.getByLabelText('Message composer');
    expect(composer).not.toBeDisabled();

    // Running + non-empty input -> BOTH Stop and Queue Send buttons appear simultaneously
    fireEvent.change(composer, { target: { value: '第一条排队消息' } });
    expect(screen.getByTestId('stop-generation-btn')).toBeInTheDocument();
    expect(screen.getByTestId('queue-send-btn')).toBeInTheDocument();

    // Press Enter -> enqueues safely without interrupting current generation
    fireEvent.keyDown(composer, { key: 'Enter' });

    const card = await screen.findByTestId('queued-messages-card');
    expect(within(card).getByTestId('queued-messages-header')).toHaveTextContent('排队中 · 1 条');
    expect(card).toHaveTextContent('第一条排队消息');
    expect(composer).toHaveValue('');

    // Enqueue a second message via Queue Send button
    fireEvent.change(composer, { target: { value: '第二条紧急插队消息' } });
    await user.click(screen.getByTestId('queue-send-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('queued-messages-header')).toHaveTextContent('排队中 · 2 条');
    });
    expect(screen.getByTestId('queued-messages-card')).toHaveTextContent('第二条紧急插队消息');

    // Click "立即插队" on item #2 (q_2) -> calls sessions.queueInterruptNow
    await user.click(screen.getByTestId('queued-messages-interrupt-q_2'));
    await waitFor(() => {
      expect(calls).toContainEqual({
        method: 'sessions.queueInterruptNow',
        params: { sessionId: 'sess_q_main', queueId: 'q_2' },
      });
      expect(screen.getByTestId('queued-messages-header')).toHaveTextContent('排队中 · 1 条');
    });

    // Click "移除" on remaining item (q_1) -> calls sessions.queueRemove & hides card completely
    await user.click(screen.getByTestId('queued-messages-remove-q_1'));
    await waitFor(() => {
      expect(calls).toContainEqual({
        method: 'sessions.queueRemove',
        params: { sessionId: 'sess_q_main', queueId: 'q_1' },
      });
      expect(screen.queryByTestId('queued-messages-card')).not.toBeInTheDocument();
    });
  });

  it('keeps RightItemsPane as a clean comment & silent-wake board without pseudo-session stop/queue controls', async () => {
    const user = userEvent.setup();
    const { client, calls } = createQueueMockClient();
    render(<App client={client} />);

    // Open Item detail view
    const itemCard = await screen.findByText('Queue Item Task');
    await user.click(itemCard);

    const itemComposer = await screen.findByLabelText('对这个待办留言或下达调整指令');
    expect(itemComposer).not.toBeDisabled();
    // RightItemsPane no longer has pseudo-session stop/queue chrome
    expect(screen.queryByTestId('item-stop-generation-btn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('item-queue-send-btn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('item-queued-messages-card')).not.toBeInTheDocument();

    // Submitting a comment calls items.comment immediately and shows Tina wake indicator
    fireEvent.change(itemComposer, { target: { value: '补充一条待办调整指令' } });
    fireEvent.keyDown(itemComposer, { key: 'Enter' });

    await waitFor(() => {
      expect(calls).toContainEqual({
        method: 'items.comment',
        params: { itemId: 'item_q_1', content: '补充一条待办调整指令' },
      });
    });
    expect(await screen.findByText('补充一条待办调整指令')).toBeInTheDocument();
    expect(screen.getByTestId('item-tina-wake-indicator')).toHaveTextContent(
      'Tina 正在处理…',
    );
  });
});
