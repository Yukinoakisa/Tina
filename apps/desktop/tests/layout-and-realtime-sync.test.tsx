import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TINA_SYSTEM_BOT_ID,
  type Bot,
  type DaemonEventEnvelope,
  type HarnessDescriptor,
  type Item,
  type RpcMethodMap,
  type RpcMethodName,
  type Session,
  type TranscriptTurnSummary,
} from '@tina/core';
import { App } from '../src/App.js';
import { MarkdownContent } from '../src/components/MarkdownContent.js';
import type {
  ConnectionState,
  TinaDaemonClientLike,
} from '../src/lib/daemon-client.js';

function createRealtimeAndLayoutMockClient() {
  const now = '2026-12-31T09:00:00.000Z';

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
  ];

  const harnesses: HarnessDescriptor[] = [
    {
      id: 'mock',
      name: 'Mock',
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

  const sessions: Session[] = [
    {
      id: 'sess_layout_main',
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
      jsonlPath: '/data/transcripts/sess_layout_main.jsonl',
      parentSessionId: null,
      forkFromTurnId: null,
      externalSessionId: null,
      status: 'idle',
      createdAt: now,
      updatedAt: now,
      lastActivityAt: now,
    },
  ];

  const longCommand =
    "grep -n -A 35 \"'items.create'\" packages/core/src/protocol/rpc.ts && echo " +
    'superlongunbrokenargumenttoken_'.repeat(12) +
    ' --verify-overflow-boundary-without-stretching-right-pane';

  const turnsBySession: Record<string, TranscriptTurnSummary[]> = {
    sess_layout_main: [
      {
        turnId: 'turn_long_cmd',
        role: 'assistant',
        content: '已完成长命令与宽表格渲染。',
        steps: [
          {
            id: 'step_think_1',
            kind: 'thinking',
            content: '检查容器 min-w-0 与 overflow-hidden 约束。',
            startedAt: now,
            endedAt: now,
            durationMs: 900,
            status: 'completed',
          },
          {
            id: 'step_long_tool',
            kind: 'tools',
            toolCalls: [
              {
                toolCallId: 'tc_long_cmd',
                toolName: 'run_command',
                status: 'completed',
                ok: true,
                inputSummary: longCommand,
                rawInput: { CommandLine: longCommand },
                outputSummary: 'A'.repeat(400),
                rawOutput: { stdout: 'B'.repeat(400) },
                durationMs: 140,
              },
            ],
            startedAt: now,
            endedAt: now,
            durationMs: 140,
            status: 'completed',
          },
        ],
        timestamp: now,
      },
    ],
  };

  let listener: ((env: DaemonEventEnvelope) => void) | null = null;
  let seq = 1;

  const client: TinaDaemonClientLike = {
    httpUrl: 'http://127.0.0.1:17609',
    wsUrl: 'ws://127.0.0.1:17609/ws',
    init: vi.fn(async () => ({
      httpUrl: 'http://127.0.0.1:17609',
      wsUrl: 'ws://127.0.0.1:17609/ws',
    })),
    subscribeEvents: vi.fn((onEvent, onState) => {
      listener = onEvent;
      onState?.('connected' as ConnectionState);
      return () => {
        listener = null;
      };
    }),
    call: vi.fn(async <M extends RpcMethodName>(method: M, params?: unknown) => {
      switch (method) {
        case 'projects.list':
          return { projects: [] } as RpcMethodMap[M]['result'];
        case 'bots.list':
          return { bots: bots.map((b) => ({ ...b })) } as RpcMethodMap[M]['result'];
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
          return { sessionId, queue: [] } as RpcMethodMap[M]['result'];
        }
        case 'items.list':
          return { items: [] } as RpcMethodMap[M]['result'];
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

  const emit = (event: DaemonEventEnvelope['event']) => {
    act(() => {
      listener?.({
        seq: seq++,
        timestamp: new Date().toISOString(),
        event,
      });
    });
  };

  return { client, emit, now };
}

describe('Layout overflow guards and real-time bot/item refresh', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('auto-refreshes left sidebar bots and right pane items on external daemon events without reload', async () => {
    const { client, emit, now } = createRealtimeAndLayoutMockClient();
    render(<App client={client} />);

    const sidebar = await screen.findByTestId('left-sidebar');
    const rightPane = await screen.findByTestId('right-items-pane');

    // External bots.create event -> bot immediately appears in left sidebar
    const createdBot: Bot = {
      id: 'bot_ext_jayce',
      slug: 'jayce',
      name: 'Jayce',
      role: 'specialist',
      description: 'Frontend engineer',
      avatar: null,
      defaultHarnessId: 'mock',
      defaultModelId: 'mock-pro',
      defaultThinkingLevel: 'high',
      soulPath: '/data/memory/bots/jayce/SOUL.md',
      memoryPath: '/data/memory/bots/jayce/MEMORY.md',
      maxHops: 6,
      tokenBudget: 120000,
      isSystem: false,
      isBuiltin: false,
      createdAt: now,
      updatedAt: now,
    };
    emit({ type: 'bot.created', bot: createdBot });
    expect(await within(sidebar).findByTestId('sidebar-bot-jayce')).toHaveTextContent('Jayce');

    // Duplicate bot.created event should never produce duplicate entries
    emit({ type: 'bot.created', bot: createdBot });
    expect(within(sidebar).getAllByTestId('sidebar-bot-jayce')).toHaveLength(1);

    // External bots.update event -> bot name updates in place
    emit({
      type: 'bot.updated',
      bot: { ...createdBot, name: 'Jayce UI' },
    });
    await waitFor(() => {
      expect(within(sidebar).getByTestId('sidebar-bot-jayce')).toHaveTextContent('Jayce UI');
    });

    // External session.created / session.updated / session.deleted under sub-bot
    const dispatchedSess: Session = {
      id: 'sess_ext_jayce_1',
      botId: createdBot.id,
      itemId: 'item_ext_1',
      projectId: null,
      kind: 'item_primary',
      title: 'Jayce · Delegated Feature',
      harnessId: 'mock',
      modelId: 'mock-pro',
      thinkingLevel: 'high',
      worktreePath: null,
      branchName: null,
      jsonlPath: '/data/transcripts/sess_ext_jayce_1.jsonl',
      parentSessionId: null,
      forkFromTurnId: null,
      externalSessionId: null,
      status: 'streaming',
      createdAt: now,
      updatedAt: now,
      lastActivityAt: now,
    };
    emit({ type: 'session.created', session: dispatchedSess });
    const jayceGroup = within(sidebar).getByTestId('sidebar-bot-jayce');
    expect(await within(jayceGroup).findByText('Jayce · Delegated Feature')).toBeInTheDocument();
    expect(within(jayceGroup).getByTitle('Generating')).toBeInTheDocument();

    emit({
      type: 'session.updated',
      session: { ...dispatchedSess, title: 'Jayce · Feature Done', status: 'idle' },
    });
    expect(await within(jayceGroup).findByText('Jayce · Feature Done')).toBeInTheDocument();
    expect(within(jayceGroup).queryByTitle('Generating')).not.toBeInTheDocument();

    emit({
      type: 'session.deleted',
      sessionId: dispatchedSess.id,
      botId: createdBot.id,
      itemId: dispatchedSess.itemId,
    });
    await waitFor(() => {
      expect(within(jayceGroup).queryByText('Jayce · Feature Done')).not.toBeInTheDocument();
    });

    // External bots.delete event -> bot disappears from left sidebar
    emit({ type: 'bot.deleted', botId: createdBot.id });
    await waitFor(() => {
      expect(within(sidebar).queryByTestId('sidebar-bot-jayce')).not.toBeInTheDocument();
    });

    // External items.create event -> item immediately appears in right pane
    const createdItem: Item = {
      id: 'item_ext_1',
      projectId: null,
      title: 'Realtime Synced Task',
      summary: 'Created by background coordinator',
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
    };
    emit({ type: 'item.created', item: createdItem });
    expect(await within(rightPane).findByText('Realtime Synced Task')).toBeInTheDocument();

    // External items.update event -> title/status updates cleanly
    emit({
      type: 'item.updated',
      item: { ...createdItem, title: 'Realtime Synced Task v2', status: 'needs_you', version: 2 },
    });
    expect(await within(rightPane).findByText('Realtime Synced Task v2')).toBeInTheDocument();
    expect(within(rightPane).getAllByText('Needs you')).toHaveLength(2);

    // External items.deleted event -> item disappears cleanly
    emit({ type: 'item.deleted', itemId: createdItem.id });
    await waitFor(() => {
      expect(within(rightPane).queryByText('Realtime Synced Task v2')).not.toBeInTheDocument();
    });
  });

  it('enforces single-scroll center pane layout, step row single-line truncation, and Markdown overflow containment', async () => {
    const user = userEvent.setup();
    const { client } = createRealtimeAndLayoutMockClient();
    render(<App client={client} />);

    const center = await screen.findByTestId('center-chat-pane');
    const scrollContainer = within(center).getByTestId('center-chat-scroll');
    const composerShell = within(center).getByTestId('center-chat-composer-shell');

    // Center pane shell locked to h-full min-h-0 min-w-0 overflow-hidden
    expect(center).toHaveClass('flex', 'flex-col', 'h-full', 'min-h-0', 'min-w-0', 'overflow-hidden');
    // Unique vertical scroll region
    expect(scrollContainer).toHaveClass(
      'flex-1',
      'min-h-0',
      'min-w-0',
      'overflow-y-auto',
      'overflow-x-hidden',
    );
    // Bottom composer anchored shrink-0
    expect(composerShell).toHaveClass('shrink-0', 'min-w-0');

    // Outer timeline toggle + inner long tool/thinking step rows strictly constrained to single-line truncate
    const turn = await within(center).findByTestId('assistant-turn-turn_long_cmd');
    const outerToggle = within(turn).getByTestId('turn-timeline-toggle');
    expect(outerToggle).toHaveClass('w-full', 'max-w-full', 'min-w-0', 'overflow-hidden');
    await user.click(outerToggle);

    const thinkToggle = within(turn).getByTestId('step-toggle-step_think_1');
    const toolToggle = within(turn).getByTestId('step-toggle-step_long_tool');

    for (const toggle of [thinkToggle, toolToggle]) {
      expect(toggle).toHaveClass('w-full', 'max-w-full', 'min-w-0', 'overflow-hidden');
      const truncated = toggle.querySelector('.truncate');
      expect(truncated).not.toBeNull();
      expect(truncated).toHaveClass('flex-1', 'min-w-0', 'truncate');
    }

    // Expanding long command tool reveals wrapped, horizontally-bounded <pre> boxes
    await user.click(toolToggle);
    const detail = await within(turn).findByTestId('tool-call-detail-tc_long_cmd');
    const preBlocks = detail.querySelectorAll('pre');
    expect(preBlocks.length).toBe(2);
    for (const pre of preBlocks) {
      expect(pre).toHaveClass('max-w-full', 'overflow-x-auto', 'whitespace-pre-wrap', 'break-words');
    }

    // MarkdownContent root guards against long spaceless tokens & wide tables
    const { container } = render(
      <MarkdownContent
        theme="light"
        content={`https://example.com/${'verylongsegment'.repeat(20)}`}
      />,
    );
    const proseRoot = container.firstElementChild as HTMLElement;
    expect(proseRoot).toHaveClass('min-w-0', 'max-w-full', 'overflow-x-hidden', 'break-words');
  });
});
