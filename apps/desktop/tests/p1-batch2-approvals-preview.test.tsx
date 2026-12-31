import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  JsonRpcErrorCode,
  TINA_SYSTEM_BOT_ID,
  type Approval,
  type Bot,
  type DaemonEventEnvelope,
  type HarnessDescriptor,
  type Item,
  type Project,
  type RpcMethodMap,
  type RpcMethodName,
  type Session,
} from '@tina/core';
import { App } from '../src/App.js';
import {
  DaemonRpcError,
  type ConnectionState,
  type TinaDaemonClientLike,
} from '../src/lib/daemon-client.js';

function createStep2BMockClient() {
  const now = '2026-12-31T09:00:00.000Z';
  const projects: Project[] = [
    {
      id: 'proj_demo',
      name: 'Demo Repo',
      rootPath: '/workspace/demo-repo',
      defaultBranch: 'main',
      gitRemote: null,
      createdAt: now,
      updatedAt: now,
    },
  ];
  const bots: Bot[] = [
    {
      id: TINA_SYSTEM_BOT_ID,
      slug: 'tina',
      name: 'Tina',
      role: 'coordinator',
      description: 'Coordinator',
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
      id: 'sess_wt_1',
      botId: TINA_SYSTEM_BOT_ID,
      itemId: 'item_conflict_1',
      projectId: 'proj_demo',
      kind: 'bot_main',
      title: 'Tina · Main',
      harnessId: 'mock',
      modelId: 'mock-fast',
      thinkingLevel: 'medium',
      worktreePath: '/workspace/demo-repo-wt-1',
      branchName: 'tina/item-1',
      jsonlPath: '/data/transcripts/sess_wt_1.jsonl',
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
      id: 'item_conflict_1',
      title: 'Deploy Production Release',
      summary: 'Waiting for owner approval',
      projectId: 'proj_demo',
      ownerBotId: TINA_SYSTEM_BOT_ID,
      assigneeBotId: null,
      parentItemId: null,
      status: 'needs_you',
      priority: 'high',
      sourceChannel: null,
      sourceRef: null,
      version: 1,
      createdAt: now,
      updatedAt: now,
      closedAt: null,
    },
  ];
  let approvals: Approval[] = [
    {
      id: 'apr_conflict_1',
      itemId: 'item_conflict_1',
      sessionId: 'sess_wt_1',
      botId: TINA_SYSTEM_BOT_ID,
      kind: 'decision',
      title: 'Confirm rollout strategy',
      prompt: 'Choose rollout percentage',
      options: [
        { id: 'canary', label: 'Canary 10%', style: 'primary' },
        { id: 'full', label: 'Full 100%', style: 'secondary' },
      ],
      recommendedOptionId: 'canary',
      selectionMode: 'single',
      selectedOptionId: null,
      selectedOptionIds: [],
      userNote: null,
      status: 'pending',
      metadata: null,
      createdAt: now,
      resolvedAt: null,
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

  const previewReadFileCalls: Array<{ path: string; baseDir?: string; sessionId?: string }> = [];
  const callCounts: Record<string, number> = {};

  const client: TinaDaemonClientLike = {
    httpUrl: 'http://127.0.0.1:17632',
    wsUrl: 'ws://127.0.0.1:17632/ws',
    init: vi.fn(async () => ({
      httpUrl: 'http://127.0.0.1:17632',
      wsUrl: 'ws://127.0.0.1:17632/ws',
    })),
    subscribeEvents: vi.fn((_onEvent: (env: DaemonEventEnvelope) => void, onState) => {
      onState?.('connected' as ConnectionState);
      return () => {};
    }),
    call: vi.fn(async <M extends RpcMethodName>(method: M, params?: unknown) => {
      callCounts[method] = (callCounts[method] ?? 0) + 1;
      switch (method) {
        case 'projects.list':
          return { projects } as RpcMethodMap[M]['result'];
        case 'bots.list':
          return { bots } as RpcMethodMap[M]['result'];
        case 'sessions.list':
          return { sessions } as RpcMethodMap[M]['result'];
        case 'sessions.history':
          return {
            sessionId: (params as { sessionId: string }).sessionId,
            activeTurns: [
              {
                turnId: 'turn_rel_chip',
                role: 'assistant',
                content: 'Updated `src/app.ts` in the worktree.',
                timestamp: now,
              },
            ],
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
            events: [],
            approvals,
          } as RpcMethodMap[M]['result'];
        case 'approvals.list':
          return { approvals } as RpcMethodMap[M]['result'];
        case 'approvals.resolve': {
          // Simulate another window having already resolved this approval (CONFLICT -32002)
          approvals = approvals.map((a) =>
            a.id === 'apr_conflict_1'
              ? { ...a, status: 'resolved', selectedOptionId: 'full', resolvedAt: now }
              : a,
          );
          items = items.map((i) =>
            i.id === 'item_conflict_1' ? { ...i, status: 'in_progress', version: 2 } : i,
          );
          throw new DaemonRpcError(
            JsonRpcErrorCode.OPTIMISTIC_LOCK_CONFLICT,
            'Approval apr_conflict_1 is already resolved',
          );
        }
        case 'preview.readFile': {
          const p = params as { path: string; baseDir?: string; sessionId?: string };
          previewReadFileCalls.push(p);
          return {
            path: `${p.baseDir ?? ''}/${p.path}`,
            name: 'app.ts',
            mimeType: 'text/typescript',
            language: 'typescript',
            isBinary: false,
            sizeBytes: 32,
            content: 'export const ok = true;\n',
          } as RpcMethodMap[M]['result'];
        }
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

  return { client, callCounts, previewReadFileCalls };
}

describe('P1 #14 & #16 frontend approval conflict recovery and relative-path preview baseDir', () => {
  beforeEach(() => {
    window.localStorage.clear();
    delete window.tina;
  });

  it('P1 #14: gracefully handles approval CONFLICT (-32002), shows dismissible third-pane notice, and refreshes items/approvals/item_events', async () => {
    const user = userEvent.setup();
    const mock = createStep2BMockClient();

    render(<App client={mock.client} />);

    // Open the Needs you item
    const itemCard = await screen.findByText('Deploy Production Release');
    await user.click(itemCard);

    const canaryBtn = await screen.findByRole('button', { name: 'Canary 10%' });
    const itemsCallsBefore = mock.callCounts['items.list'] ?? 0;
    const approvalsCallsBefore = mock.callCounts['approvals.list'] ?? 0;
    const itemEventsCallsBefore = mock.callCounts['items.events'] ?? 0;

    // Click option -> backend throws -32002 CONFLICT
    await user.click(canaryBtn);

    // Must show restrained conflict notice in third pane without unhandled exception
    const notice = await screen.findByTestId('approval-conflict-notice');
    expect(notice.textContent).toContain('该决策已被其他窗口处理，已为你刷新最新状态');

    // Must refresh items, approvals, and item_events and display the latest resolved choice
    await waitFor(() => {
      expect(mock.callCounts['items.list'] ?? 0).toBeGreaterThan(itemsCallsBefore);
      expect(mock.callCounts['approvals.list'] ?? 0).toBeGreaterThan(approvalsCallsBefore);
      expect(mock.callCounts['items.events'] ?? 0).toBeGreaterThan(itemEventsCallsBefore);
    });
    expect(await screen.findByText('Full 100%')).toBeTruthy();

    // Notice can be dismissed manually
    await user.click(screen.getByRole('button', { name: '关闭提示' }));
    expect(screen.queryByTestId('approval-conflict-notice')).toBeNull();
  });

  it('P1 #16: passes sessionId and session worktree baseDir when opening relative file chip in PreviewSplitPane', async () => {
    const user = userEvent.setup();
    const mock = createStep2BMockClient();

    render(<App client={mock.client} />);

    // Click the extracted relative file chip `src/app.ts`
    const fileChip = await screen.findByRole('button', { name: /app\.ts/i });
    await user.click(fileChip);

    await waitFor(() => {
      expect(mock.previewReadFileCalls.length).toBeGreaterThanOrEqual(1);
    });

    expect(mock.previewReadFileCalls[0]).toEqual({
      path: 'src/app.ts',
      baseDir: '/workspace/demo-repo-wt-1',
      sessionId: 'sess_wt_1',
    });
  });
});
