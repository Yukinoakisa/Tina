import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TINA_SYSTEM_BOT_ID,
  type Bot,
  type Channel,
  type DaemonEventEnvelope,
  type FilterRule,
  type HarnessDescriptor,
  type RpcMethodMap,
  type RpcMethodName,
  type Session,
} from '@tina/core';
import { App } from '../src/App.js';
import type { ConnectionState, TinaDaemonClientLike } from '../src/lib/daemon-client.js';

function createSettingsRouteBotMockClient() {
  const now = '2026-12-31T10:00:00.000Z';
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
    {
      id: 'bot_sre',
      slug: 'sre-specialist',
      name: 'SRE Specialist',
      role: 'specialist',
      description: 'Handles ops alerts',
      avatar: null,
      defaultHarnessId: 'mock',
      defaultModelId: 'mock-fast',
      defaultThinkingLevel: 'medium',
      soulPath: '/data/memory/bots/sre/SOUL.md',
      memoryPath: '/data/memory/bots/sre/MEMORY.md',
      maxHops: 6,
      tokenBudget: 120000,
      isSystem: false,
      isBuiltin: false,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'bot_qa',
      slug: 'qa-bot',
      name: 'QA Specialist',
      role: 'specialist',
      description: 'Handles regressions',
      avatar: null,
      defaultHarnessId: 'mock',
      defaultModelId: 'mock-fast',
      defaultThinkingLevel: 'medium',
      soulPath: '/data/memory/bots/qa/SOUL.md',
      memoryPath: '/data/memory/bots/qa/MEMORY.md',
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
      id: 'sess_main',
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
      jsonlPath: '/data/transcripts/sess_main.jsonl',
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
  const channels: Channel[] = [
    {
      id: 'chn_ops',
      name: 'Ops Webhook',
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
  let filterRules: FilterRule[] = [];
  const createdRulePayloads: Array<Record<string, unknown>> = [];
  const updatedRulePayloads: Array<Record<string, unknown>> = [];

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

  const client: TinaDaemonClientLike = {
    httpUrl: 'http://127.0.0.1:17633',
    wsUrl: 'ws://127.0.0.1:17633/ws',
    init: vi.fn(async () => ({
      httpUrl: 'http://127.0.0.1:17633',
      wsUrl: 'ws://127.0.0.1:17633/ws',
    })),
    subscribeEvents: vi.fn((_onEvent: (env: DaemonEventEnvelope) => void, onState) => {
      onState?.('connected' as ConnectionState);
      return () => {};
    }),
    call: vi.fn(async <M extends RpcMethodName>(method: M, params?: unknown) => {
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
          return { channels } as RpcMethodMap[M]['result'];
        case 'filterRules.list':
          return { filterRules } as RpcMethodMap[M]['result'];
        case 'filterRules.create': {
          const p = params as Record<string, unknown>;
          createdRulePayloads.push(p);
          const created: FilterRule = {
            id: `rule_${filterRules.length + 1}`,
            channelId: String(p['channelId']),
            name: String(p['name']),
            priority: 100,
            enabled: true,
            matchPattern: (p['matchPattern'] as string | undefined) ?? null,
            senderAllowlistJson: null,
            chatAllowlistJson: null,
            action: p['action'] as FilterRule['action'],
            targetBotId: (p['targetBotId'] as string | null | undefined) ?? null,
            createdAt: now,
          };
          filterRules = [...filterRules, created];
          return { filterRule: created } as RpcMethodMap[M]['result'];
        }
        case 'filterRules.update': {
          const p = params as Record<string, unknown>;
          updatedRulePayloads.push(p);
          const id = String(p['filterRuleId']);
          filterRules = filterRules.map((r) =>
            r.id === id
              ? {
                  ...r,
                  name: (p['name'] as string | undefined) ?? r.name,
                  matchPattern:
                    p['matchPattern'] !== undefined
                      ? (p['matchPattern'] as string | null)
                      : r.matchPattern,
                  action: (p['action'] as FilterRule['action'] | undefined) ?? r.action,
                  targetBotId:
                    p['targetBotId'] !== undefined
                      ? (p['targetBotId'] as string | null)
                      : r.targetBotId,
                }
              : r,
          );
          const updated = filterRules.find((r) => r.id === id)!;
          return { filterRule: updated } as RpcMethodMap[M]['result'];
        }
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

  return { client, createdRulePayloads, updatedRulePayloads };
}

describe('P1 #18 frontend SettingsModal route_bot target bot picker', () => {
  beforeEach(() => {
    window.localStorage.clear();
    delete window.tina;
  });

  it('shows real Bot selector for route_bot rules and allows creating & editing with specialist child Bots', async () => {
    const user = userEvent.setup();
    const mock = createSettingsRouteBotMockClient();

    render(<App client={mock.client} />);

    // Open Settings -> Message Proxy (Channels) tab
    await user.click(await screen.findByRole('button', { name: 'Settings' }));
    await user.click(await screen.findByRole('button', { name: /消息代理/ }));

    // Fill rule name & pattern and select Route to Bot
    const nameInput = await screen.findByPlaceholderText('Rule name');
    const patternInput = screen.getByPlaceholderText('Regex / keyword');
    const actionSelect = screen.getByLabelText('Filter rule action');

    await user.type(nameInput, 'Route P0 Alerts');
    await user.type(patternInput, 'P0');
    await user.selectOptions(actionSelect, 'route_bot');

    // Target bot selector must appear and list all available Bots (including specialist child Bots)
    const botSelect = await screen.findByTestId('filter-rule-target-bot-select');
    expect(botSelect.textContent).toContain('Tina');
    expect(botSelect.textContent).toContain('SRE Specialist');
    expect(botSelect.textContent).toContain('QA Specialist');

    await user.selectOptions(botSelect, 'bot_sre');
    await user.click(screen.getByRole('button', { name: 'Add rule' }));

    await waitFor(() => {
      expect(mock.createdRulePayloads).toHaveLength(1);
    });
    expect(mock.createdRulePayloads[0]).toMatchObject({
      channelId: 'chn_ops',
      name: 'Route P0 Alerts',
      matchPattern: 'P0',
      action: 'route_bot',
      targetBotId: 'bot_sre',
    });

    // Rule list displays the target Bot name and supports editing to another specialist Bot
    expect(await screen.findByText(/-> SRE Specialist/)).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Edit rule Route P0 Alerts' }));
    const editBotSelect = await screen.findByTestId('filter-rule-target-bot-select');
    await user.selectOptions(editBotSelect, 'bot_qa');
    await user.click(screen.getByRole('button', { name: 'Save rule' }));

    await waitFor(() => {
      expect(mock.updatedRulePayloads).toHaveLength(1);
    });
    expect(mock.updatedRulePayloads[0]).toMatchObject({
      filterRuleId: 'rule_1',
      action: 'route_bot',
      targetBotId: 'bot_qa',
    });
    expect(await screen.findByText(/-> QA Specialist/)).toBeTruthy();
  });
});
