import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TINA_SYSTEM_BOT_ID,
  type Bot,
  type DaemonEventEnvelope,
  type HarnessDescriptor,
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

function createFocusedMockClient() {
  const now = '2026-12-31T08:00:00.000Z';
  const guardrails = { maxHops: 6, tokenBudget: 120000 };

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
      systemPrompt: '保持简洁汇报',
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
        {
          id: 'alpha-fixed',
          baseModelId: 'alpha-fixed',
          displayName: 'Alpha Fixed',
          harnessId: 'agy',
          supportsThinking: false,
          efforts: [],
        },
      ],
    },
    {
      id: 'mock',
      name: 'Mock',
      available: true,
      version: '1.0.0',
      binaryPath: '/usr/local/bin/mock',
      models: [
        {
          id: 'mock-basic',
          baseModelId: 'mock-basic',
          displayName: 'Mock Basic',
          harnessId: 'mock',
          supportsThinking: false,
          efforts: [],
        },
      ],
    },
  ];

  const sessions: Session[] = [
    {
      id: 'sess_ui_1',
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
      jsonlPath: '/data/transcripts/sess_ui_1.jsonl',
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

  const turnsBySession: Record<string, TranscriptTurnSummary[]> = {
    sess_ui_1: [
      {
        turnId: 'turn_multi_tools',
        role: 'assistant',
        content: '已完成检查。',
        reasoning: '先检查配置文件，再确认 4 个工具的返回结果。',
        thinkingDurationMs: 700,
        toolCalls: [
          {
            toolCallId: 'tc_1',
            toolName: 'read_file',
            status: 'completed',
            ok: true,
            inputSummary: 'package.json',
            outputSummary: '{"name":"tina"}',
            durationMs: 80,
          },
          {
            toolCallId: 'tc_2',
            toolName: 'run_command',
            status: 'completed',
            ok: true,
            inputSummary: 'git status',
            outputSummary: 'nothing to commit',
            durationMs: 110,
          },
          {
            toolCallId: 'tc_3',
            toolName: 'run_command',
            status: 'error',
            ok: false,
            inputSummary: 'ls missing',
            outputSummary: 'No such file',
            durationMs: 50,
          },
          {
            toolCallId: 'tc_4',
            toolName: 'read_file',
            status: 'completed',
            ok: true,
            inputSummary: 'README.md',
            outputSummary: '# Tina',
            durationMs: 60,
          },
        ],
        timestamp: now,
      },
    ],
  };

  let listener: ((env: DaemonEventEnvelope) => void) | null = null;
  const calls: Array<{ method: string; params: unknown }> = [];

  const client: TinaDaemonClientLike = {
    httpUrl: 'http://127.0.0.1:17599',
    wsUrl: 'ws://127.0.0.1:17599/ws',
    init: vi.fn(async () => ({
      httpUrl: 'http://127.0.0.1:17599',
      wsUrl: 'ws://127.0.0.1:17599/ws',
      pid: 1234,
      spawned: false,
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
        case 'items.list':
          return { items: [] } as RpcMethodMap[M]['result'];
        case 'approvals.list':
          return { approvals: [] } as RpcMethodMap[M]['result'];
        case 'harness.scan':
          return { harnesses } as RpcMethodMap[M]['result'];
        case 'settings.get':
          return {
            settings: { guardrails: { ...guardrails } },
          } as RpcMethodMap[M]['result'];
        case 'settings.update': {
          const p = params as { guardrails?: { maxHops?: number; tokenBudget?: number } };
          if (p.guardrails?.maxHops !== undefined) guardrails.maxHops = p.guardrails.maxHops;
          if (p.guardrails?.tokenBudget !== undefined) {
            guardrails.tokenBudget = p.guardrails.tokenBudget;
          }
          return {
            settings: { guardrails: { ...guardrails } },
          } as RpcMethodMap[M]['result'];
        }
        case 'bots.create': {
          const p = params as {
            name: string;
            description?: string;
            systemPrompt?: string | null;
            defaultHarnessId?: Bot['defaultHarnessId'];
            defaultModelId?: string | null;
            defaultThinkingLevel?: Bot['defaultThinkingLevel'];
          };
          const created: Bot = {
            id: `bot_${bots.length + 1}`,
            slug: `bot-${bots.length + 1}`,
            name: p.name,
            role: 'specialist',
            description: p.description ?? null,
            systemPrompt: p.systemPrompt ?? null,
            avatar: null,
            defaultHarnessId: p.defaultHarnessId ?? 'agy',
            defaultModelId: p.defaultModelId ?? null,
            defaultThinkingLevel: p.defaultThinkingLevel ?? 'medium',
            soulPath: `/data/memory/bots/bot-${bots.length + 1}/SOUL.md`,
            memoryPath: `/data/memory/bots/bot-${bots.length + 1}/MEMORY.md`,
            maxHops: guardrails.maxHops,
            tokenBudget: guardrails.tokenBudget,
            isSystem: false,
            isBuiltin: false,
            createdAt: now,
            updatedAt: now,
          };
          bots.push(created);
          return { bot: { ...created } } as RpcMethodMap[M]['result'];
        }
        case 'bots.delete': {
          const p = params as { botId: string };
          const idx = bots.findIndex((b) => b.id === p.botId);
          if (idx >= 0) bots.splice(idx, 1);
          return { deleted: idx >= 0 } as RpcMethodMap[M]['result'];
        }
        case 'sessions.stop':
          return { stopped: true, workerIds: ['wrk_stop_1'] } as RpcMethodMap[M]['result'];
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
    listener?.({
      id: `evt_${Math.random().toString(36).slice(2)}`,
      timestamp: new Date().toISOString(),
      event,
    });
  };

  return { client, calls, emit, guardrails };
}

describe('UI polish: collapsed turn activity, Markdown tables, streamlined Chinese bot modal, guardrails settings, and late-stop protection', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('keeps multi-tool persisted turns collapsed by default with failure summary and two-level expansion', async () => {
    const user = userEvent.setup();
    const { client } = createFocusedMockClient();
    render(<App client={client} />);

    const turn = await screen.findByTestId('assistant-turn-turn_multi_tools');
    const outerToggle = within(turn).getByTestId('turn-timeline-toggle');
    expect(outerToggle).toHaveTextContent('过程记录 · 2 步（思考 1 次 · 工具 4 次）');
    expect(outerToggle).toHaveTextContent('1 失败');
    expect(within(turn).queryByTestId('turn-timeline-panel')).not.toBeInTheDocument();

    // Expand outer single row -> reveals chronological steps (both collapsed by default)
    await user.click(outerToggle);
    const reasoningBtn = within(turn).getByTestId('step-toggle-step_1');
    const toolsBtn = within(turn).getByTestId('step-toggle-step_2');

    expect(reasoningBtn).toHaveTextContent('思考 · 0.7s');
    expect(toolsBtn).toHaveTextContent('工具调用 · 4 个工具 · 1 失败 · 0.3s');
    expect(within(turn).queryByTestId('step-detail-step_1')).not.toBeInTheDocument();
    expect(within(turn).queryByTestId('step-detail-step_2')).not.toBeInTheDocument();

    // Level 1 expand -> shows 4 collapsed tool cards
    await user.click(toolsBtn);
    expect(within(turn).getByTestId('tool-call-card-tc_1')).toBeInTheDocument();
    expect(within(turn).getByTestId('tool-call-card-tc_3')).toHaveAttribute('data-tool-status', 'error');
    expect(within(turn).queryByTestId('tool-call-detail-tc_2')).not.toBeInTheDocument();

    // Level 2 expand -> reveals Input / Output detail of specific tool
    await user.click(within(within(turn).getByTestId('tool-call-card-tc_2')).getByRole('button'));
    expect(within(turn).getByTestId('tool-call-detail-tc_2')).toHaveTextContent('nothing to commit');
  });

  it('renders wide Chinese GFM tables with horizontal scroll wrapper, alignment, working MD/CSV copy toolbar, and common Markdown elements', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const md = [
      '# 机器人配置总览',
      '',
      '## 核心清单',
      '',
      '| 名称 | ID | Slug | 角色 | 类型 | 默认 Harness | 默认思考深度 | 熔断限额 |',
      '| :--- | :--- | :--- | :---: | :--- | :--- | :---: | ---: |',
      '| Tina | `bot_tina` | `tina` | 总管 | 内置系统机器人 | `agy` | 高 (`high`) | 6 跳 / 120,000 |',
      '| 代码审查员 | `bot_rev` | `bot-a1b2c3` | 专家 | 自定义机器人 | `claude` | 中 (`medium`) | 6 跳 / 120,000 |',
      '',
      '> 所有机器人共享全局协作安全上限，避免死循环。',
      '',
      '- 支持横向滚动且中文不折成竖排',
      '- 支持一键复制 Markdown 与 CSV',
      '',
      '1. 第一项',
      '2. 第二项',
      '',
      '---',
      '',
      '```ts',
      'export const limit = 6;',
      '```',
    ].join('\n');

    render(<MarkdownContent content={md} theme="light" />);

    const wrapper = screen.getByTestId('markdown-table-wrapper');
    const scrollBox = screen.getByTestId('markdown-table-scroll');
    const table = within(scrollBox).getByRole('table');

    expect(scrollBox).toHaveClass('tina-md-table-scroll');
    expect(table).toHaveClass('tina-md-table');
    expect(within(table).getAllByRole('columnheader')).toHaveLength(8);
    expect(within(table).getByText('内置系统机器人')).toBeInTheDocument();

    // Copy Markdown button copies valid Markdown table
    await user.click(within(wrapper).getByTestId('markdown-table-copy-md'));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(expect.stringContaining('| 名称 | ID | Slug |'));
    });

    // Copy CSV button copies valid CSV
    await user.click(within(wrapper).getByTestId('markdown-table-copy-csv'));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(expect.stringContaining('名称,ID,Slug'));
    });

    // Verify common Markdown elements rendered cleanly
    expect(screen.getByRole('heading', { level: 1, name: '机器人配置总览' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: '核心清单' })).toBeInTheDocument();
    expect(screen.getByText(/所有机器人共享全局协作安全上限/)).toBeInTheDocument();
    expect(screen.getByText('支持横向滚动且中文不折成竖排')).toBeInTheDocument();
    expect(screen.getByText('第一项')).toBeInTheDocument();
  });

  it('streamlines BotEditorModal in Chinese with dynamic model efforts and exposes unified global guardrails inside Tina Settings tab', async () => {
    const user = userEvent.setup();
    const { client, calls } = createFocusedMockClient();
    render(<App client={client} />);

    // 1. Open New Bot modal
    await user.click(await screen.findByTestId('sidebar-new-bot-btn'));
    const modal = await screen.findByTestId('bot-editor-modal');
    expect(within(modal).getByText('新建机器人')).toBeInTheDocument();
    expect(within(modal).queryByText(/Slug/i)).not.toBeInTheDocument();
    expect(within(modal).queryByText(/Max hops/i)).not.toBeInTheDocument();
    expect(within(modal).queryByText(/Token budget/i)).not.toBeInTheDocument();

    // Dynamic thinking depth is shown for Alpha Pro, then hidden when switching to fixed model Alpha Fixed
    expect(within(modal).getByTestId('bot-editor-thinking-control')).toBeInTheDocument();
    await user.selectOptions(within(modal).getByLabelText('默认模型'), 'alpha-fixed');
    expect(within(modal).queryByTestId('bot-editor-thinking-control')).not.toBeInTheDocument();

    // Switch back to Alpha Pro and select High effort
    await user.selectOptions(within(modal).getByLabelText('默认模型'), 'alpha-pro');
    await user.click(within(within(modal).getByTestId('bot-editor-thinking-control')).getByText('High'));

    await user.type(within(modal).getByLabelText('机器人名称'), '安全审计官');
    await user.type(within(modal).getByLabelText('职责 / 人设提示词'), '专注依赖与权限安全审计');
    await user.click(within(modal).getByRole('button', { name: '创建机器人' }));

    await waitFor(() => {
      const createCall = calls.find((c) => c.method === 'bots.create');
      expect(createCall).toBeDefined();
      const params = createCall!.params as Record<string, unknown>;
      expect(params['name']).toBe('安全审计官');
      expect(params['systemPrompt']).toBe('专注依赖与权限安全审计');
      expect(params['defaultModelId']).toBe('alpha-pro-high');
      expect(params['slug']).toBeUndefined();
      expect(params['maxHops']).toBeUndefined();
      expect(params['tokenBudget']).toBeUndefined();
    });

    // 2. Open Settings -> strictly 5 tabs -> Tina 总管 tab includes unified guardrails section
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    const nav = await screen.findByTestId('settings-nav');
    expect(within(nav).getAllByRole('button')).toHaveLength(5);

    await user.click(within(nav).getByTestId('settings-tab-tina'));
    const guardrailsSection = await screen.findByTestId('settings-guardrails-section');
    expect(within(guardrailsSection).getByText('协作安全上限（全部机器人统一）')).toBeInTheDocument();

    const maxHopsInput = within(guardrailsSection).getByTestId('guardrail-max-hops-input');
    const budgetInput = within(guardrailsSection).getByTestId('guardrail-token-budget-input');
    expect(maxHopsInput).toHaveValue(6);
    expect(budgetInput).toHaveValue(120000);

    fireEvent.change(maxHopsInput, { target: { value: '4' } });
    fireEvent.change(budgetInput, { target: { value: '80000' } });
    await user.click(within(guardrailsSection).getByTestId('save-guardrails-btn'));

    await waitFor(() => {
      expect(
        calls.some(
          (c) =>
            c.method === 'settings.update' &&
            JSON.stringify(c.params) ===
              JSON.stringify({ guardrails: { maxHops: 4, tokenBudget: 80000 } }),
        ),
      ).toBe(true);
    });
  });

  it('prevents late or replayed events from re-activating streaming state after clicking Stop', async () => {
    const user = userEvent.setup();
    const { client, emit } = createFocusedMockClient();

    // Keep sessions.send pending until stopped
    const origCall = client.call;
    client.call = vi.fn(async (method, params) => {
      if (method === 'sessions.send') {
        return new Promise(() => undefined) as never;
      }
      return origCall(method, params as never);
    }) as TinaDaemonClientLike['call'];

    render(<App client={client} />);
    const center = await screen.findByTestId('center-chat-pane');
    await within(center).findByTestId('assistant-turn-turn_multi_tools');

    const composer = within(center).getByLabelText('Message composer');
    fireEvent.change(composer, { target: { value: 'Start a long run' } });
    fireEvent.click(within(center).getByRole('button', { name: 'Send message' }));

    expect(await within(center).findByTestId('live-streaming-turn')).toBeInTheDocument();

    // Real turnId arrives via reasoning event
    emit({
      type: 'session.reasoning',
      sessionId: 'sess_ui_1',
      turnId: 'turn_cancel_me',
      stepId: 'step_1',
      text: 'Thinking before cancel...',
    });
    await within(center).findByTestId('turn-timeline-toggle');

    // Click Stop button
    await user.click(within(center).getByRole('button', { name: 'Stop generation' }));

    await waitFor(() => {
      expect(within(center).queryByTestId('live-streaming-turn')).not.toBeInTheDocument();
    });

    // Simulate late/replayed events for the cancelled turnId and workerId
    emit({
      type: 'session.delta',
      sessionId: 'sess_ui_1',
      turnId: 'turn_cancel_me',
      text: 'Late text that must be ignored',
    });
    emit({
      type: 'session.reasoning',
      sessionId: 'sess_ui_1',
      turnId: 'turn_cancel_me',
      text: 'Late reasoning',
    });
    emit({
      type: 'session.tool_call',
      sessionId: 'sess_ui_1',
      turnId: 'turn_cancel_me',
      toolCallId: 'tc_late',
      toolName: 'run_command',
    });
    emit({
      type: 'worker.status',
      workerId: 'wrk_stop_1',
      sessionId: 'sess_ui_1',
      status: 'running',
    });

    // Streaming UI must NEVER come back alive
    await new Promise((r) => setTimeout(r, 80));
    expect(within(center).queryByTestId('live-streaming-turn')).not.toBeInTheDocument();
    expect(within(center).queryByRole('button', { name: 'Stop generation' })).not.toBeInTheDocument();
  });

  it('requires explicit Chinese confirmation before deleting a specialist Bot and blocks invalid guardrail bounds in Settings', async () => {
    const user = userEvent.setup();
    const { client, calls } = createFocusedMockClient();
    render(<App client={client} />);

    // 1. Create a specialist bot first
    await user.click(await screen.findByTestId('sidebar-new-bot-btn'));
    const createModal = await screen.findByTestId('bot-editor-modal');
    await user.type(within(createModal).getByLabelText('机器人名称'), '测试助手');
    await user.click(within(createModal).getByRole('button', { name: '创建机器人' }));

    // 2. Click delete in left sidebar -> confirmation dialog opens, cancel does NOT call bots.delete
    const deleteSidebarBtn = await screen.findByRole('button', { name: 'Delete 测试助手' });
    await user.click(deleteSidebarBtn);

    const confirmDialog = await screen.findByTestId('delete-bot-confirm-dialog');
    expect(confirmDialog).toHaveTextContent(
      '删除该机器人将立即停止其正在运行的任务并删除关联会话，确定继续吗？',
    );
    await user.click(within(confirmDialog).getByTestId('cancel-delete-bot-btn'));
    expect(calls.some((c) => c.method === 'bots.delete')).toBe(false);

    // 3. Re-click delete and confirm -> bots.delete is invoked
    await user.click(screen.getByRole('button', { name: 'Delete 测试助手' }));
    const confirmDialog2 = await screen.findByTestId('delete-bot-confirm-dialog');
    await user.click(within(confirmDialog2).getByTestId('confirm-delete-bot-btn'));
    await waitFor(() => {
      expect(calls.some((c) => c.method === 'bots.delete')).toBe(true);
    });

    // 4. Open Settings -> Tina 总管 -> enter out-of-range guardrail values -> inline error blocks RPC
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    const nav = await screen.findByTestId('settings-nav');
    await user.click(within(nav).getByTestId('settings-tab-tina'));

    const guardrailsSection = await screen.findByTestId('settings-guardrails-section');
    const maxHopsInput = within(guardrailsSection).getByTestId('guardrail-max-hops-input');
    const budgetInput = within(guardrailsSection).getByTestId('guardrail-token-budget-input');

    fireEvent.change(maxHopsInput, { target: { value: '0' } });
    fireEvent.change(budgetInput, { target: { value: '500' } });
    await user.click(within(guardrailsSection).getByTestId('save-guardrails-btn'));

    expect(await within(guardrailsSection).findByTestId('guardrail-max-hops-error')).toHaveTextContent(
      '1 ~ 50',
    );
    expect(
      await within(guardrailsSection).findByTestId('guardrail-token-budget-error'),
    ).toHaveTextContent('1,000 ~ 10,000,000');
    expect(calls.some((c) => c.method === 'settings.update')).toBe(false);

    // Upper bound violation also blocked
    fireEvent.change(maxHopsInput, { target: { value: '51' } });
    fireEvent.change(budgetInput, { target: { value: '10000001' } });
    await user.click(within(guardrailsSection).getByTestId('save-guardrails-btn'));
    expect(await within(guardrailsSection).findByTestId('guardrail-max-hops-error')).toBeInTheDocument();
    expect(await within(guardrailsSection).findByTestId('guardrail-token-budget-error')).toBeInTheDocument();
    expect(calls.some((c) => c.method === 'settings.update')).toBe(false);
  });
});
