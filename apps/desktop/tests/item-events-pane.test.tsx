import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
  type TranscriptTurnSummary,
} from '@tina/core';
import { App } from '../src/App.js';
import type {
  ConnectionState,
  TinaDaemonClientLike,
} from '../src/lib/daemon-client.js';

function createItemEventsPaneMockClient() {
  const now = '2026-12-31T10:30:00.000Z';

  const bots: Bot[] = [
    {
      id: TINA_SYSTEM_BOT_ID,
      slug: 'tina',
      name: 'Tina',
      role: 'coordinator',
      description: 'Built-in coordinator',
      avatar: null,
      defaultHarnessId: 'mock',
      defaultModelId: 'mock-pro',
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
    {
      id: 'bot_jace',
      slug: 'jace',
      name: '杰斯',
      role: 'specialist',
      description: '全栈开发专家',
      avatar: null,
      defaultHarnessId: 'mock',
      defaultModelId: 'mock-pro',
      defaultThinkingLevel: 'medium',
      soulPath: '/data/memory/bots/jace/SOUL.md',
      memoryPath: '/data/memory/bots/jace/MEMORY.md',
      maxHops: 6,
      tokenBudget: 120000,
      isSystem: false,
      isBuiltin: false,
      createdAt: now,
      updatedAt: now,
    },
  ];

  const harnesses: HarnessDescriptor[] = [
    {
      id: 'mock',
      name: 'Simulator',
      available: true,
      version: '1.0.0',
      binaryPath: '/usr/local/bin/mock',
      capabilities: {
        nativeResume: true,
        hotModelSwitch: true,
        streaming: true,
        thinkingLevels: ['low', 'medium', 'high'],
        structuredEvents: true,
        worktreeAware: true,
      },
      models: [
        {
          id: 'mock-pro',
          baseModelId: 'mock-pro',
          displayName: 'Mock Pro',
          harnessId: 'mock',
          supportsThinking: true,
          efforts: [{ level: 'high', label: 'High' }],
        },
      ],
      scannedAt: now,
    },
  ];

  const items: Item[] = [
    {
      id: 'item_active_1',
      projectId: null,
      title: '制作 Hello World 交互演示页',
      summary: '交付静态 HTML 页面与响应式主题样式',
      status: 'in_progress',
      priority: 'high',
      ownerBotId: TINA_SYSTEM_BOT_ID,
      assigneeBotId: 'bot_jace',
      parentItemId: null,
      sourceChannel: null,
      sourceRef: null,
      version: 2,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    },
    {
      id: 'item_done_1',
      projectId: null,
      title: '已完成的数据迁移归档',
      summary: '历史已完成任务，仍支持追问与重开',
      status: 'done',
      priority: 'normal',
      ownerBotId: TINA_SYSTEM_BOT_ID,
      assigneeBotId: 'bot_jace',
      parentItemId: null,
      sourceChannel: null,
      sourceRef: null,
      version: 3,
      createdAt: now,
      updatedAt: now,
      completedAt: now,
    },
  ];

  const sessions: Session[] = [
    {
      id: 'sess_tina_main',
      botId: TINA_SYSTEM_BOT_ID,
      itemId: null,
      projectId: null,
      kind: 'bot_main',
      title: 'Tina · Main',
      harnessId: 'mock',
      modelId: 'mock-pro',
      thinkingLevel: 'high',
      worktreePath: null,
      branchName: null,
      jsonlPath: '/data/transcripts/sess_tina_main.jsonl',
      parentSessionId: null,
      forkFromTurnId: null,
      externalSessionId: null,
      status: 'idle',
      createdAt: now,
      updatedAt: now,
      lastActivityAt: now,
    },
    {
      id: 'sess_jace_work_1',
      botId: 'bot_jace',
      itemId: 'item_active_1',
      projectId: null,
      kind: 'item_primary',
      title: '杰斯 · 制作 Hello World 交互演示页',
      harnessId: 'mock',
      modelId: 'mock-pro',
      thinkingLevel: 'medium',
      worktreePath: '/workspace/tina',
      branchName: 'tina/hello-world',
      jsonlPath: '/data/transcripts/sess_jace_work_1.jsonl',
      parentSessionId: null,
      forkFromTurnId: null,
      externalSessionId: null,
      status: 'idle',
      createdAt: now,
      updatedAt: now,
      lastActivityAt: now,
    },
  ];

  const turnsBySession: Record<string, TranscriptTurnSummary[]> = {
    sess_tina_main: [
      {
        turnId: 'turn_main_1',
        role: 'assistant',
        content: '已立项交给杰斯开发，进度和交付链接请查看右侧待办。',
        timestamp: now,
      },
    ],
    sess_jace_work_1: [
      {
        turnId: 'turn_jace_1',
        role: 'user',
        content: '请开发 hello-world.html 并自测响应式布局。',
        timestamp: now,
      },
      {
        turnId: 'turn_jace_1',
        role: 'assistant',
        content: '我是杰斯，已完成 hello-world.html 的开发和样式打磨！',
        timestamp: now,
      },
    ],
  };

  const itemEventsByItem: Record<string, ItemEvent[]> = {
    item_active_1: [
      {
        id: 'ievt_1_created',
        itemId: 'item_active_1',
        kind: 'created',
        authorRole: 'system',
        authorBotId: TINA_SYSTEM_BOT_ID,
        linkedSessionId: null,
        content: '已创建待办「制作 Hello World 交互演示页」',
        metadata: null,
        createdAt: '2026-12-31T10:30:00.000Z',
      },
      {
        id: 'ievt_2_dispatched',
        itemId: 'item_active_1',
        kind: 'dispatched',
        authorRole: 'tina',
        authorBotId: 'bot_jace',
        linkedSessionId: 'sess_jace_work_1',
        content: '已派发给 **杰斯** 开发静态演示页面。',
        metadata: { botName: '杰斯', sessionId: 'sess_jace_work_1' },
        createdAt: '2026-12-31T10:31:00.000Z',
      },
      {
        id: 'ievt_3_deliverable',
        itemId: 'item_active_1',
        kind: 'deliverable',
        authorRole: 'tina',
        authorBotId: TINA_SYSTEM_BOT_ID,
        linkedSessionId: null,
        content:
          '### 交付清单\n\n- 预览文件：[hello-world.html](file:///workspace/hello-world.html)\n- 样式规范：**Warm Paper + Graphite**',
        metadata: null,
        createdAt: '2026-12-31T10:35:00.000Z',
      },
    ],
    item_done_1: [
      {
        id: 'ievt_done_1',
        itemId: 'item_done_1',
        kind: 'created',
        authorRole: 'system',
        authorBotId: TINA_SYSTEM_BOT_ID,
        linkedSessionId: null,
        content: '已创建待办「已完成的数据迁移归档」',
        metadata: null,
        createdAt: '2026-12-31T09:00:00.000Z',
      },
      {
        id: 'ievt_done_2',
        itemId: 'item_done_1',
        kind: 'status_changed',
        authorRole: 'system',
        authorBotId: null,
        linkedSessionId: null,
        content: '状态变更：进行中 (in_progress) → 已完成 (done)',
        metadata: { fromStatus: 'in_progress', toStatus: 'done' },
        createdAt: '2026-12-31T09:30:00.000Z',
      },
    ],
  };

  let listener: ((env: DaemonEventEnvelope) => void) | null = null;
  let seq = 1;
  const calls: Array<{ method: string; params: unknown }> = [];

  const emit = (event: DaemonEventEnvelope['event']) => {
    listener?.({
      seq: seq++,
      timestamp: new Date().toISOString(),
      event,
    });
  };

  const client: TinaDaemonClientLike = {
    httpUrl: 'http://127.0.0.1:17621',
    wsUrl: 'ws://127.0.0.1:17621/ws',
    init: vi.fn(async () => ({
      httpUrl: 'http://127.0.0.1:17621',
      wsUrl: 'ws://127.0.0.1:17621/ws',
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
          return { sessions } as RpcMethodMap[M]['result'];
        case 'sessions.get': {
          const { sessionId } = params as { sessionId: string };
          return {
            session: sessions.find((s) => s.id === sessionId)!,
          } as RpcMethodMap[M]['result'];
        }
        case 'sessions.history': {
          const { sessionId } = params as { sessionId: string };
          return {
            sessionId,
            activeTurns: [...(turnsBySession[sessionId] ?? [])],
          } as RpcMethodMap[M]['result'];
        }
        case 'sessions.queueList': {
          const { sessionId } = params as { sessionId: string };
          return { sessionId, queue: [] } as RpcMethodMap[M]['result'];
        }
        case 'items.list':
          return { items } as RpcMethodMap[M]['result'];
        case 'items.events': {
          const { itemId } = params as { itemId: string };
          return {
            item: items.find((i) => i.id === itemId) ?? items[0]!,
            events: [...(itemEventsByItem[itemId] ?? [])],
            approvals: [],
          } as RpcMethodMap[M]['result'];
        }
        case 'items.comment': {
          const { itemId, content, attachments } = params as {
            itemId: string;
            content: string;
            attachments?: Array<{ path: string; mimeType?: string }>;
          };
          const createdEvt: ItemEvent = {
            id: `ievt_owner_${calls.length}`,
            itemId,
            kind: 'owner_comment',
            authorRole: 'owner',
            authorBotId: null,
            linkedSessionId: null,
            content,
            metadata: attachments?.length ? { attachments } : null,
            createdAt: new Date().toISOString(),
          };
          itemEventsByItem[itemId] = [...(itemEventsByItem[itemId] ?? []), createdEvt];
          emit({ type: 'item.event_created', itemId, event: createdEvt });
          emit({ type: 'item.tina_wake_status', itemId, status: 'running' });
          return {
            item: items.find((i) => i.id === itemId) ?? items[0]!,
            event: createdEvt,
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

  return { client, calls, emit };
}

describe('RightItemsPane pure item_events stream, sub-Bot session jump capsule, and silent Tina comment flow', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('renders item_events timeline with Markdown, jumps to specialist Bot session on capsule click, sends items.comment with silent Tina reply, and allows commenting on done Items', async () => {
    const user = userEvent.setup();
    const { client, calls, emit } = createItemEventsPaneMockClient();
    render(<App client={client} />);

    const right = await screen.findByTestId('right-items-pane');
    const center = await screen.findByTestId('center-chat-pane');

    // 1. Open active Item -> calls items.events (never sessions.dispatch!)
    await user.click(await within(right).findByText('制作 Hello World 交互演示页'));
    const thread = await within(right).findByTestId('item-detail-thread');

    await waitFor(() => {
      expect(calls.some((c) => c.method === 'items.events')).toBe(true);
    });
    expect(calls.some((c) => c.method === 'sessions.dispatch')).toBe(false);

    // 2. Verify created row, dispatched card with capsule, and deliverable Markdown rendering
    expect(
      await within(thread).findByText('已创建待办「制作 Hello World 交互演示页」'),
    ).toBeInTheDocument();
    expect(
      within(thread).getByRole('heading', { level: 3, name: '交付清单' }),
    ).toBeInTheDocument();
    expect(within(thread).getByRole('link', { name: 'hello-world.html' })).toHaveAttribute(
      'data-link-kind',
      'file',
    );

    // 3. Click "查看 杰斯 工作会话" capsule -> switches CenterChatPane to Jace's work session
    const jumpCapsule = within(thread).getByTestId('jump-bot-session-sess_jace_work_1');
    expect(jumpCapsule).toHaveTextContent('查看 杰斯 工作会话');
    await user.click(jumpCapsule);

    await waitFor(() => {
      expect(
        within(center).getByText('我是杰斯，已完成 hello-world.html 的开发和样式打磨！'),
      ).toBeInTheDocument();
    });

    // 4. Send comment from right pane composer -> calls items.comment, shows right bubble & silent wake indicator
    const composer = within(right).getByLabelText('对这个待办留言或下达调整指令');
    expect(composer).toHaveAttribute(
      'placeholder',
      '对这个待办留言或下达调整指令，将由 Tina 接手处理…',
    );
    fireEvent.change(composer, { target: { value: '帮我确认一下暗色模式对比度。' } });
    fireEvent.click(within(right).getByTestId('item-send-btn'));

    await waitFor(() => {
      expect(calls).toContainEqual({
        method: 'items.comment',
        params: {
          itemId: 'item_active_1',
          content: '帮我确认一下暗色模式对比度。',
        },
      });
    });

    const ownerBubble = (await within(thread).findByText('帮我确认一下暗色模式对比度。')).closest(
      '[data-role="owner"]',
    );
    expect(ownerBubble).toBeInTheDocument();
    expect(within(thread).getByTestId('item-tina-wake-indicator')).toHaveTextContent(
      'Tina 正在处理…',
    );

    // Simulate Tina silent reply arriving via item.event_created + idle wake status
    emit({
      type: 'item.event_created',
      itemId: 'item_active_1',
      event: {
        id: 'ievt_tina_reply_1',
        itemId: 'item_active_1',
        kind: 'tina_reply',
        authorRole: 'tina',
        authorBotId: TINA_SYSTEM_BOT_ID,
        linkedSessionId: null,
        content: '已复核暗色模式 **Graphite** 对比度，正文与卡片层次达标。',
        metadata: null,
        createdAt: new Date().toISOString(),
      },
    });
    emit({
      type: 'item.tina_wake_status',
      itemId: 'item_active_1',
      status: 'idle',
    });

    await waitFor(() => {
      expect(within(thread).getByText('Graphite')).toBeInTheDocument();
      expect(within(thread).queryByTestId('item-tina-wake-indicator')).not.toBeInTheDocument();
    });

    // 5. Navigate back, expand Done group, open `done` Item -> composer stays fully enabled and submits via items.comment
    await user.click(within(right).getByRole('button', { name: 'Back to Items' }));
    await user.click(within(right).getByRole('button', { name: /已完成/i }));
    await user.click(await within(right).findByText('已完成的数据迁移归档'));

    const doneComposer = await within(right).findByLabelText('对这个待办留言或下达调整指令');
    expect(doneComposer).not.toBeDisabled();
    fireEvent.change(doneComposer, { target: { value: '请帮我复盘迁移耗时并按需重开。' } });
    fireEvent.click(within(right).getByTestId('item-send-btn'));

    await waitFor(() => {
      expect(calls).toContainEqual({
        method: 'items.comment',
        params: {
          itemId: 'item_done_1',
          content: '请帮我复盘迁移耗时并按需重开。',
        },
      });
    });
    expect(
      await within(right).findByText('请帮我复盘迁移耗时并按需重开。'),
    ).toBeInTheDocument();
  });

  it('resolves jump capsule Bot name from linkedSessionId owner (never authorBotId Tina) and never shows legacy blind-sync bar in CenterChatPane', async () => {
    const user = userEvent.setup();
    const { client, calls, emit } = createItemEventsPaneMockClient();
    render(<App client={client} />);

    const right = await screen.findByTestId('right-items-pane');
    const center = await screen.findByTestId('center-chat-pane');

    // Open active Item in right pane
    await user.click(await within(right).findByText('制作 Hello World 交互演示页'));
    const thread = await within(right).findByTestId('item-detail-thread');

    // Push a `dispatched` event whose `authorBotId` is Tina (`bot_tina`) and metadata has NO botName,
    // while `linkedSessionId` belongs to specialist Bot 杰斯 (`sess_jace_work_1`).
    emit({
      type: 'item.event_created',
      itemId: 'item_active_1',
      event: {
        id: 'ievt_dispatched_by_tina_to_jace',
        itemId: 'item_active_1',
        kind: 'dispatched',
        authorRole: 'tina',
        authorBotId: TINA_SYSTEM_BOT_ID,
        linkedSessionId: 'sess_jace_work_1',
        content: 'Tina 已将任务派发给杰斯处理。',
        metadata: null,
        createdAt: '2026-12-31T10:36:00.000Z',
      },
    });

    const tinaAuthoredDispatchCard = await within(thread).findByTestId(
      'item-event-ievt_dispatched_by_tina_to_jace',
    );
    const capsuleBtn = within(tinaAuthoredDispatchCard).getByTestId(
      'jump-bot-session-sess_jace_work_1',
    );
    expect(capsuleBtn).toHaveTextContent('查看 杰斯 工作会话');
    expect(capsuleBtn).not.toHaveTextContent('查看 Tina 工作会话');
    expect(tinaAuthoredDispatchCard).toHaveTextContent('派发 · 杰斯');

    // CenterChatPane must NOT render any legacy blind-sync strip when an Item is open on the right
    expect(within(center).queryByText(/Syncing messages to Item/i)).not.toBeInTheDocument();
    expect(within(center).queryByText(/Pause sync/i)).not.toBeInTheDocument();
    expect(within(center).queryByText(/正将对话同步至待办/)).not.toBeInTheDocument();
    expect(within(center).queryByText(/暂停同步/)).not.toBeInTheDocument();
    expect(within(center).queryByText(/关联此待办/)).not.toBeInTheDocument();

    // Sending a normal chat message in CenterChatPane must NOT blindly attach `linkedItemId`
    const centerComposer = within(center).getByLabelText('Message composer') as HTMLTextAreaElement;
    fireEvent.change(centerComposer, { target: { value: '顺便问一下今天天气怎么样' } });
    fireEvent.click(within(center).getByRole('button', { name: 'Send message' }));

    await waitFor(() => {
      const sendCall = calls.find((c) => c.method === 'sessions.send');
      expect(sendCall).toBeDefined();
      expect((sendCall?.params as Record<string, unknown>)?.['linkedItemId']).toBeUndefined();
    });
  });
});
