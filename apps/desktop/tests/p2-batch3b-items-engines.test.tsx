import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TINA_SYSTEM_BOT_ID,
  type Approval,
  type Bot,
  type CronJob,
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
import { findLatestActiveSessionForBot } from '../src/store/useTinaStore.js';

function createBatch3BMockClient() {
  const now = '2026-12-31T10:00:00.000Z';

  const bots: Bot[] = [
    {
      id: TINA_SYSTEM_BOT_ID,
      slug: 'tina',
      name: 'Tina',
      role: 'coordinator',
      description: 'Built-in coordinator',
      avatar: null,
      defaultHarnessId: 'agy',
      defaultModelId: 'agy-pro',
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

  const harnesses: HarnessDescriptor[] = [
    {
      id: 'agy',
      name: 'Antigravity',
      available: true,
      version: '1.2.0',
      binaryPath: '/usr/local/bin/agy',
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
          id: 'agy-pro',
          baseModelId: 'agy-pro',
          displayName: 'AGY Pro',
          harnessId: 'agy',
          supportsThinking: true,
          efforts: [{ level: 'medium', label: 'Medium' }],
        },
      ],
      scannedAt: now,
    },
    {
      id: 'claude',
      name: 'Claude',
      available: false,
      version: null,
      binaryPath: null,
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
          id: 'claude-sonnet-4',
          baseModelId: 'claude-sonnet-4',
          displayName: 'Claude Sonnet 4',
          harnessId: 'claude',
          supportsThinking: true,
          efforts: [{ level: 'medium', label: 'Medium' }],
        },
      ],
      scannedAt: now,
    },
    {
      id: 'mock',
      name: 'Simulator',
      available: true,
      version: '1.0.0',
      binaryPath: '/mock/bin',
      capabilities: {
        nativeResume: true,
        hotModelSwitch: true,
        streaming: true,
        thinkingLevels: [],
        structuredEvents: true,
        worktreeAware: true,
      },
      models: [
        {
          id: 'mock-pro',
          baseModelId: 'mock-pro',
          displayName: 'Mock Pro',
          harnessId: 'mock',
          supportsThinking: false,
          efforts: [],
        },
      ],
      scannedAt: now,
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
      harnessId: 'agy',
      modelId: 'agy-pro',
      thinkingLevel: 'medium',
      worktreePath: null,
      branchName: null,
      jsonlPath: '/data/transcripts/sess_tina_main.jsonl',
      parentSessionId: null,
      forkFromTurnId: null,
      externalSessionId: null,
      status: 'idle',
      createdAt: '2026-12-31T09:00:00.000Z',
      updatedAt: '2026-12-31T09:00:00.000Z',
      lastActivityAt: '2026-12-31T09:00:00.000Z',
    },
    {
      id: 'sess_cron_newer',
      botId: TINA_SYSTEM_BOT_ID,
      itemId: null,
      projectId: null,
      kind: 'direct',
      title: 'Cron · Daily Digest',
      harnessId: 'agy',
      modelId: 'agy-pro',
      thinkingLevel: 'medium',
      worktreePath: null,
      branchName: null,
      jsonlPath: '/data/transcripts/sess_cron_newer.jsonl',
      parentSessionId: null,
      forkFromTurnId: null,
      externalSessionId: null,
      status: 'idle',
      createdAt: '2026-12-31T10:30:00.000Z',
      updatedAt: '2026-12-31T10:30:00.000Z',
      lastActivityAt: '2026-12-31T10:30:00.000Z',
    },
  ];

  const cronJobs: CronJob[] = [
    {
      id: 'cron_1',
      name: 'Daily Digest',
      scheduleExpr: '0 9 * * *',
      timezone: 'UTC',
      botId: TINA_SYSTEM_BOT_ID,
      projectId: null,
      promptTemplate: 'Summarize status',
      enabled: true,
      lastRunAt: now,
      nextRunAt: '2027-01-01T09:00:00.000Z',
      lastStatus: 'succeeded',
      lastError: null,
      lastSessionId: 'sess_cron_newer',
      createdAt: now,
      updatedAt: now,
    },
  ];

  const items: Item[] = [
    {
      id: 'item_a',
      projectId: null,
      title: 'SuperLongUnbrokenItemTitleWithoutSpacesForOverflowProtection_0123456789ABCDEF',
      summary: '第一行摘要\n第二行摘要',
      status: 'needs_you',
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
    {
      id: 'item_b',
      projectId: null,
      title: 'Second Task B',
      summary: 'Task B summary',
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
    {
      id: 'item_failed',
      projectId: null,
      title: 'Failed Pipeline Item',
      summary: 'Build crashed on step 3',
      status: 'failed',
      priority: 'high',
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

  const approvals: Approval[] = [
    {
      id: 'appr_multi_1',
      itemId: 'item_a',
      sessionId: null,
      botId: TINA_SYSTEM_BOT_ID,
      kind: 'decision',
      title: '选择要开启的检查项',
      prompt: '可以同时勾选多个选项再统一提交',
      options: [
        { id: 'lint', label: 'ESLint 检查' },
        { id: 'typecheck', label: 'TypeScript 校验' },
        { id: 'e2e', label: '端到端回归' },
      ],
      recommendedOptionId: null,
      selectionMode: 'multiple',
      selectedOptionId: null,
      selectedOptionIds: [],
      userNote: null,
      status: 'pending',
      metadata: null,
      createdAt: now,
      resolvedAt: null,
    },
  ];

  const turnsBySession: Record<string, TranscriptTurnSummary[]> = {
    sess_tina_main: [
      {
        turnId: 'turn_empty_done',
        role: 'assistant',
        content: '   ',
        timestamp: now,
      },
    ],
  };

  const itemEventsByItem: Record<string, ItemEvent[]> = {
    item_a: [],
    item_b: [],
    item_failed: [],
  };

  const calls: Array<{ method: string; params: unknown }> = [];

  const client: TinaDaemonClientLike = {
    httpUrl: 'http://127.0.0.1:17632',
    wsUrl: 'ws://127.0.0.1:17632/ws',
    init: vi.fn(async () => ({
      httpUrl: 'http://127.0.0.1:17632',
      wsUrl: 'ws://127.0.0.1:17632/ws',
    })),
    subscribeEvents: vi.fn((_onEvent, onState) => {
      onState?.('connected' as ConnectionState);
      return () => undefined;
    }),
    call: vi.fn(async <M extends RpcMethodName>(method: M, params?: unknown) => {
      calls.push({ method, params });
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
          return { items: items.map((i) => ({ ...i })) } as RpcMethodMap[M]['result'];
        case 'items.events': {
          const { itemId } = params as { itemId: string };
          return {
            item: items.find((i) => i.id === itemId) ?? items[0]!,
            events: [...(itemEventsByItem[itemId] ?? [])],
            approvals: approvals.filter((a) => a.itemId === itemId),
          } as RpcMethodMap[M]['result'];
        }
        case 'items.comment': {
          const p = params as { itemId: string; content: string };
          const ev: ItemEvent = {
            id: `ievt_${Date.now()}`,
            itemId: p.itemId,
            kind: 'owner_comment',
            authorRole: 'owner',
            authorBotId: null,
            linkedSessionId: null,
            content: p.content,
            metadata: null,
            createdAt: now,
          };
          itemEventsByItem[p.itemId] = [...(itemEventsByItem[p.itemId] ?? []), ev];
          return {
            item: items.find((i) => i.id === p.itemId) ?? items[0]!,
            event: ev,
          } as RpcMethodMap[M]['result'];
        }
        case 'approvals.list':
          return { approvals: approvals.map((a) => ({ ...a })) } as RpcMethodMap[M]['result'];
        case 'approvals.resolve': {
          const p = params as {
            approvalId: string;
            selectedOptionId?: string;
            selectedOptionIds?: string[];
          };
          const target = approvals.find((a) => a.id === p.approvalId)!;
          target.status = 'resolved';
          target.selectedOptionId = p.selectedOptionId ?? p.selectedOptionIds?.[0] ?? null;
          target.selectedOptionIds =
            p.selectedOptionIds ?? (p.selectedOptionId ? [p.selectedOptionId] : []);
          const item = items.find((i) => i.id === target.itemId)!;
          item.status = 'in_progress';
          return { approval: { ...target }, item: { ...item } } as RpcMethodMap[M]['result'];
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
          return { jobs: cronJobs } as RpcMethodMap[M]['result'];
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

  return { client, calls, sessions };
}

describe('P2 Batch 3B UI: failed items, per-item drafts, multi-select Needs you, cron session isolation, engine disable, and B1/B2', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('[P2 #31] excludes Cron direct sessions from LeftSidebar and strictly prefers bot_main for Tina', async () => {
    const { client, sessions } = createBatch3BMockClient();

    // Pure function test: even though Cron direct session is newer, bot_main wins
    const picked = findLatestActiveSessionForBot(sessions, TINA_SYSTEM_BOT_ID);
    expect(picked?.id).toBe('sess_tina_main');

    render(<App client={client} />);
    const sidebar = await screen.findByTestId('left-sidebar');
    await within(sidebar).findByText('Tina · Main');
    expect(within(sidebar).queryByText('Cron · Daily Digest')).not.toBeInTheDocument();

    // [B2] Empty completed assistant turn displays quiet placeholder
    expect(await screen.findByTestId('empty-reply-placeholder-turn_empty_done')).toHaveTextContent(
      '（模型未返回内容）',
    );
  });

  it('[P2 #24 + B1] hides Simulator (mock) when real engines are available and disables uninstalled engines across pickers', async () => {
    const user = userEvent.setup();
    const { client } = createBatch3BMockClient();
    render(<App client={client} />);

    // 1. CenterChatPane model picker hides Simulator and disables Claude rows
    const trigger = await screen.findByRole('button', { name: 'Select harness and model' });
    await user.click(trigger);
    const tabs = await screen.findByTestId('model-provider-tabs');
    expect(within(tabs).queryByRole('tab', { name: /Simulator/i })).not.toBeInTheDocument();
    await user.click(within(tabs).getByRole('tab', { name: /Claude/i }));
    expect(screen.getByRole('button', { name: /Claude Sonnet 4/i })).toBeDisabled();

    // 2. BotEditorModal hides Simulator and disables uninstalled Claude option
    await user.click(screen.getByTestId('sidebar-new-bot-btn'));
    const botModal = await screen.findByTestId('bot-editor-modal');
    const engineSelect = within(botModal).getByLabelText('默认引擎') as HTMLSelectElement;
    const options = Array.from(engineSelect.options);
    expect(options.some((o) => o.value === 'mock')).toBe(false);
    const claudeOpt = options.find((o) => o.value === 'claude');
    expect(claudeOpt?.disabled).toBe(true);
    await user.click(within(botModal).getByLabelText('关闭机器人编辑窗口'));

    // 3. SettingsModal Tina tab hides Simulator and disables uninstalled Claude option
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    const settingsModal = await screen.findByTestId('settings-modal');
    await user.click(within(settingsModal).getByTestId('settings-tab-tina'));
    const tinaEngineSelect = within(settingsModal).getByLabelText(
      'Tina default engine',
    ) as HTMLSelectElement;
    const tinaOpts = Array.from(tinaEngineSelect.options);
    expect(tinaOpts.some((o) => o.value === 'mock')).toBe(false);
    expect(tinaOpts.find((o) => o.value === 'claude')?.disabled).toBe(true);
  });

  it('[P2 #26 + #27 + #32] shows failed items prominently, isolates itemDraft per itemId, validates new item title, and supports multi-select Needs you cards', async () => {
    const user = userEvent.setup();
    const { client, calls } = createBatch3BMockClient();
    render(<App client={client} />);

    const rightPane = await screen.findByTestId('right-items-pane');

    // [P2 #27] Failed item is prominently visible in its own group (not hidden under collapsed Done)
    const failedGroup = await within(rightPane).findByTestId('items-group-failed');
    expect(within(failedGroup).getByText('Failed Pipeline Item')).toBeInTheDocument();

    // [P2 #27] Empty new item input disables Add button
    await user.click(within(rightPane).getByRole('button', { name: 'New Item' }));
    const addBtn = within(rightPane).getByRole('button', { name: 'Add' });
    expect(addBtn).toBeDisabled();
    const titleInput = within(rightPane).getByPlaceholderText('New item title...');
    await user.type(titleInput, '   ');
    expect(addBtn).toBeDisabled();

    // [P2 #26 + #27] Open Item A: check wrapping classes, multiline summary, and per-item draft isolation
    await user.click(within(rightPane).getByText(/SuperLongUnbrokenItemTitle/));
    const detailHeading = await within(rightPane).findByRole('heading', { level: 2 });
    expect(detailHeading.className).toContain('[overflow-wrap:anywhere]');
    const summaryEl = within(rightPane).getByText(/第一行摘要/);
    expect(summaryEl.className).toContain('whitespace-pre-line');

    const draftBox = within(rightPane).getByLabelText('对这个待办留言或下达调整指令');
    fireEvent.change(draftBox, { target: { value: 'Draft for Item A' } });
    expect(draftBox).toHaveValue('Draft for Item A');

    // Switch back to list and open Item B -> draft must NOT leak from Item A
    await user.click(within(rightPane).getByRole('button', { name: 'Back to Items' }));
    await user.click(within(rightPane).getByText('Second Task B'));
    const draftBoxB = within(rightPane).getByLabelText('对这个待办留言或下达调整指令');
    expect(draftBoxB).toHaveValue('');
    fireEvent.change(draftBoxB, { target: { value: 'Draft for Item B' } });

    // Switch back to Item A -> Item A draft preserved
    await user.click(within(rightPane).getByRole('button', { name: 'Back to Items' }));
    await user.click(within(rightPane).getByText(/SuperLongUnbrokenItemTitle/));
    expect(within(rightPane).getByLabelText('对这个待办留言或下达调整指令')).toHaveValue(
      'Draft for Item A',
    );

    // Submit Item A comment -> clears Item A draft, preserves Item B draft
    await user.click(within(rightPane).getByTestId('item-send-btn'));
    await waitFor(() => {
      expect(within(rightPane).getByLabelText('对这个待办留言或下达调整指令')).toHaveValue('');
    });
    await user.click(within(rightPane).getByRole('button', { name: 'Back to Items' }));
    await user.click(within(rightPane).getByText('Second Task B'));
    expect(within(rightPane).getByLabelText('对这个待办留言或下达调整指令')).toHaveValue(
      'Draft for Item B',
    );

    // [P2 #32] Return to Item A and test multi-select Needs you approval card
    await user.click(within(rightPane).getByRole('button', { name: 'Back to Items' }));
    await user.click(within(rightPane).getByText(/SuperLongUnbrokenItemTitle/));

    const multiCard = await within(rightPane).findByTestId('needs-you-card-appr_multi_1');
    const submitBtn = within(multiCard).getByTestId('needs-you-submit-appr_multi_1');
    expect(submitBtn).toBeDisabled();

    // Select 2 options -> does NOT submit yet
    const optLint = within(multiCard).getByTestId('needs-you-option-appr_multi_1-lint');
    const optE2e = within(multiCard).getByTestId('needs-you-option-appr_multi_1-e2e');
    await user.click(optLint);
    await user.click(optE2e);
    expect(optLint).toHaveAttribute('aria-checked', 'true');
    expect(optE2e).toHaveAttribute('aria-checked', 'true');
    expect(calls.some((c) => c.method === 'approvals.resolve')).toBe(false);
    expect(submitBtn).not.toBeDisabled();

    // Click confirm -> submits selectedOptionIds: ['lint', 'e2e']
    await user.click(submitBtn);
    await waitFor(() => {
      const resolveCall = calls.find((c) => c.method === 'approvals.resolve');
      expect(resolveCall).toBeDefined();
      expect(resolveCall?.params).toEqual({
        approvalId: 'appr_multi_1',
        selectedOptionId: 'lint',
        selectedOptionIds: ['lint', 'e2e'],
      });
    });

    // Resolved card shows both chosen labels
    expect(within(multiCard).getByText('ESLint 检查、端到端回归')).toBeInTheDocument();
  });
});
