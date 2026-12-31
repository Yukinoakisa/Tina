import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
  type TurnStep,
} from '@tina/core';
import { App } from '../src/App.js';
import type {
  ConnectionState,
  TinaDaemonClientLike,
} from '../src/lib/daemon-client.js';

function createStepTimelineMockClient() {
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

  const items: Item[] = [
    {
      id: 'item_steps_1',
      projectId: null,
      title: 'Verify timeline steps',
      summary: 'Check right pane parity',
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

  const sessions: Session[] = [
    {
      id: 'sess_main_steps',
      botId: TINA_SYSTEM_BOT_ID,
      itemId: null,
      projectId: null,
      kind: 'bot_main',
      title: 'Tina · Timeline',
      harnessId: 'mock',
      modelId: 'mock-pro',
      thinkingLevel: 'high',
      worktreePath: null,
      branchName: null,
      jsonlPath: '/data/transcripts/sess_main_steps.jsonl',
      parentSessionId: null,
      forkFromTurnId: null,
      externalSessionId: null,
      status: 'idle',
      createdAt: now,
      updatedAt: now,
      lastActivityAt: now,
    },
    {
      id: 'sess_item_steps',
      botId: TINA_SYSTEM_BOT_ID,
      itemId: 'item_steps_1',
      projectId: null,
      kind: 'item_primary',
      title: 'Item · Timeline',
      harnessId: 'mock',
      modelId: 'mock-pro',
      thinkingLevel: 'high',
      worktreePath: null,
      branchName: null,
      jsonlPath: '/data/transcripts/sess_item_steps.jsonl',
      parentSessionId: null,
      forkFromTurnId: null,
      externalSessionId: null,
      status: 'idle',
      createdAt: now,
      updatedAt: now,
      lastActivityAt: now,
    },
  ];

  const fourSteps: TurnStep[] = [
    {
      id: 'step_1',
      kind: 'thinking',
      content: '第一步思考：先列出项目目录确认文件清单。',
      startedAt: '2026-12-31T08:00:00.000Z',
      endedAt: '2026-12-31T08:00:00.700Z',
      durationMs: 700,
      status: 'completed',
    },
    {
      id: 'step_2',
      kind: 'tools',
      toolCalls: [
        {
          toolCallId: 'tc_ls',
          toolName: 'run_command',
          status: 'completed',
          ok: true,
          inputSummary: 'ls -la',
          rawInput: { CommandLine: 'ls -la' },
          outputSummary: 'README.md\npackage.json',
          rawOutput: { stdout: 'README.md\npackage.json' },
          durationMs: 100,
        },
      ],
      startedAt: '2026-12-31T08:00:00.700Z',
      endedAt: '2026-12-31T08:00:00.800Z',
      durationMs: 100,
      status: 'completed',
    },
    {
      id: 'step_3',
      kind: 'thinking',
      content: '第二步思考：发现 README.md，接下来读取它确认版本信息。',
      startedAt: '2026-12-31T08:00:00.800Z',
      endedAt: '2026-12-31T08:00:01.900Z',
      durationMs: 1100,
      status: 'completed',
    },
    {
      id: 'step_4',
      kind: 'tools',
      toolCalls: [
        {
          toolCallId: 'tc_read',
          toolName: 'read_file',
          status: 'completed',
          ok: true,
          inputSummary: 'README.md',
          rawInput: { Path: 'README.md' },
          outputSummary: '# Tina ADE',
          rawOutput: '# Tina ADE',
          durationMs: 100,
        },
      ],
      startedAt: '2026-12-31T08:00:01.900Z',
      endedAt: '2026-12-31T08:00:02.000Z',
      durationMs: 100,
      status: 'completed',
    },
  ];

  const turnsBySession: Record<string, TranscriptTurnSummary[]> = {
    sess_main_steps: [
      {
        turnId: 'turn_parallel_multi',
        role: 'assistant',
        content: '并行工具检查完成。',
        steps: [
          {
            id: 'step_1',
            kind: 'thinking',
            content: '',
            thinkingTokens: 193,
            startedAt: now,
            endedAt: now,
            durationMs: 700,
            status: 'completed',
          },
          {
            id: 'step_2',
            kind: 'tools',
            toolCalls: [
              {
                toolCallId: 'tc_m1',
                toolName: 'read_file',
                status: 'completed',
                ok: true,
                inputSummary: 'package.json',
                outputSummary: '{"name":"tina-ade"}',
                durationMs: 90,
              },
              {
                toolCallId: 'tc_m2',
                toolName: 'run_command',
                status: 'error',
                ok: false,
                inputSummary: 'cat missing.txt',
                outputSummary: 'No such file',
                durationMs: 110,
              },
            ],
            startedAt: now,
            endedAt: now,
            durationMs: 200,
            status: 'failed',
          },
        ],
        timestamp: now,
      },
    ],
    sess_item_steps: [
      {
        turnId: 'turn_item_4steps',
        role: 'assistant',
        content: '右栏 Item 四步检查完成。',
        steps: fourSteps,
        timestamp: now,
      },
    ],
  };

  let listener: ((env: DaemonEventEnvelope) => void) | null = null;
  let seq = 1;
  let resolveMainSend: (() => void) | null = null;

  const client: TinaDaemonClientLike = {
    httpUrl: 'http://127.0.0.1:17598',
    wsUrl: 'ws://127.0.0.1:17598/ws',
    init: vi.fn(async () => ({
      httpUrl: 'http://127.0.0.1:17598',
      wsUrl: 'ws://127.0.0.1:17598/ws',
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
      switch (method) {
        case 'projects.list':
          return { projects: [] } as RpcMethodMap[M]['result'];
        case 'bots.list':
          return { bots } as RpcMethodMap[M]['result'];
        case 'sessions.list':
          return { sessions } as RpcMethodMap[M]['result'];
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
        case 'sessions.send':
          return await new Promise((resolve) => {
            resolveMainSend = () => {
              turnsBySession['sess_main_steps'] = [
                ...(turnsBySession['sess_main_steps'] ?? []),
                {
                  turnId: 'turn_live_4steps',
                  role: 'user',
                  content: 'Inspect repo in 4 steps',
                  timestamp: now,
                },
                {
                  turnId: 'turn_live_4steps',
                  role: 'assistant',
                  content: '四步交替执行已完成。',
                  steps: fourSteps,
                  timestamp: now,
                },
              ];
              resolve({
                session: sessions[0]!,
                turn: {
                  turnId: 'turn_live_4steps',
                  workerId: 'wrk_4steps',
                  text: '四步交替执行已完成。',
                  steps: fourSteps,
                  aborted: false,
                },
              } as RpcMethodMap[M]['result']);
            };
          });
        case 'items.list':
          return { items } as RpcMethodMap[M]['result'];
        case 'approvals.list':
          return { approvals: [] } as RpcMethodMap[M]['result'];
        case 'harness.scan':
          return { harnesses } as RpcMethodMap[M]['result'];
        case 'settings.get':
          return { settings: { guardrails: { maxHops: 6, tokenBudget: 120000 } } } as RpcMethodMap[M]['result'];
        case 'usage.summary':
          return { totalInputTokens: 0, totalOutputTokens: 0, totalTokens: 0, totalCostUsd: 0, entries: [] } as RpcMethodMap[M]['result'];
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
      seq: seq++,
      timestamp: new Date().toISOString(),
      event,
    });
  };

  return {
    client,
    emit,
    completeMainSend: () => resolveMainSend?.(),
    fourSteps,
  };
}

describe('Chronological per-step timeline UI (CenterChatPane + RightItemsPane)', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('seamlessly replaces 0ms placeholder, renders 4 interleaved rows collapsed by default, supports independent single-click expansion, and preserves sticky state across streaming and completion', async () => {
    const user = userEvent.setup();
    const { client, emit, completeMainSend, fourSteps } = createStepTimelineMockClient();

    render(<App client={client} />);
    const center = await screen.findByTestId('center-chat-pane');

    // First verify persisted multi-tool turn collapses to ONLY 1 outer summary row by default
    const multiTurn = await within(center).findByTestId('assistant-turn-turn_parallel_multi');
    const multiOuterToggle = within(multiTurn).getByTestId('turn-timeline-toggle');
    expect(multiOuterToggle).toHaveAttribute('aria-expanded', 'false');
    expect(multiOuterToggle).toHaveTextContent('过程记录 · 2 步（思考 1 次 · 工具 2 次）');
    expect(multiOuterToggle).toHaveTextContent('1 失败');
    expect(multiOuterToggle).toHaveTextContent('0.9s');
    expect(within(multiTurn).queryByTestId('turn-timeline-panel')).not.toBeInTheDocument();
    expect(within(multiTurn).queryByTestId('step-row-step_1')).not.toBeInTheDocument();
    expect(within(multiTurn).queryByTestId('step-toggle-step_2')).not.toBeInTheDocument();

    // Expanding outer row reveals inner chronological timeline
    await user.click(multiOuterToggle);
    expect(within(multiTurn).getByTestId('turn-timeline-panel')).toBeInTheDocument();
    expect(within(multiTurn).getByTestId('step-row-step_1')).toHaveTextContent(
      '思考 · 0.7s · 193 tokens',
    );
    const multiToolsBtn = within(multiTurn).getByTestId('step-toggle-step_2');
    expect(multiToolsBtn).toHaveTextContent('工具调用 · 2 个工具 · 1 失败 · 0.2s');
    expect(within(multiTurn).queryByTestId('step-tools-list-step_2')).not.toBeInTheDocument();

    // Multi-tool step expands list, then clicking a sub-item expands its Input/Output detail
    await user.click(multiToolsBtn);
    expect(within(multiTurn).getByTestId('step-tools-list-step_2')).toBeInTheDocument();
    expect(within(multiTurn).queryByTestId('tool-call-detail-tc_m2')).not.toBeInTheDocument();
    await user.click(within(within(multiTurn).getByTestId('tool-call-card-tc_m2')).getByRole('button'));
    expect(within(multiTurn).getByTestId('tool-call-detail-tc_m2')).toHaveTextContent('No such file');

    // Now send a live message and verify 0ms placeholder -> single outer row -> 4 interleaved steps inside
    const composer = within(center).getByLabelText('Message composer');
    fireEvent.change(composer, { target: { value: 'Inspect repo in 4 steps' } });
    fireEvent.click(within(center).getByRole('button', { name: 'Send message' }));

    const liveTurn = await within(center).findByTestId('live-streaming-turn');
    expect(within(liveTurn).getByTestId('live-status-bar')).toBeInTheDocument();
    expect(within(liveTurn).getByTestId('live-status-phase')).toHaveTextContent('正在思考…');

    // Step 1 arrives -> replaces placeholder seamlessly with single outer bar (NO double rows!)
    emit({
      type: 'session.reasoning',
      sessionId: 'sess_main_steps',
      turnId: 'turn_live_4steps',
      stepId: 'step_1',
      text: '第一步思考：先列出项目目录确认文件清单。',
    });
    const liveOuterToggle = await within(liveTurn).findByTestId('turn-timeline-toggle');
    expect(within(liveTurn).queryByTestId('live-status-bar')).not.toBeInTheDocument();
    expect(liveOuterToggle).toHaveTextContent('正在思考… · 1 步');
    expect(liveOuterToggle).toHaveAttribute(
      'data-timeline-key',
      'sess_main_steps:turn_live_4steps:timeline',
    );
    expect(within(liveTurn).queryByTestId('turn-timeline-panel')).not.toBeInTheDocument();

    // User expands outer timeline and then Step 1 during streaming
    await user.click(liveOuterToggle);
    const liveStep1 = await within(liveTurn).findByTestId('step-toggle-step_1');
    expect(within(liveTurn).queryByTestId('step-detail-step_1')).not.toBeInTheDocument();
    await user.click(liveStep1);
    expect(within(liveTurn).getByTestId('step-detail-step_1')).toHaveTextContent(
      '第一步思考：先列出项目目录确认文件清单。',
    );

    // Step 2 (tool 1) -> Step 3 (thinking 2) -> Step 4 (tool 2)
    emit({
      type: 'session.tool_call',
      sessionId: 'sess_main_steps',
      turnId: 'turn_live_4steps',
      stepId: 'step_2',
      toolCallId: 'tc_ls',
      toolName: 'run_command',
      inputSummary: 'ls -la',
      rawInput: { CommandLine: 'ls -la' },
    });
    await waitFor(() => {
      expect(within(liveTurn).getByTestId('turn-timeline-toggle')).toHaveTextContent(
        '正在执行 run_command · 2 步',
      );
    });
    emit({
      type: 'session.tool_result',
      sessionId: 'sess_main_steps',
      turnId: 'turn_live_4steps',
      stepId: 'step_2',
      toolCallId: 'tc_ls',
      toolName: 'run_command',
      ok: true,
      outputSummary: 'README.md\npackage.json',
      rawOutput: { stdout: 'README.md\npackage.json' },
      durationMs: 100,
    });
    emit({
      type: 'session.reasoning',
      sessionId: 'sess_main_steps',
      turnId: 'turn_live_4steps',
      stepId: 'step_3',
      text: '第二步思考：发现 README.md，接下来读取它确认版本信息。',
    });
    emit({
      type: 'session.tool_call',
      sessionId: 'sess_main_steps',
      turnId: 'turn_live_4steps',
      stepId: 'step_4',
      toolCallId: 'tc_read',
      toolName: 'read_file',
      inputSummary: 'README.md',
      rawInput: { Path: 'README.md' },
    });
    emit({
      type: 'session.tool_result',
      sessionId: 'sess_main_steps',
      turnId: 'turn_live_4steps',
      stepId: 'step_4',
      toolCallId: 'tc_read',
      toolName: 'read_file',
      ok: true,
      outputSummary: '# Tina ADE',
      rawOutput: '# Tina ADE',
      durationMs: 100,
    });

    await waitFor(() => {
      const panel = within(liveTurn).getByTestId('turn-timeline-panel');
      const renderedSteps = Array.from(panel.querySelectorAll('[data-step-kind]')).map(
        (el) => `${el.getAttribute('data-testid')}:${el.getAttribute('data-step-kind')}`,
      );
      expect(renderedSteps).toEqual([
        'turn-step-step_1:thinking',
        'turn-step-step_2:tools',
        'turn-step-step_3:thinking',
        'turn-step-step_4:tools',
      ]);
    });

    // Outer timeline and Step 1 stay sticky-open, while Steps 2, 3, 4 are collapsed by default
    expect(within(liveTurn).getByTestId('step-detail-step_1')).toBeInTheDocument();
    expect(within(liveTurn).queryByTestId('step-detail-step_2')).not.toBeInTheDocument();
    expect(within(liveTurn).queryByTestId('step-detail-step_3')).not.toBeInTheDocument();
    expect(within(liveTurn).queryByTestId('step-detail-step_4')).not.toBeInTheDocument();

    // Clicking single-tool Step 2 directly expands its Input/Output in 1 click (Steps 3 & 4 remain collapsed!)
    await user.click(within(liveTurn).getByTestId('step-toggle-step_2'));
    expect(within(liveTurn).getByTestId('tool-call-detail-tc_ls')).toHaveTextContent(
      'README.md',
    );
    expect(within(liveTurn).queryByTestId('step-detail-step_3')).not.toBeInTheDocument();
    expect(within(liveTurn).queryByTestId('step-detail-step_4')).not.toBeInTheDocument();

    // Streaming body arrives + turn completes -> outer timeline + Step 1 & Step 2 MUST stay expanded (sticky!), Step 3 & 4 stay collapsed
    emit({
      type: 'session.delta',
      sessionId: 'sess_main_steps',
      turnId: 'turn_live_4steps',
      text: '四步交替执行已完成。',
    });
    completeMainSend();
    emit({
      type: 'session.turn_completed',
      sessionId: 'sess_main_steps',
      turnId: 'turn_live_4steps',
      steps: fourSteps,
    });

    const persistedTurn = await within(center).findByTestId('assistant-turn-turn_live_4steps');
    expect(within(persistedTurn).getByTestId('turn-timeline-toggle')).toHaveTextContent(
      '过程记录 · 4 步（思考 2 次 · 工具 2 次）',
    );
    expect(within(persistedTurn).getByTestId('turn-timeline-toggle')).toHaveTextContent('2.0s');
    expect(within(persistedTurn).getByTestId('step-toggle-step_1')).toHaveTextContent('思考 · 0.7s');
    expect(within(persistedTurn).getByTestId('step-toggle-step_2')).toHaveTextContent(
      '工具调用 · run_command ls -la · 0.1s',
    );
    expect(within(persistedTurn).getByTestId('step-toggle-step_3')).toHaveTextContent('思考 · 1.1s');
    expect(within(persistedTurn).getByTestId('step-toggle-step_4')).toHaveTextContent(
      '工具调用 · read_file README.md · 0.1s',
    );

    // Sticky expansion preserved after transitioning to persisted turn!
    expect(within(persistedTurn).getByTestId('step-detail-step_1')).toHaveTextContent(
      '第一步思考：先列出项目目录确认文件清单。',
    );
    expect(within(persistedTurn).getByTestId('tool-call-detail-tc_ls')).toHaveTextContent(
      'package.json',
    );
    expect(within(persistedTurn).queryByTestId('step-detail-step_3')).not.toBeInTheDocument();
    expect(within(persistedTurn).queryByTestId('step-detail-step_4')).not.toBeInTheDocument();

    // RightItemsPane parity check: open Item -> single outer row collapsed by default, clicking opens 4 interleaved steps
    const right = screen.getByTestId('right-items-pane');
    await user.click(within(right).getByText('Verify timeline steps'));
    const itemActivity = await within(right).findByTestId('turn-activity-item-turn_item_4steps');
    const itemOuterToggle = within(itemActivity).getByTestId('turn-timeline-toggle');
    expect(itemOuterToggle).toHaveTextContent('过程记录 · 4 步（思考 2 次 · 工具 2 次）');
    expect(itemOuterToggle).toHaveTextContent('2.0s');
    expect(within(itemActivity).queryByTestId('turn-timeline-panel')).not.toBeInTheDocument();

    await user.click(itemOuterToggle);
    const itemKinds = Array.from(itemActivity.querySelectorAll('[data-step-kind]')).map(
      (el) => el.getAttribute('data-step-kind'),
    );
    expect(itemKinds).toEqual(['thinking', 'tools', 'thinking', 'tools']);
    expect(within(itemActivity).queryByTestId('step-detail-step_1')).not.toBeInTheDocument();
    expect(within(itemActivity).queryByTestId('step-detail-step_2')).not.toBeInTheDocument();
    expect(within(itemActivity).queryByTestId('step-detail-step_3')).not.toBeInTheDocument();
    expect(within(itemActivity).queryByTestId('step-detail-step_4')).not.toBeInTheDocument();

    await user.click(within(itemActivity).getByTestId('step-toggle-step_3'));
    expect(within(itemActivity).getByTestId('step-detail-step_3')).toHaveTextContent(
      '第二步思考：发现 README.md',
    );
    expect(within(itemActivity).queryByTestId('step-detail-step_1')).not.toBeInTheDocument();
    expect(within(itemActivity).queryByTestId('step-detail-step_4')).not.toBeInTheDocument();
  });

  it('merges a 14-step multi-minute turn into a single compact outer row (4m 27s) and expands chronologically on click', async () => {
    const user = userEvent.setup();
    const { PersistedTurnActivity } = await import('../src/components/TurnActivityStream.js');
    const baseMs = Date.parse('2026-12-31T08:00:00.000Z');
    const fourteenSteps: TurnStep[] = [];
    for (let i = 0; i < 7; i += 1) {
      const thinkStart = baseMs + i * 38_000;
      const thinkEnd = thinkStart + 12_000;
      fourteenSteps.push({
        id: `step_${i * 2 + 1}`,
        kind: 'thinking',
        content: `第 ${i + 1} 轮思考分析`,
        startedAt: new Date(thinkStart).toISOString(),
        endedAt: new Date(thinkEnd).toISOString(),
        durationMs: 12_000,
        status: 'completed',
      });
      const toolsEnd = i === 6 ? baseMs + 267_000 : thinkEnd + 26_000;
      const callCount = i < 4 ? 3 : 2; // 4*3 + 3*2 = 18 tools
      fourteenSteps.push({
        id: `step_${i * 2 + 2}`,
        kind: 'tools',
        toolCalls: Array.from({ length: callCount }, (_, k) => ({
          toolCallId: `tc_${i}_${k}`,
          toolName: k === 0 ? 'edit_file' : 'read_file',
          status: 'completed' as const,
          ok: true,
          inputSummary: `file_${i}_${k}.ts`,
          durationMs: 500,
        })),
        startedAt: new Date(thinkEnd).toISOString(),
        endedAt: new Date(toolsEnd).toISOString(),
        durationMs: toolsEnd - thinkEnd,
        status: 'completed',
      });
    }

    render(
      <PersistedTurnActivity
        sessionId="sess_14"
        turnId="turn_14"
        turnKey="turn_14"
        steps={fourteenSteps}
      />,
    );

    const outer = screen.getByTestId('turn-timeline-toggle');
    expect(outer).toHaveAttribute('aria-expanded', 'false');
    expect(outer).toHaveTextContent('过程记录 · 14 步（思考 7 次 · 工具 18 次）');
    expect(outer).toHaveTextContent('4m 27s');
    expect(screen.queryByTestId('turn-timeline-panel')).not.toBeInTheDocument();

    await user.click(outer);
    const panel = screen.getByTestId('turn-timeline-panel');
    expect(panel.querySelectorAll('[data-step-kind]')).toHaveLength(14);
  });
});
