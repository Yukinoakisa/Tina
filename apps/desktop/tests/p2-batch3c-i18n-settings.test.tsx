import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TINA_SYSTEM_BOT_ID,
  type Bot,
  type Channel,
  type CronJob,
  type FilterRule,
  type HarnessDescriptor,
  type RpcMethodMap,
  type RpcMethodName,
  type Session,
} from '@tina/core';
import { App } from '../src/App.js';
import type {
  ConnectionState,
  TinaDaemonClientLike,
} from '../src/lib/daemon-client.js';

function createBatch3CMockClient() {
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
        thinkingLevels: ['medium'],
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
      id: 'codex',
      name: 'Codex',
      available: false,
      version: null,
      binaryPath: null,
      capabilities: {
        nativeResume: true,
        hotModelSwitch: true,
        streaming: true,
        thinkingLevels: ['medium'],
        structuredEvents: true,
        worktreeAware: true,
      },
      models: [],
      scannedAt: now,
    },
  ];

  const sessions: Session[] = [
    {
      id: 'sess_3c_main',
      botId: TINA_SYSTEM_BOT_ID,
      itemId: null,
      projectId: null,
      kind: 'bot_main',
      title: 'Tina · 主会话',
      harnessId: 'agy',
      modelId: 'agy-pro',
      thinkingLevel: 'medium',
      worktreePath: null,
      branchName: null,
      jsonlPath: '/data/transcripts/sess_3c_main.jsonl',
      parentSessionId: null,
      forkFromTurnId: null,
      externalSessionId: null,
      status: 'idle',
      createdAt: now,
      updatedAt: now,
      lastActivityAt: now,
    },
  ];

  const channels: Channel[] = [
    {
      id: 'chn_wh_on',
      name: '运维告警 Webhook',
      type: 'webhook',
      enabled: true,
      configJson: '{}',
      debounceMs: 5000,
      status: 'connected',
      lastError: null,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'chn_wh_off',
      name: '备用 Webhook',
      type: 'webhook',
      enabled: false,
      configJson: '{}',
      debounceMs: 5000,
      status: 'disconnected',
      lastError: null,
      createdAt: now,
      updatedAt: now,
    },
  ];

  const filterRules: FilterRule[] = [
    {
      id: 'flt_existing_1',
      channelId: 'chn_wh_on',
      name: '拦截心跳',
      priority: 10,
      enabled: true,
      matchPattern: '^heartbeat$',
      senderAllowlistJson: null,
      chatAllowlistJson: null,
      action: 'drop',
      targetBotId: null,
      createdAt: now,
      updatedAt: now,
    },
  ];

  const cronJobs: CronJob[] = [
    {
      id: 'cron_fail_1',
      name: '每日构建巡检',
      scheduleExpr: '0 9 * * *',
      timezone: 'Asia/Shanghai',
      botId: TINA_SYSTEM_BOT_ID,
      projectId: null,
      promptTemplate: '检查构建状态',
      enabled: true,
      lastRunAt: '2026-12-31T01:00:00.000Z',
      nextRunAt: '2027-01-01T01:00:00.000Z',
      lastStatus: 'failed',
      lastError: '远端仓库连接超时（ETIMEDOUT）',
      lastSessionId: null,
      createdAt: now,
      updatedAt: now,
    },
  ];

  const calls: Array<{ method: string; params: unknown }> = [];

  const client: TinaDaemonClientLike = {
    httpUrl: 'http://127.0.0.1:17633',
    wsUrl: 'ws://127.0.0.1:17633/ws',
    init: vi.fn(async () => ({
      httpUrl: 'http://127.0.0.1:17633',
      wsUrl: 'ws://127.0.0.1:17633/ws',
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
          return { bots } as RpcMethodMap[M]['result'];
        case 'sessions.list':
          return { sessions } as RpcMethodMap[M]['result'];
        case 'sessions.history':
          return { sessionId: 'sess_3c_main', activeTurns: [] } as RpcMethodMap[M]['result'];
        case 'sessions.queueList':
          return { sessionId: 'sess_3c_main', queue: [] } as RpcMethodMap[M]['result'];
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
          return { jobs: cronJobs } as RpcMethodMap[M]['result'];
        case 'channels.list':
          return { channels } as RpcMethodMap[M]['result'];
        case 'filterRules.list':
          return { filterRules } as RpcMethodMap[M]['result'];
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

  return { client, calls };
}

describe('P2 Batch 3C: Chinese Settings UI, Message Proxy validation & live status, Cron nextRunAt/lastError, and engine install hints', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('[P2 #29 + #30 + B5] renders full Chinese settings, engine PATH hint, live webhook status, filter rule validation, and cron nextRunAt/lastError without manual create or Test now button', async () => {
    const user = userEvent.setup();
    const { client, calls } = createBatch3CMockClient();
    render(<App client={client} />);

    // Open Settings modal
    await user.click(await screen.findByRole('button', { name: 'Settings' }));
    const modal = await screen.findByTestId('settings-modal');

    // Appearance tab in Chinese
    expect(within(modal).getByText('主题外观')).toBeInTheDocument();
    expect(within(modal).getByText('强调色')).toBeInTheDocument();

    // [B5] Harnesses tab shows Chinese status + PATH troubleshooting hint for uninstalled engine
    await user.click(within(modal).getByTestId('settings-tab-harnesses'));
    expect(within(modal).getByText('已就绪')).toBeInTheDocument();
    expect(within(modal).getByText('未安装')).toBeInTheDocument();
    expect(within(modal).getByTestId('harness-install-hint-codex')).toHaveTextContent(/PATH/);

    // [P2 #29] Channels tab: enabled webhook shows 运行中 / 就绪, disabled shows 已停用, domestic Feishu only (no Lark)
    await user.click(within(modal).getByTestId('settings-tab-channels'));
    expect(within(modal).getByTestId('channel-status-chn_wh_on')).toHaveTextContent(
      '运行中 / 就绪',
    );
    expect(within(modal).getByTestId('channel-status-chn_wh_off')).toHaveTextContent('已停用');

    const typeSelect = within(modal).getByLabelText('Channel type') as HTMLSelectElement;
    const typeTexts = Array.from(typeSelect.options).map((o) => o.text);
    expect(typeTexts.some((t) => /Lark|国际/i.test(t))).toBe(false);
    expect(typeTexts.some((t) => /飞书/.test(t))).toBe(true);

    // Filter rule displays owning channel name badge
    expect(within(modal).getByTestId('filter-rule-channel-flt_existing_1')).toHaveTextContent(
      '运维告警 Webhook',
    );

    // Reject empty pattern
    const ruleNameInput = within(modal).getByPlaceholderText('规则名称');
    const rulePatternInput = within(modal).getByPlaceholderText('匹配关键字 / 正则表达式');
    await user.type(ruleNameInput, '空表达式测试');
    await user.click(within(modal).getByTestId('submit-filter-rule-btn'));
    expect(within(modal).getByTestId('filter-rule-error')).toHaveTextContent('匹配关键字');
    expect(calls.some((c) => c.method === 'filterRules.create')).toBe(false);

    // Reject exact duplicate under same channel
    await user.type(rulePatternInput, '^heartbeat$');
    await user.click(within(modal).getByTestId('submit-filter-rule-btn'));
    expect(within(modal).getByTestId('filter-rule-error')).toHaveTextContent('完全相同');
    expect(calls.some((c) => c.method === 'filterRules.create')).toBe(false);

    // [P2 #30] Cron tab: shows nextRunAt & lastError, NO create form and NO Test now / 立即测试 button
    await user.click(within(modal).getByTestId('settings-tab-cron'));
    const cronPanel = within(modal).getByTestId('settings-cron-panel');
    expect(within(cronPanel).getByTestId('cron-job-next-run-cron_fail_1')).toHaveTextContent(
      /下次运行：/,
    );
    expect(within(cronPanel).getByTestId('cron-job-error-cron_fail_1')).toHaveTextContent(
      '远端仓库连接超时（ETIMEDOUT）',
    );
    expect(within(cronPanel).queryByRole('button', { name: /Test now|立即测试|新建|创建/i })).toBeNull();
    expect(within(cronPanel).queryByRole('textbox')).toBeNull();
  });

  it('[P2 final] places global Toast at top-center, constrains preview chips against narrow-window clipping, and localizes remaining Toasts and simulator labels into Chinese', async () => {
    const user = userEvent.setup();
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
      {
        id: 'bot_helper',
        slug: 'helper',
        name: '助手',
        role: 'specialist',
        description: 'Helper bot',
        avatar: null,
        defaultHarnessId: 'agy',
        defaultModelId: 'agy-pro',
        defaultThinkingLevel: 'medium',
        soulPath: '/data/memory/bots/helper/SOUL.md',
        memoryPath: '/data/memory/bots/helper/MEMORY.md',
        maxHops: 6,
        tokenBudget: 120000,
        isSystem: false,
        isBuiltin: false,
        createdAt: now,
        updatedAt: now,
      },
    ];
    const sessions: Session[] = [
      {
        id: 'sess_final_1',
        botId: TINA_SYSTEM_BOT_ID,
        itemId: null,
        projectId: null,
        kind: 'bot_main',
        title: 'Tina · 主会话',
        harnessId: 'agy',
        modelId: 'agy-pro',
        thinkingLevel: 'medium',
        worktreePath: null,
        branchName: null,
        jsonlPath: '/data/transcripts/sess_final_1.jsonl',
        parentSessionId: null,
        forkFromTurnId: null,
        externalSessionId: null,
        status: 'streaming',
        createdAt: now,
        updatedAt: now,
        lastActivityAt: now,
      },
    ];
    const channels: Channel[] = [
      {
        id: 'chn_sim_1',
        name: '测试渠道',
        type: 'webhook',
        enabled: true,
        configJson: '{}',
        debounceMs: 5000,
        status: 'connected',
        lastError: null,
        createdAt: now,
        updatedAt: now,
      },
    ];
    let simCallIndex = 0;
    const simResponses = [
      {
        prefilter: { action: 'passed', forcedAction: 'route_bot', reason: '命中路由规则' },
        triage: {
          channelId: 'chn_sim_1',
          messageId: 'm1',
          mergedCount: 1,
          decision: 'NEW_ITEM',
          reason: '已创建待办',
          itemId: 'item_new_1',
          sessionId: null,
          replyDraft: null,
          processedAt: now,
        },
      },
      {
        prefilter: { action: 'blocked', reason: '命中拦截规则' },
        triage: null,
      },
    ];

    const client: TinaDaemonClientLike = {
      httpUrl: 'http://127.0.0.1:17634',
      wsUrl: 'ws://127.0.0.1:17634/ws',
      init: vi.fn(async () => ({
        httpUrl: 'http://127.0.0.1:17634',
        wsUrl: 'ws://127.0.0.1:17634/ws',
      })),
      subscribeEvents: vi.fn((_onEvent, onState) => {
        onState?.('connected' as ConnectionState);
        return () => undefined;
      }),
      call: vi.fn(async <M extends RpcMethodName>(method: M) => {
        switch (method) {
          case 'projects.list':
            return { projects: [] } as RpcMethodMap[M]['result'];
          case 'bots.list':
            return { bots } as RpcMethodMap[M]['result'];
          case 'sessions.list':
            return { sessions } as RpcMethodMap[M]['result'];
          case 'sessions.history':
            return {
              sessionId: 'sess_final_1',
              activeTurns: [
                {
                  turnId: 'turn_long_url',
                  role: 'assistant',
                  content:
                    '请参考 https://very-long-subdomain.example.com/documentation/architecture/guides/narrow-viewport-chip-check',
                  timestamp: now,
                },
              ],
            } as RpcMethodMap[M]['result'];
          case 'sessions.queueList':
            return { sessionId: 'sess_final_1', queue: [] } as RpcMethodMap[M]['result'];
          case 'sessions.stop':
            return { stopped: true, session: { ...sessions[0]!, status: 'idle' } } as RpcMethodMap[M]['result'];
          case 'bots.delete':
            return { deleted: true } as RpcMethodMap[M]['result'];
          case 'items.list':
            return { items: [] } as RpcMethodMap[M]['result'];
          case 'approvals.list':
            return { approvals: [] } as RpcMethodMap[M]['result'];
          case 'harness.scan':
            return { harnesses: [] } as RpcMethodMap[M]['result'];
          case 'settings.get':
            return { settings: { guardrails: { maxHops: 6, tokenBudget: 120000 } } } as RpcMethodMap[M]['result'];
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
            return { channels } as RpcMethodMap[M]['result'];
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
          case 'ingress.simulate':
            return simResponses[simCallIndex++] as RpcMethodMap[M]['result'];
          default:
            return {} as RpcMethodMap[M]['result'];
        }
      }) as TinaDaemonClientLike['call'],
    };

    render(<App client={client} />);

    // 1. Toast container is pinned top-center with pointer-events-none so it never covers bottom buttons
    const toastContainer = await screen.findByTestId('toast-container');
    expect(toastContainer.className).toContain('fixed');
    expect(toastContainer.className).toContain('top-4');
    expect(toastContainer.className).toContain('left-1/2');
    expect(toastContainer.className).toContain('-translate-x-1/2');
    expect(toastContainer.className).toContain('pointer-events-none');
    expect(toastContainer.className).not.toContain('bottom-4');

    // 2. Preview chip container & button enforce max-w-full min-w-0, icon has shrink-0, and subtitle uses Chinese '网页预览'
    const chipsWrap = await screen.findByTestId('message-preview-chips');
    expect(chipsWrap.className).toContain('max-w-full');
    expect(chipsWrap.className).toContain('min-w-0');
    const urlChip = within(chipsWrap).getByRole('button', { name: /网页预览/ });
    expect(urlChip.className).toContain('max-w-full');
    expect(urlChip.className).toContain('min-w-0');
    expect(urlChip.querySelector('svg')?.getAttribute('class')).toContain('shrink-0');
    const chipSpans = Array.from(urlChip.querySelectorAll('span'));
    for (const span of chipSpans) {
      expect(span.className).toContain('min-w-0');
      expect(span.className).toContain('truncate');
    }

    // 3. Stop generation emits Chinese toast '已停止生成' inside pointer-events-auto toast item
    await user.click(screen.getByTestId('stop-generation-btn'));
    const stopToast = await screen.findByTestId('toast-notice');
    expect(stopToast).toHaveTextContent('已停止生成');
    expect(stopToast.className).toContain('pointer-events-auto');

    // 4. Delete Bot emits Chinese toast '已删除机器人'
    await user.click(screen.getByRole('button', { name: 'Delete 助手' }));
    await user.click(await screen.findByTestId('confirm-delete-bot-btn'));
    expect(await screen.findByTestId('toast-notice')).toHaveTextContent('已删除机器人');

    // 5. Settings -> 消息代理 simulator displays Chinese labels (放行 · 路由到机器人, 新建待办, 拦截)
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    const modal = await screen.findByTestId('settings-modal');
    await user.click(within(modal).getByTestId('settings-tab-channels'));
    const simInput = within(modal).getByLabelText('Simulated message text');
    await user.type(simInput, '路由测试');
    await user.click(within(modal).getByRole('button', { name: /发送测试/ }));
    const simResult1 = await within(modal).findByTestId('ingress-simulator-result');
    expect(simResult1).toHaveTextContent('预过滤：放行 · 路由到机器人');
    expect(simResult1).toHaveTextContent('新建待办');

    await user.click(within(modal).getByRole('button', { name: /发送测试/ }));
    const simResult2 = await within(modal).findByTestId('ingress-simulator-result');
    expect(simResult2).toHaveTextContent('预过滤：拦截');
  });
});
