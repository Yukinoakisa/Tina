import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TINA_SYSTEM_BOT_ID,
  type Approval,
  type Bot,
  type DaemonEventEnvelope,
  type HarnessDescriptor,
  type Item,
  type ItemEvent,
  type Project,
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

function createMockDaemonClient() {
  const now = '2026-12-31T04:00:00.000Z';
  const globalGuardrails = { maxHops: 6, tokenBudget: 120000 };

  const projects: Project[] = [
    {
      id: 'proj_1',
      name: 'tina-workspace',
      rootPath: '/workspace/tina',
      defaultBranch: 'main',
      gitRemote: null,
      contextPath: '/workspace/tina/.tina/context.md',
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
      description: 'Built-in coordinator',
      avatar: null,
      defaultHarnessId: 'mock',
      defaultModelId: 'mock-pro',
      defaultThinkingLevel: 'medium',
      soulPath: '/data/memory/bots/tina/SOUL.md',
      memoryPath: '/data/memory/bots/tina/MEMORY.md',
      maxHops: 6,
      tokenBudget: 120000,
      isSystem: true,
      isBuiltin: true,
      systemPrompt: 'Keep replies crisp and structured.',
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'bot_builder',
      slug: 'builder',
      name: 'Builder',
      role: 'specialist',
      description: 'Implementation specialist',
      avatar: null,
      defaultHarnessId: 'dsh',
      defaultModelId: 'provider/beta-model',
      defaultThinkingLevel: 'high',
      soulPath: '/data/memory/bots/builder/SOUL.md',
      memoryPath: '/data/memory/bots/builder/MEMORY.md',
      maxHops: 6,
      tokenBudget: 120000,
      isSystem: false,
      isBuiltin: false,
      createdAt: now,
      updatedAt: now,
    },
  ];

  const items: Item[] = [
    {
      id: 'item_wal',
      projectId: 'proj_1',
      title: 'SQLite WAL retention policy',
      summary: 'Waiting for snapshot count decision',
      status: 'needs_you',
      priority: 'high',
      ownerBotId: TINA_SYSTEM_BOT_ID,
      assigneeBotId: 'bot_builder',
      parentItemId: null,
      sourceChannel: null,
      sourceRef: null,
      version: 1,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    },
    {
      id: 'item_rpc',
      projectId: 'proj_1',
      title: 'Verify Daemon SSE reconnect',
      summary: 'Streaming deltas active',
      status: 'in_progress',
      priority: 'normal',
      ownerBotId: TINA_SYSTEM_BOT_ID,
      assigneeBotId: null,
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
      id: 'appr_wal',
      itemId: 'item_wal',
      sessionId: 'sess_item_wal',
      botId: TINA_SYSTEM_BOT_ID,
      kind: 'decision',
      title: 'Choose WAL snapshot retention',
      prompt: 'Keep 7 daily snapshots before pruning?',
      options: [
        { id: 'keep_7', label: 'Keep 7 snapshots', style: 'primary' },
        { id: 'keep_3', label: 'Keep 3 snapshots', style: 'secondary' },
      ],
      recommendedOptionId: 'keep_7',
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

  const sessions: Session[] = [
    {
      id: 'sess_main',
      botId: TINA_SYSTEM_BOT_ID,
      itemId: null,
      projectId: 'proj_1',
      kind: 'bot_main',
      title: 'Tina · Main',
      harnessId: 'mock',
      modelId: 'mock-pro',
      thinkingLevel: 'medium',
      worktreePath: '/workspace/tina',
      branchName: 'main',
      jsonlPath: '/data/transcripts/sess_main.jsonl',
      parentSessionId: null,
      forkFromTurnId: null,
      externalSessionId: null,
      status: 'idle',
      createdAt: now,
      updatedAt: now,
      lastActivityAt: now,
    },
    {
      id: 'sess_item_wal',
      botId: TINA_SYSTEM_BOT_ID,
      itemId: 'item_wal',
      projectId: 'proj_1',
      kind: 'item_primary',
      title: 'Tina · SQLite WAL retention policy',
      harnessId: 'mock',
      modelId: 'mock-pro',
      thinkingLevel: 'medium',
      worktreePath: '/workspace/tina',
      branchName: 'main',
      jsonlPath: '/data/transcripts/sess_item_wal.jsonl',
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
    sess_main: [
      {
        turnId: 'turn_1',
        role: 'user',
        content: 'Review the current architecture diff and docs.',
        timestamp: now,
      },
      {
        turnId: 'turn_1',
        role: 'assistant',
        content:
          'Inspect diff:worktree, read `docs/ARCHITECTURE.md`, or open https://example.com/tina-spec for details.',
        reasoning: 'Checked workspace files and diff state.',
        harnessId: 'mock',
        modelId: 'mock-pro',
        thinkingLevel: 'medium',
        diffSummary: {
          worktreePath: '/workspace/tina',
          branchName: 'tina/item_wal-wal-policy',
          commitSha: null,
          filesChanged: 2,
          additions: 61,
          deletions: 11,
          files: [
            { path: 'src/app.ts', status: 'modified', additions: 40, deletions: 11 },
            { path: 'src/wal.ts', status: 'added', additions: 21, deletions: 0 },
          ],
        },
        timestamp: now,
      },
    ],
    sess_item_wal: [
      {
        turnId: 'item_turn_1',
        role: 'assistant',
        content: 'WAL snapshots are ready. Please pick a retention window below.',
        diffSummary: {
          worktreePath: '/workspace/tina',
          branchName: 'tina/item_wal-wal-policy',
          commitSha: null,
          filesChanged: 2,
          additions: 61,
          deletions: 11,
          files: [
            { path: 'src/app.ts', status: 'modified', additions: 40, deletions: 11 },
            { path: 'src/wal.ts', status: 'added', additions: 21, deletions: 0 },
          ],
        },
        timestamp: now,
      },
    ],
  };

  const itemEventsByItem: Record<string, ItemEvent[]> = {
    item_wal: [
      {
        id: 'ievt_wal_created',
        itemId: 'item_wal',
        kind: 'created',
        authorRole: 'system',
        authorBotId: TINA_SYSTEM_BOT_ID,
        linkedSessionId: null,
        content: '已创建待办「SQLite WAL retention policy」',
        metadata: null,
        createdAt: now,
      },
      {
        id: 'ievt_wal_progress',
        itemId: 'item_wal',
        kind: 'progress',
        authorRole: 'tina',
        authorBotId: TINA_SYSTEM_BOT_ID,
        linkedSessionId: null,
        content: 'WAL snapshots are ready. Please pick a retention window below.',
        metadata: null,
        createdAt: now,
      },
    ],
  };

  const harnesses: HarnessDescriptor[] = [
    {
      id: 'agy',
      name: 'Antigravity',
      binaryPath: '/usr/local/bin/agy',
      version: '2.0.0',
      available: true,
      capabilities: {
        nativeResume: true,
        hotModelSwitch: true,
        streaming: true,
        thinkingLevels: ['low', 'medium', 'high', 'xhigh'],
        structuredEvents: true,
        worktreeAware: true,
      },
      models: [
        {
          id: 'alpha-model',
          baseModelId: 'alpha-model',
          harnessId: 'agy',
          providerId: 'agy',
          displayName: 'Alpha Model',
          supportsThinking: true,
          defaultThinkingLevel: 'medium',
          efforts: [
            { level: 'low', label: 'Low', resolvedModelId: 'alpha-model-low' },
            { level: 'medium', label: 'Medium', resolvedModelId: 'alpha-model-medium' },
            { level: 'high', label: 'High', resolvedModelId: 'alpha-model-high' },
            { level: 'xhigh', label: 'XHigh', resolvedModelId: 'alpha-model-xhigh' },
          ],
          supportedThinkingLevels: ['low', 'medium', 'high', 'xhigh'],
        },
        {
          id: 'gamma-fixed',
          baseModelId: 'gamma-fixed',
          harnessId: 'agy',
          providerId: 'agy',
          displayName: 'Gamma Fixed',
          supportsThinking: false,
          efforts: [],
          supportedThinkingLevels: [],
        },
      ],
      scannedAt: now,
    },
    {
      id: 'dsh',
      name: 'DeepSeek Harness',
      binaryPath: '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh',
      version: '0.3.0-rc.4',
      available: true,
      capabilities: {
        nativeResume: true,
        hotModelSwitch: true,
        streaming: true,
        thinkingLevels: ['low', 'high', 'max'],
        structuredEvents: true,
        worktreeAware: true,
      },
      models: [
        {
          id: 'provider/beta-model',
          baseModelId: 'provider/beta-model',
          harnessId: 'dsh',
          providerId: 'provider',
          provider: 'provider',
          displayName: 'Beta Model',
          supportsThinking: true,
          defaultThinkingLevel: 'high',
          efforts: [
            { level: 'low', label: 'Low' },
            { level: 'high', label: 'High' },
            { level: 'max', label: 'Max' },
          ],
          supportedThinkingLevels: ['low', 'high', 'max'],
        },
      ],
      scannedAt: now,
    },
    {
      id: 'mock',
      name: 'Simulator',
      binaryPath: '/mock/bin/mock',
      version: '1.0.0-mock',
      available: true,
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
          harnessId: 'mock',
          providerId: 'mock',
          displayName: 'Mock Pro',
          supportsThinking: true,
          defaultThinkingLevel: 'medium',
          efforts: [
            { level: 'low', label: 'Low' },
            { level: 'medium', label: 'Medium' },
            { level: 'high', label: 'High' },
          ],
          supportedThinkingLevels: ['low', 'medium', 'high'],
        },
      ],
      scannedAt: now,
    },
  ];

  let eventListener: ((env: DaemonEventEnvelope) => void) | null = null;
  let seq = 1;
  const calls: Array<{ method: string; params: unknown }> = [];

  const emit = (event: DaemonEventEnvelope['event']) => {
    eventListener?.({
      seq: seq++,
      timestamp: new Date().toISOString(),
      event,
    });
  };

  const cronJobs: Array<{
    id: string;
    name: string;
    enabled: boolean;
    scheduleExpr: string;
    timezone: string;
    botId: string;
    projectId: string | null;
    promptTemplate: string;
    lastRunAt: string | null;
    nextRunAt: string | null;
    lastStatus: 'idle' | 'running' | 'succeeded' | 'failed';
    lastError?: string | null;
    lastSessionId?: string | null;
    createdAt: string;
    updatedAt: string;
  }> = [];

  const channels: Array<{
    id: string;
    name: string;
    type: 'feishu_ws' | 'webhook' | 'local_cli';
    enabled: boolean;
    configJson: string;
    debounceMs: number;
    status: 'disconnected' | 'connecting' | 'connected' | 'error';
    lastError: string | null;
    createdAt: string;
    updatedAt: string;
  }> = [];

  const ingressStats = {
    received: 0,
    blocked: 0,
    deduped: 0,
    merged: 0,
    passed: 0,
    ignored: 0,
    updatedItem: 0,
    createdItem: 0,
    byChannel: [] as Array<Record<string, unknown>>,
  };

  const client: TinaDaemonClientLike = {
    httpUrl: 'http://127.0.0.1:17420',
    wsUrl: 'ws://127.0.0.1:17420/ws',
    init: vi.fn(async () => ({
      httpUrl: 'http://127.0.0.1:17420',
      wsUrl: 'ws://127.0.0.1:17420/ws',
    })),
    subscribeEvents: vi.fn(
      (
        onEvent: (env: DaemonEventEnvelope) => void,
        onState?: (s: ConnectionState) => void,
      ) => {
        eventListener = onEvent;
        onState?.('connected');
        return () => {
          eventListener = null;
        };
      },
    ),
    call: vi.fn(async <M extends RpcMethodName>(method: M, params?: unknown) => {
      calls.push({ method, params });

      switch (method) {
        case 'projects.list':
          return { projects } as RpcMethodMap[M]['result'];
        case 'bots.list':
          return { bots: bots.map((b) => ({ ...b })) } as RpcMethodMap[M]['result'];
        case 'settings.get':
          return {
            settings: {
              guardrails: { ...globalGuardrails },
            },
          } as RpcMethodMap[M]['result'];
        case 'settings.update': {
          const p = params as {
            guardrails?: { maxHops?: number; tokenBudget?: number };
          };
          if (p.guardrails?.maxHops !== undefined) {
            globalGuardrails.maxHops = p.guardrails.maxHops;
          }
          if (p.guardrails?.tokenBudget !== undefined) {
            globalGuardrails.tokenBudget = p.guardrails.tokenBudget;
          }
          return {
            settings: {
              guardrails: { ...globalGuardrails },
            },
          } as RpcMethodMap[M]['result'];
        }
        case 'bots.create': {
          const p = params as {
            slug?: string;
            name: string;
            description?: string;
            systemPrompt?: string | null;
            defaultHarnessId?: Bot['defaultHarnessId'];
            defaultModelId?: string | null;
            defaultThinkingLevel?: Bot['defaultThinkingLevel'];
            maxHops?: number;
            tokenBudget?: number;
          };
          const autoSlug =
            p.slug?.trim() ||
            p.name
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, '-')
              .replace(/^-|-$/g, '') ||
            `bot-${bots.length + 1}`;
          const created: Bot = {
            id: `bot_${bots.length + 1}`,
            slug: autoSlug,
            name: p.name,
            role: 'specialist',
            description: p.description ?? null,
            avatar: null,
            defaultHarnessId: p.defaultHarnessId ?? 'mock',
            defaultModelId: p.defaultModelId ?? null,
            defaultThinkingLevel: p.defaultThinkingLevel ?? 'medium',
            soulPath: `/data/memory/bots/${autoSlug}/SOUL.md`,
            memoryPath: `/data/memory/bots/${autoSlug}/MEMORY.md`,
            maxHops: p.maxHops ?? globalGuardrails.maxHops,
            tokenBudget: p.tokenBudget ?? globalGuardrails.tokenBudget,
            isSystem: false,
            isBuiltin: false,
            systemPrompt: p.systemPrompt ?? null,
            createdAt: now,
            updatedAt: now,
          };
          bots.push(created);
          return { bot: { ...created } } as RpcMethodMap[M]['result'];
        }
        case 'bots.update': {
          const p = params as {
            botId: string;
            name?: string;
            description?: string | null;
            systemPrompt?: string | null;
            defaultHarnessId?: Bot['defaultHarnessId'];
            defaultModelId?: string | null;
            defaultThinkingLevel?: Bot['defaultThinkingLevel'];
          };
          const target = bots.find((b) => b.id === p.botId)!;
          if (p.name !== undefined) target.name = p.name;
          if (p.description !== undefined) target.description = p.description;
          if (p.systemPrompt !== undefined) target.systemPrompt = p.systemPrompt;
          if (p.defaultHarnessId !== undefined) target.defaultHarnessId = p.defaultHarnessId;
          if (p.defaultModelId !== undefined) target.defaultModelId = p.defaultModelId;
          if (p.defaultThinkingLevel !== undefined) {
            target.defaultThinkingLevel = p.defaultThinkingLevel;
          }
          return { bot: { ...target } } as RpcMethodMap[M]['result'];
        }
        case 'bots.delete': {
          const p = params as { botId: string };
          const idx = bots.findIndex((b) => b.id === p.botId);
          if (idx >= 0) bots.splice(idx, 1);
          return { deleted: idx >= 0 } as RpcMethodMap[M]['result'];
        }
        case 'sessions.list':
          return { sessions: sessions.map((s) => ({ ...s })) } as RpcMethodMap[M]['result'];
        case 'sessions.create': {
          const p = params as {
            botId: string;
            kind?: Session['kind'];
            title?: string | null;
            harnessId?: Session['harnessId'];
            modelId?: string | null;
            thinkingLevel?: Session['thinkingLevel'];
          };
          const ts = new Date(Date.parse(now) + (sessions.length + 1) * 1000).toISOString();
          const created: Session = {
            id: `sess_created_${sessions.length + 1}`,
            botId: p.botId,
            itemId: null,
            projectId: 'proj_1',
            kind: p.kind ?? 'bot_main',
            title: p.title ?? 'New session',
            harnessId: p.harnessId ?? 'mock',
            modelId: p.modelId ?? 'mock-pro',
            thinkingLevel: p.thinkingLevel ?? 'medium',
            worktreePath: '/workspace/tina',
            branchName: 'main',
            jsonlPath: `/data/transcripts/sess_created_${sessions.length + 1}.jsonl`,
            parentSessionId: null,
            forkFromTurnId: null,
            externalSessionId: null,
            status: 'idle',
            createdAt: ts,
            updatedAt: ts,
            lastActivityAt: ts,
          };
          sessions.unshift(created);
          turnsBySession[created.id] = [];
          return { session: { ...created } } as RpcMethodMap[M]['result'];
        }
        case 'sessions.delete': {
          const p = params as { sessionId: string };
          const idx = sessions.findIndex((s) => s.id === p.sessionId);
          if (idx >= 0) sessions.splice(idx, 1);
          delete turnsBySession[p.sessionId];
          return { deleted: idx >= 0 } as RpcMethodMap[M]['result'];
        }
        case 'items.list':
          return { items } as RpcMethodMap[M]['result'];
        case 'items.events': {
          const { itemId } = params as { itemId: string };
          return {
            item: items.find((i) => i.id === itemId) ?? items[0]!,
            events: [...(itemEventsByItem[itemId] ?? [])],
            approvals: approvals.filter((a) => a.itemId === itemId),
          } as RpcMethodMap[M]['result'];
        }
        case 'items.comment': {
          const { itemId, content, attachments } = params as {
            itemId: string;
            content: string;
            attachments?: Array<{ path: string; mimeType?: string }>;
          };
          const createdEvt: ItemEvent = {
            id: `ievt_comment_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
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
          emit({
            type: 'item.event_created',
            itemId,
            event: createdEvt,
          });
          emit({
            type: 'item.tina_wake_status',
            itemId,
            status: 'running',
          });
          return {
            item: items.find((i) => i.id === itemId) ?? items[0]!,
            event: createdEvt,
            wakeTriggered: true,
          } as RpcMethodMap[M]['result'];
        }
        case 'approvals.list':
          return { approvals } as RpcMethodMap[M]['result'];
        case 'harness.scan':
          return { harnesses } as RpcMethodMap[M]['result'];
        case 'usage.summary':
          return {
            totalInputTokens: 1200,
            totalOutputTokens: 480,
            totalTokens: 1680,
            totalCostUsd: 0.012,
            entries: [],
          } as RpcMethodMap[M]['result'];
        case 'cronJobs.list':
          return { jobs: [...cronJobs] } as RpcMethodMap[M]['result'];
        case 'cronJobs.update': {
          const p = params as { cronJobId: string; enabled?: boolean };
          const job = cronJobs.find((j) => j.id === p.cronJobId)!;
          if (p.enabled !== undefined) job.enabled = p.enabled;
          return { job: { ...job } } as RpcMethodMap[M]['result'];
        }
        case 'cronJobs.delete': {
          const p = params as { cronJobId: string };
          const idx = cronJobs.findIndex((j) => j.id === p.cronJobId);
          if (idx >= 0) cronJobs.splice(idx, 1);
          return { deleted: idx >= 0 } as RpcMethodMap[M]['result'];
        }
        case 'cronJobs.create': {
          const p = params as {
            name: string;
            scheduleExpr: string;
            timezone?: string;
            botId?: string;
            promptTemplate: string;
            enabled?: boolean;
          };
          const job = {
            id: `cron_${cronJobs.length + 1}`,
            name: p.name,
            enabled: p.enabled ?? true,
            scheduleExpr: p.scheduleExpr,
            timezone: p.timezone ?? 'UTC',
            botId: p.botId ?? TINA_SYSTEM_BOT_ID,
            projectId: null,
            promptTemplate: p.promptTemplate,
            lastRunAt: null,
            nextRunAt: '2027-01-01T01:00:00.000Z',
            lastStatus: 'idle' as const,
            lastError: null,
            lastSessionId: null,
            createdAt: now,
            updatedAt: now,
          };
          cronJobs.unshift(job);
          return { job } as RpcMethodMap[M]['result'];
        }
        case 'cronJobs.trigger': {
          const p = params as { cronJobId: string };
          const job = cronJobs.find((j) => j.id === p.cronJobId)!;
          job.lastStatus = 'succeeded';
          job.lastRunAt = now;
          job.lastSessionId = 'sess_cron_1';
          return {
            job: { ...job },
            sessionId: 'sess_cron_1',
            status: 'succeeded',
            outputText: 'Cron digest ready',
            errorMessage: null,
            triggeredAt: now,
            nextRunAt: job.nextRunAt,
          } as RpcMethodMap[M]['result'];
        }
        case 'channels.list':
          return { channels: [...channels] } as RpcMethodMap[M]['result'];
        case 'channels.create': {
          const p = params as {
            name: string;
            type: 'feishu_ws' | 'webhook' | 'local_cli';
            enabled?: boolean;
            configJson?: string;
            debounceMs?: number;
          };
          const channel = {
            id: `chn_${channels.length + 1}`,
            name: p.name,
            type: p.type,
            enabled: p.enabled ?? true,
            configJson: p.configJson ?? '{}',
            debounceMs: p.debounceMs ?? 5000,
            status: 'connected' as const,
            lastError: null,
            createdAt: now,
            updatedAt: now,
          };
          channels.unshift(channel);
          return { channel } as RpcMethodMap[M]['result'];
        }
        case 'filterRules.list':
          return { filterRules: [] } as RpcMethodMap[M]['result'];
        case 'ingress.stats':
          return { stats: { ...ingressStats } } as RpcMethodMap[M]['result'];
        case 'ingress.recent':
          return { results: [] } as RpcMethodMap[M]['result'];
        case 'ingress.simulate': {
          const p = params as {
            channelId: string;
            text: string;
            senderName?: string;
          };
          ingressStats.received += 1;
          ingressStats.passed += 1;
          ingressStats.createdItem += 1;
          const newItem: Item = {
            id: `item_sim_${items.length + 1}`,
            projectId: 'proj_1',
            title: p.text.slice(0, 60),
            summary: `Inbound from ${p.senderName ?? 'Tester'}`,
            status: 'in_progress',
            priority: 'high',
            ownerBotId: TINA_SYSTEM_BOT_ID,
            assigneeBotId: null,
            parentItemId: null,
            sourceChannel: p.channelId,
            sourceRef: 'team-eng',
            version: 1,
            createdAt: now,
            updatedAt: now,
            completedAt: null,
          };
          items.unshift(newItem);
          const replyDraft = `${p.senderName ?? 'Tester'}, got it — tracked under "${newItem.title}" (${newItem.id}).`;
          return {
            prefilter: { action: 'passed', reason: 'Bot mentioned (@me) force-allow' },
            triage: {
              channelId: p.channelId,
              messageId: 'sim_1',
              mergedCount: 1,
              decision: 'NEW_ITEM',
              reason: 'Bot mentioned with new actionable request',
              itemId: newItem.id,
              sessionId: 'sess_item_sim',
              replyDraft,
              processedAt: now,
            },
          } as RpcMethodMap[M]['result'];
        }
        case 'sessions.history': {
          const p = params as { sessionId: string };
          return {
            sessionId: p.sessionId,
            activeTurns: turnsBySession[p.sessionId] ?? [],
          } as RpcMethodMap[M]['result'];
        }
        case 'sessions.update': {
          const p = params as {
            sessionId: string;
            harnessId?: Session['harnessId'];
            modelId?: string | null;
            thinkingLevel?: Session['thinkingLevel'];
          };
          const target = sessions.find((s) => s.id === p.sessionId)!;
          if (p.harnessId !== undefined) target.harnessId = p.harnessId;
          if (p.modelId !== undefined) target.modelId = p.modelId;
          if (p.thinkingLevel !== undefined) target.thinkingLevel = p.thinkingLevel;
          return { session: { ...target } } as RpcMethodMap[M]['result'];
        }
        case 'sessions.switchModel': {
          const p = params as {
            sessionId: string;
            modelId: string;
            thinkingLevel?: Session['thinkingLevel'];
          };
          const target = sessions.find((s) => s.id === p.sessionId)!;
          target.modelId = p.modelId;
          if (p.thinkingLevel) target.thinkingLevel = p.thinkingLevel;
          emit({
            type: 'session.model_switched',
            session: { ...target },
            previousModelId: target.modelId,
            thinkingLevel: target.thinkingLevel,
          });
          return { session: { ...target } } as RpcMethodMap[M]['result'];
        }
        case 'sessions.switchHarness': {
          const p = params as {
            sessionId: string;
            harnessId: Session['harnessId'];
            modelId?: string;
            thinkingLevel?: Session['thinkingLevel'];
          };
          const target = sessions.find((s) => s.id === p.sessionId)!;
          const prevHarness = target.harnessId;
          target.harnessId = p.harnessId;
          if (p.modelId) target.modelId = p.modelId;
          if (p.thinkingLevel) target.thinkingLevel = p.thinkingLevel;
          emit({
            type: 'session.harness_switched',
            session: { ...target },
            previousHarnessId: prevHarness,
            targetHarnessId: p.harnessId,
            handoffTriggered: true,
          });
          return {
            session: { ...target },
            handoffContext: {
              sessionId: target.id,
              previousHarnessId: prevHarness ?? 'mock',
              targetHarnessId: p.harnessId,
              worktreePath: null,
              branchName: null,
              gitStatusSummary: null,
              gitDiffStat: null,
              recentTurns: [],
              memory: {
                globalMemory: null,
                botSoul: null,
                botMemory: null,
                projectContext: null,
              },
              generatedAt: now,
            },
          } as RpcMethodMap[M]['result'];
        }
        case 'sessions.send': {
          const p = params as {
            sessionId: string;
            prompt: string;
            linkedItemId?: string | null;
          };
          if (p.prompt.includes('TRIGGER_ERROR')) {
            const errMessage = 'error: invalid model selection (simulated)';
            const mainTurns = turnsBySession[p.sessionId] ?? [];
            mainTurns.push(
              { turnId: `turn_err_${Date.now()}`, role: 'user', content: p.prompt, timestamp: now },
              {
                turnId: `evt_err_${Date.now()}`,
                role: 'system',
                level: 'error',
                content: errMessage,
                timestamp: now,
              },
            );
            turnsBySession[p.sessionId] = mainTurns;
            emit({
              type: 'session.error',
              sessionId: p.sessionId,
              level: 'error',
              message: errMessage,
            });
            throw new Error(errMessage);
          }
          const turnId = `turn_${Date.now()}`;
          const replyText = `Acknowledged: ${p.prompt}`;
          const mainTurns = turnsBySession[p.sessionId] ?? [];
          mainTurns.push(
            { turnId, role: 'user', content: p.prompt, timestamp: now },
            { turnId, role: 'assistant', content: replyText, timestamp: now },
          );
          turnsBySession[p.sessionId] = mainTurns;

          let syncedSessionId: string | null = null;
          if (p.linkedItemId === 'item_wal') {
            syncedSessionId = 'sess_item_wal';
            turnsBySession['sess_item_wal'] = [
              ...(turnsBySession['sess_item_wal'] ?? []),
              {
                turnId,
                role: 'user',
                content: p.prompt,
                sourceSessionId: p.sessionId,
                timestamp: now,
              },
              {
                turnId,
                role: 'assistant',
                content: replyText,
                timestamp: now,
              },
            ];
            emit({
              type: 'item.message_synced',
              itemId: p.linkedItemId,
              sourceSessionId: p.sessionId,
              targetSessionId: syncedSessionId,
              turnId,
            });
          }

          return {
            session: sessions[0]!,
            turn: { turnId, workerId: 'wrk_1', text: replyText, aborted: false },
            syncedItemId: syncedSessionId ? p.linkedItemId : null,
            syncedSessionId,
          } as RpcMethodMap[M]['result'];
        }
        case 'approvals.resolve': {
          const p = params as { approvalId: string; selectedOptionId: string };
          const targetApproval = approvals.find((a) => a.id === p.approvalId)!;
          targetApproval.status = 'resolved';
          targetApproval.selectedOptionId = p.selectedOptionId;
          const targetItem = items.find((i) => i.id === targetApproval.itemId)!;
          targetItem.status = 'in_progress';
          targetItem.version += 1;
          return {
            approval: { ...targetApproval },
            item: { ...targetItem },
          } as RpcMethodMap[M]['result'];
        }
        case 'preview.readDiff':
          return {
            worktreePath: '/workspace/tina',
            branchName: 'tina/item_wal-wal-policy',
            isGitRepo: true,
            mode: 'worktree',
            commitSha: null,
            filesChanged: 2,
            additions: 2,
            deletions: 1,
            totalAdditions: 2,
            totalDeletions: 1,
            files: [
              {
                path: 'src/app.ts',
                status: 'modified',
                additions: 2,
                deletions: 1,
                patch:
                  'diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1,2 @@\n-export const v = 1;\n+export const v = 2;\n+export const ready = true;\n',
              },
              {
                path: 'src/wal.ts',
                status: 'added',
                additions: 1,
                deletions: 0,
                patch:
                  'diff --git a/src/wal.ts b/src/wal.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/wal.ts\n@@ -0,0 +1 @@\n+export const wal = true;\n',
              },
            ],
            unifiedDiff:
              'diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1,2 @@\n-export const v = 1;\n+export const v = 2;\n+export const ready = true;\n',
          } as RpcMethodMap[M]['result'];
        case 'sessions.rollover': {
          const p = (params ?? {}) as { sessionId?: string; reason?: 'manual' | 'max_turns' | 'max_tokens' };
          const oldSess =
            sessions.find((s) => s.id === (p.sessionId ?? 'sess_main')) ?? sessions[0]!;
          oldSess.status = 'archived';
          oldSess.archivedAt = now;
          const handoffSummary =
            'Rolled over from session sess_main (reason: manual).\nActive items (2):\n- [needs_you] SQLite WAL retention policy (item_wal)\n- [in_progress] Verify Daemon SSE reconnect (item_rpc)';
          const newSess: Session = {
            ...oldSess,
            id: `sess_main_rollover_${sessions.length + 1}`,
            title: 'Tina · Main #2',
            parentSessionId: oldSess.id,
            handoffSummary,
            status: 'idle',
            archivedAt: null,
          };
          sessions.unshift(newSess);
          turnsBySession[newSess.id] = [];
          emit({
            type: 'session.rolled_over',
            archivedSession: { ...oldSess },
            newSession: { ...newSess },
            reason: p.reason ?? 'manual',
            activeItemsIncluded: 2,
            handoffSummary,
          });
          return {
            archivedSession: { ...oldSess },
            newSession: { ...newSess },
            reason: p.reason ?? 'manual',
            activeItemsIncluded: 2,
            handoffSummary,
          } as RpcMethodMap[M]['result'];
        }
        case 'preview.readFile': {
          const p = params as { path: string };
          return {
            path: `/workspace/tina/${p.path}`,
            name: p.path.split('/').pop() ?? p.path,
            mimeType: 'text/markdown',
            language: 'markdown',
            isBinary: false,
            sizeBytes: 128,
            content: '# Tina Architecture\n\nBot-first control plane.',
          } as RpcMethodMap[M]['result'];
        }
        default:
          return {} as RpcMethodMap[M]['result'];
      }
    }),
  };

  return { client, calls, emit, cronJobs, sessions, turnsBySession };
}

beforeEach(() => {
  window.localStorage.clear();
  document.documentElement.className = '';
  delete document.documentElement.dataset['theme'];
  delete document.documentElement.dataset['accent'];
});

describe('Tina ADE M2 Desktop Workbench', () => {
  it('defaults to Warm Paper light theme + Slate Blue accent and persists Dark Graphite / Terracotta switches in Settings', async () => {
    const user = userEvent.setup();
    const { client } = createMockDaemonClient();
    render(<App client={client} />);

    await waitFor(() => {
      expect(screen.getByTestId('left-sidebar')).toBeInTheDocument();
    });

    // Default theme: Warm Paper (light) + Slate Blue
    expect(document.documentElement.classList.contains('dark')).toBe(false);
    expect(document.documentElement.dataset['theme']).toBe('light');
    expect(document.documentElement.dataset['accent']).toBe('slate');

    // Open Settings -> Appearance and switch to Graphite dark + Terracotta accent
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    const modal = await screen.findByTestId('settings-modal');
    await user.click(within(modal).getByRole('button', { name: /Graphite/i }));
    await user.click(within(modal).getByRole('button', { name: /Terracotta/i }));

    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(document.documentElement.dataset['theme']).toBe('dark');
    expect(document.documentElement.dataset['accent']).toBe('terracotta');
    expect(window.localStorage.getItem('tina.theme')).toBe('dark');
    expect(window.localStorage.getItem('tina.accent')).toBe('terracotta');
  });

  it('enforces three-pane responsibilities: no Needs you cards in center pane, no fixed Diff tab in right pane', async () => {
    const { client } = createMockDaemonClient();
    render(<App client={client} />);

    const left = await screen.findByTestId('left-sidebar');
    const center = screen.getByTestId('center-chat-pane');
    const right = screen.getByTestId('right-items-pane');

    // Left sidebar shows Bots + Sessions + Settings
    expect(within(left).getAllByText('Tina').length).toBeGreaterThanOrEqual(1);
    expect(await within(left).findByText('Builder')).toBeInTheDocument();
    expect(within(left).getByRole('button', { name: 'Settings' })).toBeInTheDocument();

    // Center pane has bottom composer & NO Needs you decision cards
    expect(within(center).getByLabelText('Message composer')).toBeInTheDocument();
    expect(within(center).getByLabelText('Select harness and model')).toBeInTheDocument();
    expect(within(center).getByLabelText('Thinking depth')).toBeInTheDocument();
    expect(within(center).queryByText('Choose WAL snapshot retention')).not.toBeInTheDocument();
    expect(within(center).queryByText('Keep 7 snapshots')).not.toBeInTheDocument();

    // Right pane is pure Items list — NO fixed Diff tab, NO inline decision buttons in list view
    expect(within(right).getByTestId('right-items-heading')).toHaveTextContent('待办');
    expect(within(right).queryByRole('tab', { name: /^Diff$/i })).not.toBeInTheDocument();
    expect(await within(right).findByText('SQLite WAL retention policy')).toBeInTheDocument();
    expect(within(right).queryByRole('button', { name: 'Keep 7 snapshots' })).not.toBeInTheDocument();
  });

  it('opens an Item in-place in the right pane with event stream and resolves Needs you via approvals.resolve', async () => {
    const user = userEvent.setup();
    const { client, calls } = createMockDaemonClient();
    render(<App client={client} />);

    const right = await screen.findByTestId('right-items-pane');
    await user.click(within(right).getByText('SQLite WAL retention policy'));

    const thread = await within(right).findByTestId('item-detail-thread');
    expect(await within(thread).findByText(/WAL snapshots are ready/i)).toBeInTheDocument();

    // Needs you decision card appears ONLY inside the opened Item thread
    const card = within(thread).getByTestId('needs-you-card-appr_wal');
    expect(within(card).getByText('Choose WAL snapshot retention')).toBeInTheDocument();

    await user.click(within(card).getByRole('button', { name: 'Keep 7 snapshots' }));

    await waitFor(() => {
      expect(
        calls.some(
          (c) =>
            c.method === 'approvals.resolve' &&
            (c.params as { approvalId: string; selectedOptionId: string }).approvalId ===
              'appr_wal' &&
            (c.params as { selectedOptionId: string }).selectedOptionId === 'keep_7',
        ),
      ).toBe(true);
    });

    await waitFor(() => {
      expect(within(card).getByText('已处理')).toBeInTheDocument();
    });
  });

  it('keeps center main chat decoupled from selected right-pane Item (no blind sync bar or linkedItemId) while receiving real-time item.event_created updates', async () => {
    const user = userEvent.setup();
    const { client, calls, emit } = createMockDaemonClient();
    render(<App client={client} />);

    const right = await screen.findByTestId('right-items-pane');
    await user.click(await within(right).findByText('SQLite WAL retention policy'));
    await within(right).findByTestId('item-detail-thread');

    const center = screen.getByTestId('center-chat-pane');
    await within(center).findByText('Tina · Main');

    // Legacy blind-sync banner must not appear above center composer
    expect(within(center).queryByText(/Syncing messages to Item/i)).not.toBeInTheDocument();
    expect(within(center).queryByText(/Pause sync/i)).not.toBeInTheDocument();
    expect(within(center).queryByText(/正将对话同步至待办/)).not.toBeInTheDocument();
    expect(within(center).queryByText(/暂停同步/)).not.toBeInTheDocument();

    const composer = within(center).getByLabelText('Message composer') as HTMLTextAreaElement;
    fireEvent.change(composer, {
      target: { value: 'Apply the 7-day retention limit' },
    });
    expect(composer.value).toBe('Apply the 7-day retention limit');
    const sendBtn = within(center).getByRole('button', { name: 'Send message' });
    expect(sendBtn).not.toBeDisabled();
    fireEvent.click(sendBtn);

    await waitFor(() => {
      const sendCall = calls.find((c) => c.method === 'sessions.send');
      expect(sendCall).toBeDefined();
      expect((sendCall?.params as { linkedItemId?: string })?.linkedItemId).toBeUndefined();
    });

    // Real-time item.event_created updates the right pane timeline immediately
    emit({
      type: 'item.event_created',
      itemId: 'item_wal',
      event: {
        id: 'ievt_live_progress',
        itemId: 'item_wal',
        kind: 'progress',
        authorRole: 'tina',
        authorBotId: TINA_SYSTEM_BOT_ID,
        linkedSessionId: null,
        content: '已应用 7 天 WAL 保留策略并完成校验。',
        metadata: null,
        createdAt: new Date().toISOString(),
      },
    });
    const thread = within(right).getByTestId('item-detail-thread');
    expect(
      await within(thread).findByText('已应用 7 天 WAL 保留策略并完成校验。'),
    ).toBeInTheDocument();
  });

  it('slides out the universal Preview Split Pane for Diff, File, and URL with multi-tab switching and Esc/× closing', async () => {
    const user = userEvent.setup();
    const { client } = createMockDaemonClient();
    render(<App client={client} />);

    const center = await screen.findByTestId('center-chat-pane');
    // Hidden by default
    expect(screen.queryByTestId('preview-split-pane')).not.toBeInTheDocument();

    // 1. Open Diff preview
    const diffBtn = await within(center).findByRole('button', {
      name: /工作区变更/i,
    });
    await user.click(diffBtn);
    const preview = await screen.findByTestId('preview-split-pane');
    await waitFor(() => {
      expect(within(preview).getByText('+2')).toBeInTheDocument();
      expect(within(preview).getByText('-1')).toBeInTheDocument();
    });

    // 2. Open File preview as a second tab
    await user.click(within(center).getByRole('button', { name: /ARCHITECTURE\.md/i }));
    await waitFor(() => {
      expect(within(preview).getByText(/Bot-first control plane/i)).toBeInTheDocument();
    });

    // 3. Open URL preview as a third tab
    await user.click(
      within(center).getByRole('button', { name: /example\.com\/tina-spec.*网页预览/i }),
    );
    await waitFor(() => {
      expect(within(preview).getByLabelText('Preview URL')).toHaveValue(
        'https://example.com/tina-spec',
      );
    });

    // Verify 3 tabs exist and switching back to Diff works
    expect(within(preview).getAllByRole('tab')).toHaveLength(3);
    await user.click(
      within(preview).getByRole('button', { name: /^工作区变更$/i }),
    );
    await waitFor(() => {
      expect(within(preview).getByText('+2')).toBeInTheDocument();
    });

    // Close via Esc key
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByTestId('preview-split-pane')).not.toBeInTheDocument();
    });

    // Re-open and close via × button
    await user.click(within(center).getByRole('button', { name: /ARCHITECTURE\.md/i }));
    const reopened = await screen.findByTestId('preview-split-pane');
    await user.click(within(reopened).getByRole('button', { name: 'Close preview' }));
    await waitFor(() => {
      expect(screen.queryByTestId('preview-split-pane')).not.toBeInTheDocument();
    });
  });

  it('renders structured Diff summary chips in center chat and opens the live diff preview on click', async () => {
    const user = userEvent.setup();
    const { client, calls } = createMockDaemonClient();
    render(<App client={client} />);

    // Center chat pane structured Diff summary chip (`2 个文件 · +61 -11`)
    const center = await screen.findByTestId('center-chat-pane');
    const centerDiffChip = await within(center).findByTestId('diff-summary-chip-turn_1');
    expect(centerDiffChip).toHaveTextContent('2 个文件 · +61 -11');

    await user.click(centerDiffChip);
    const preview = await screen.findByTestId('preview-split-pane');
    await waitFor(() => {
      expect(within(preview).getByText('tina/item_wal-wal-policy')).toBeInTheDocument();
      expect(within(preview).getByText('+2')).toBeInTheDocument();
      expect(within(preview).getByText('-1')).toBeInTheDocument();
      expect(calls.some((c) => c.method === 'preview.readDiff')).toBe(true);
    });
  });

  it('removes the Rollover button from the main header while preserving archived sessions in the left sidebar', async () => {
    const { client, emit } = createMockDaemonClient();
    render(<App client={client} />);

    const center = await screen.findByTestId('center-chat-pane');
    await within(center).findByText('Tina · Main');

    // No Rollover button in the main header
    expect(within(center).queryByRole('button', { name: /Rollover/i })).not.toBeInTheDocument();

    // Background auto-rollover archives the previous session and switches to fresh Home session
    // while keeping the archived session accessible in the left sidebar.
    emit({
      type: 'session.rolled_over',
      archivedSession: {
        id: 'sess_main',
        botId: TINA_SYSTEM_BOT_ID,
        itemId: null,
        projectId: 'proj_1',
        kind: 'bot_main',
        title: 'Tina · Main',
        harnessId: 'mock',
        modelId: 'mock-pro',
        thinkingLevel: 'medium',
        worktreePath: '/workspace/tina',
        branchName: 'main',
        jsonlPath: '/data/transcripts/sess_main.jsonl',
        parentSessionId: null,
        forkFromTurnId: null,
        externalSessionId: null,
        status: 'archived',
        createdAt: '2026-12-31T04:00:00.000Z',
        updatedAt: '2026-12-31T04:00:00.000Z',
        lastActivityAt: '2026-12-31T04:00:00.000Z',
        archivedAt: '2026-12-31T04:05:00.000Z',
      },
      newSession: {
        id: 'sess_main_rollover_2',
        botId: TINA_SYSTEM_BOT_ID,
        itemId: null,
        projectId: 'proj_1',
        kind: 'bot_main',
        title: 'Tina · Main #2',
        harnessId: 'mock',
        modelId: 'mock-pro',
        thinkingLevel: 'medium',
        worktreePath: '/workspace/tina',
        branchName: 'main',
        jsonlPath: '/data/transcripts/sess_main_rollover_2.jsonl',
        parentSessionId: 'sess_main',
        forkFromTurnId: null,
        externalSessionId: null,
        handoffSummary: 'Active items carried over: SQLite WAL retention policy',
        status: 'idle',
        createdAt: '2026-12-31T04:05:00.000Z',
        updatedAt: '2026-12-31T04:05:00.000Z',
        lastActivityAt: '2026-12-31T04:05:00.000Z',
      },
      reason: 'max_turns',
      activeItemsIncluded: 1,
      handoffSummary: 'Active items carried over: SQLite WAL retention policy',
    });

    await waitFor(() => {
      expect(within(center).getByText('Tina · Main #2')).toBeInTheDocument();
    });

    const left = screen.getByTestId('left-sidebar');
    expect(within(left).getByText('Tina · Main')).toBeInTheDocument();
    expect(within(left).getByText('已归档')).toBeInTheDocument();
  });

  it('constrains Settings to 5 calm tabs (no Memory tab, no Cron create form), supports Tina Lead config + minimal Cron list + Message Proxy', async () => {
    const user = userEvent.setup();
    const { client, calls, cronJobs } = createMockDaemonClient();
    cronJobs.push({
      id: 'cron_auto_1',
      name: 'Morning Digest',
      enabled: true,
      scheduleExpr: '0 9 * * 1-5',
      timezone: 'Asia/Shanghai',
      botId: TINA_SYSTEM_BOT_ID,
      projectId: null,
      promptTemplate: 'Summarize open items',
      lastRunAt: '2026-12-31T01:00:00.000Z',
      nextRunAt: '2027-01-01T01:00:00.000Z',
      lastStatus: 'succeeded',
      lastError: null,
      lastSessionId: null,
      createdAt: '2026-12-31T00:00:00.000Z',
      updatedAt: '2026-12-31T01:00:00.000Z',
    });

    render(<App client={client} />);

    await screen.findByTestId('left-sidebar');
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    const modal = await screen.findByTestId('settings-modal');

    // Verify strictly 5 tabs: 外观 / Tina 总管 / 模型与引擎 / 消息代理 / 定时任务
    const nav = within(modal).getByTestId('settings-nav');
    const navButtons = within(nav).getAllByRole('button');
    expect(navButtons.map((b) => b.textContent?.trim())).toEqual([
      '外观',
      'Tina 总管',
      '模型与引擎',
      '消息代理',
      '定时任务',
    ]);
    expect(within(nav).queryByText(/Memory|记忆/i)).not.toBeInTheDocument();

    // 1. Settings -> Tina 总管: update default engine, model, and systemPrompt via bots.update
    await user.click(within(nav).getByTestId('settings-tab-tina'));
    const tinaPanel = await within(modal).findByTestId('settings-tina-panel');
    const promptInput = within(tinaPanel).getByLabelText('Tina system prompt');
    await user.clear(promptInput);
    await user.type(promptInput, 'Always respond concisely in Chinese.');
    await user.click(within(tinaPanel).getByRole('button', { name: 'Save Tina settings' }));

    await waitFor(() => {
      expect(
        calls.some(
          (c) =>
            c.method === 'bots.update' &&
            (c.params as { botId: string; systemPrompt?: string }).botId ===
              TINA_SYSTEM_BOT_ID &&
            (c.params as { systemPrompt?: string }).systemPrompt ===
              'Always respond concisely in Chinese.',
        ),
      ).toBe(true);
    });

    // 2. Settings -> 定时任务: no manual create form, only toggle + delete on existing jobs
    await user.click(within(nav).getByTestId('settings-tab-cron'));
    const cronPanel = await within(modal).findByTestId('settings-cron-panel');
    expect(within(cronPanel).queryByLabelText('Cron schedule expression')).not.toBeInTheDocument();
    expect(within(cronPanel).queryByRole('button', { name: /Add Job/i })).not.toBeInTheDocument();

    const jobCard = await within(cronPanel).findByTestId('cron-job-cron_auto_1');
    expect(jobCard).toHaveTextContent('Morning Digest');
    expect(jobCard).toHaveTextContent('0 9 * * 1-5 · Asia/Shanghai');
    expect(jobCard).toHaveTextContent('成功');

    await user.click(within(jobCard).getByLabelText('启用或暂停 Morning Digest'));
    await waitFor(() => {
      expect(
        calls.some(
          (c) =>
            c.method === 'cronJobs.update' &&
            (c.params as { cronJobId: string; enabled: boolean }).cronJobId ===
              'cron_auto_1' &&
            (c.params as { enabled: boolean }).enabled === false,
        ),
      ).toBe(true);
    });

    await user.click(within(jobCard).getByLabelText('删除 Morning Digest'));
    await waitFor(() => {
      expect(
        calls.some(
          (c) =>
            c.method === 'cronJobs.delete' &&
            (c.params as { cronJobId: string }).cronJobId === 'cron_auto_1',
        ),
      ).toBe(true);
      expect(within(cronPanel).getByTestId('cron-empty-state')).toBeInTheDocument();
    });

    // 3. Settings -> 消息代理: add Webhook channel & simulate inbound message
    await user.click(within(nav).getByTestId('settings-tab-channels'));
    const proxyPanel = await within(modal).findByTestId('settings-channels-panel');
    await user.type(within(proxyPanel).getByLabelText('Channel name'), 'Ops Webhook');
    await user.click(within(proxyPanel).getByRole('button', { name: /添加渠道/i }));

    const chCard = await within(proxyPanel).findByTestId('channel-card-chn_1');
    expect(chCard).toHaveTextContent('Ops Webhook');
    expect(chCard).toHaveTextContent('/ingress/webhook/chn_1');

    const simSection = await within(proxyPanel).findByTestId('ingress-simulator');
    await user.type(
      within(simSection).getByLabelText('Simulated message text'),
      'Please investigate login timeout in EU cluster',
    );
    await user.click(within(simSection).getByRole('button', { name: /发送测试/i }));

    const simResult = await within(simSection).findByTestId('ingress-simulator-result');
    expect(simResult).toHaveTextContent('预过滤：放行');
    expect(simResult).toHaveTextContent('新建待办');
    expect(simResult).toHaveTextContent('建议回复草稿');

    await user.click(within(simResult).getByRole('button', { name: '复制回复草稿' }));
    await waitFor(() => {
      expect(simResult).toHaveTextContent('已复制');
    });

    const left = screen.getByTestId('left-sidebar');
    expect(within(left).queryByText(/Message Proxy/i)).not.toBeInTheDocument();
    expect(within(left).queryByText(/Ops Webhook/i)).not.toBeInTheDocument();
  });

  it('renders error-level system_note banners clearly in both center chat and right Item thread and recovers the Send button', async () => {
    const user = userEvent.setup();
    const { client, emit } = createMockDaemonClient();
    render(<App client={client} />);

    const center = await screen.findByTestId('center-chat-pane');
    await within(center).findByText('Tina · Main');

    // Simulate active streaming before an error occurs -> must cleanly reset to idle Send button
    emit({
      type: 'session.delta',
      sessionId: 'sess_main',
      turnId: 'turn_live_err',
      text: 'partial',
    });

    const composer = within(center).getByLabelText('Message composer') as HTMLTextAreaElement;
    // Emit a live session.error and verify alert banner + Send button restoration
    emit({
      type: 'session.error',
      sessionId: 'sess_main',
      turnId: 'turn_live_err',
      level: 'error',
      message: 'Harness crashed during stream',
    });

    const liveBanner = await within(center).findByTestId('session-error-note');
    expect(liveBanner).toHaveTextContent('执行出错');
    expect(liveBanner).toHaveTextContent('Harness crashed during stream');
    expect(within(center).getByRole('button', { name: 'Send message' })).toBeInTheDocument();
    expect(within(center).queryByRole('button', { name: 'Stop generation' })).not.toBeInTheDocument();

    // Send a prompt that fails via RPC -> error note renders from reloaded history and button stays idle
    fireEvent.change(composer, { target: { value: 'TRIGGER_ERROR please' } });
    fireEvent.click(within(center).getByRole('button', { name: 'Send message' }));

    await waitFor(() => {
      const notes = within(center).getAllByTestId('session-error-note');
      expect(
        notes.some((n) => n.textContent?.includes('error: invalid model selection (simulated)')),
      ).toBe(true);
    });
    expect(within(center).getByRole('button', { name: 'Send message' })).toBeInTheDocument();

    // Right Item thread also renders silent-wake error cleanly via item.tina_wake_status
    const right = screen.getByTestId('right-items-pane');
    await user.click(within(right).getByText('SQLite WAL retention policy'));
    const thread = await within(right).findByTestId('item-detail-thread');
    emit({
      type: 'item.tina_wake_status',
      itemId: 'item_wal',
      status: 'error',
      error: 'Item wake execution failed',
    });
    const itemErr = await within(thread).findByTestId('item-error-note');
    expect(itemErr).toHaveTextContent('Item wake execution failed');
  });

  it('groups models by Provider, dynamically adapts thinking efforts, hides thinking control for fixed models, and resolves agy resolvedModelId cleanly on send', async () => {
    const user = userEvent.setup();
    const { client, calls } = createMockDaemonClient();
    render(<App client={client} />);

    const center = await screen.findByTestId('center-chat-pane');
    await within(center).findByText('Tina · Main');

    const selectorBtn = within(center).getByRole('button', {
      name: 'Select harness and model',
    });
    expect(selectorBtn).toHaveTextContent('Simulator');
    expect(selectorBtn).toHaveTextContent('Mock Pro');

    // Open Provider-grouped popover -> switch to Antigravity tab -> choose aggregated Alpha Model
    await user.click(selectorBtn);
    const tabs = await screen.findByTestId('model-provider-tabs');
    await user.click(within(tabs).getByRole('tab', { name: /Antigravity/i }));
    const alphaOption = await screen.findByRole('button', { name: /Alpha Model/i });
    await user.click(alphaOption);

    await waitFor(() => {
      expect(selectorBtn).toHaveTextContent('Antigravity');
      expect(selectorBtn).toHaveTextContent('Alpha Model');
    });

    // Thinking depth dynamically shows all 4 efforts of Alpha Model (Low / Medium / High / XHigh)
    const thinkingGroup = within(center).getByRole('group', { name: 'Thinking depth' });
    expect(within(thinkingGroup).getByRole('button', { name: 'XHigh' })).toBeInTheDocument();
    await user.click(within(thinkingGroup).getByRole('button', { name: 'XHigh' }));

    await waitFor(() => {
      expect(
        calls.some(
          (c) =>
            c.method === 'sessions.switchModel' &&
            (c.params as { modelId: string; thinkingLevel: string }).modelId ===
              'alpha-model-xhigh' &&
            (c.params as { thinkingLevel: string }).thinkingLevel === 'xhigh',
        ),
      ).toBe(true);
    });

    // Send with agy effort-variant model: sends resolvedModelId without conflicting thinkingLevel
    const composer = within(center).getByLabelText('Message composer');
    fireEvent.change(composer, { target: { value: 'Verify agy resolvedModelId' } });
    fireEvent.click(within(center).getByRole('button', { name: 'Send message' }));

    await waitFor(() => {
      const sendCall = calls.find((c) => c.method === 'sessions.send');
      expect(sendCall?.params).toMatchObject({
        sessionId: 'sess_main',
        harnessId: 'agy',
        modelId: 'alpha-model-xhigh',
        prompt: 'Verify agy resolvedModelId',
      });
      expect((sendCall?.params as Record<string, unknown>)['thinkingLevel']).toBeUndefined();
    });

    // Switch to fixed-effort model (efforts: []) -> thinking depth control automatically hides
    await user.click(selectorBtn);
    const gammaOption = await screen.findByRole('button', { name: /Gamma Fixed/i });
    await user.click(gammaOption);

    await waitFor(() => {
      expect(within(center).queryByRole('group', { name: 'Thinking depth' })).not.toBeInTheDocument();
    });

    // Switch to DeepSeek Harness -> Beta Model (efforts: Low, High, Max; no Medium -> falls back to Low)
    await user.click(selectorBtn);
    const tabsAgain = await screen.findByTestId('model-provider-tabs');
    await user.click(within(tabsAgain).getByRole('tab', { name: /DeepSeek Harness/i }));
    const betaOption = await screen.findByRole('button', { name: /Beta Model/i });
    await user.click(betaOption);

    await waitFor(() => {
      const dshThinking = within(center).getByRole('group', { name: 'Thinking depth' });
      expect(within(dshThinking).getByRole('button', { name: 'Max' })).toBeInTheDocument();
      expect(within(dshThinking).queryByRole('button', { name: 'Medium' })).not.toBeInTheDocument();
    });
  });

  it('enforces macOS traffic-light safe area, unique sidebar create action, protects builtin Tina from edit/delete, and supports native file pick + drag-drop + paste image', async () => {
    const user = userEvent.setup();
    const { client } = createMockDaemonClient();
    const pickFilesMock = vi.fn(async () => [
      {
        name: 'spec.md',
        path: '/workspace/spec.md',
        kind: 'file' as const,
        size: 2048,
      },
    ]);
    const saveClipboardImageMock = vi.fn(async () => ({
      name: 'pasted.png',
      path: '/tmp/tina-attachments/pasted.png',
      kind: 'image' as const,
      size: 512,
      mimeType: 'image/png',
    }));
    window.tina = {
      platform: 'darwin',
      getDaemonEndpoint: vi.fn(),
      checkDaemonHealth: vi.fn(),
      openExternal: vi.fn(),
      windowControl: vi.fn(),
      pickFiles: pickFilesMock,
      saveClipboardImage: saveClipboardImageMock,
      getPathForFile: (f: File) => `/dropped/${f.name}`,
      invokeRpc: vi.fn(),
      onDaemonEvent: vi.fn(() => () => undefined),
    };

    try {
      render(<App client={client} />);

      const left = await screen.findByTestId('left-sidebar');
      // 1. Dedicated macOS traffic-light safe area, unique top New session action, and dedicated bottom New Bot row
      expect(within(left).getByTestId('traffic-light-safe-area')).toBeInTheDocument();
      expect(within(left).getByRole('button', { name: 'New session' })).toBeInTheDocument();
      expect(within(left).getByTestId('sidebar-new-bot-btn')).toBeInTheDocument();

      // 2. Builtin Tina has NO edit/delete buttons; specialist Builder retains edit/delete
      const tinaRow = within(left).getByTestId('sidebar-bot-tina');
      expect(within(tinaRow).queryByRole('button', { name: 'Edit Tina' })).not.toBeInTheDocument();
      expect(within(tinaRow).queryByRole('button', { name: 'Delete Tina' })).not.toBeInTheDocument();

      const builderRow = await within(left).findByTestId('sidebar-bot-builder');
      expect(within(builderRow).getByRole('button', { name: 'Edit Builder' })).toBeInTheDocument();
      expect(within(builderRow).getByRole('button', { name: 'Delete Builder' })).toBeInTheDocument();

      // 3. Clicking + invokes native window.tina.pickFiles (no manual file-path text input)
      const center = screen.getByTestId('center-chat-pane');
      await user.click(within(center).getByRole('button', { name: 'Attach file' }));
      await waitFor(() => {
        expect(pickFilesMock).toHaveBeenCalledTimes(1);
        expect(within(center).getByText('spec.md')).toBeInTheDocument();
      });
      expect(
        within(center).queryByPlaceholderText(/Enter file path/i),
      ).not.toBeInTheDocument();

      // 4. Drag & drop file attaches directly to composer chips
      const droppedFile = new File(['hello'], 'diagram.png', { type: 'image/png' });
      fireEvent.dragEnter(center, {
        dataTransfer: { types: ['Files'], files: [droppedFile] },
      });
      expect(within(center).getByTestId('file-drop-overlay')).toBeInTheDocument();
      fireEvent.drop(center, {
        dataTransfer: { types: ['Files'], files: [droppedFile] },
      });
      await waitFor(() => {
        expect(within(center).queryByTestId('file-drop-overlay')).not.toBeInTheDocument();
        expect(within(center).getByText('diagram.png')).toBeInTheDocument();
      });

      // 5. Paste clipboard image saves via Electron IPC and attaches image chip
      const pastedFile = new File(['imgdata'], 'pasted.png', { type: 'image/png' });
      const composer = within(center).getByLabelText('Message composer');
      fireEvent.paste(composer, {
        clipboardData: {
          items: [
            {
              kind: 'file',
              type: 'image/png',
              getAsFile: () => pastedFile,
            },
          ],
          files: [pastedFile],
          getData: () => '',
        },
      });
      await waitFor(() => {
        expect(saveClipboardImageMock).toHaveBeenCalledTimes(1);
        expect(within(center).getByText('pasted.png')).toBeInTheDocument();
      });
    } finally {
      delete window.tina;
    }
  });

  it('restores New Bot entry in LeftSidebar and ⌘K Command Palette and opens the Bot creation dialog', async () => {
    const user = userEvent.setup();
    const { client, calls } = createMockDaemonClient();
    render(<App client={client} />);

    const left = await screen.findByTestId('left-sidebar');
    const newBotBtn = within(left).getByTestId('sidebar-new-bot-btn');
    expect(newBotBtn).toHaveTextContent('新建机器人');

    // 1. Clicking LeftSidebar "新建机器人" opens streamlined Chinese BotEditorModal and creates a specialist Bot
    await user.click(newBotBtn);
    expect(await screen.findByTestId('bot-editor-modal')).toBeInTheDocument();
    expect(screen.queryByText(/Slug/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Max hops/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Token budget/i)).not.toBeInTheDocument();

    await user.type(screen.getByLabelText('机器人名称'), 'Reviewer');
    await user.click(screen.getByRole('button', { name: '创建机器人' }));

    await waitFor(() => {
      expect(
        calls.some(
          (c) =>
            c.method === 'bots.create' &&
            (c.params as { name: string; slug?: string }).name === 'Reviewer' &&
            (c.params as { slug?: string }).slug === undefined,
        ),
      ).toBe(true);
      expect(within(left).getByTestId('sidebar-bot-reviewer')).toBeInTheDocument();
    });

    // 2. Opening ⌘K Command Palette includes "新建机器人" item and opens BotEditorModal
    fireEvent.keyDown(window, { key: 'k', metaKey: true });
    const palette = await screen.findByTestId('command-palette');
    const paletteNewBot = within(palette).getByTestId('command-palette-new-bot');
    expect(paletteNewBot).toHaveTextContent('新建机器人');

    await user.click(paletteNewBot);
    await waitFor(() => {
      expect(screen.queryByTestId('command-palette')).not.toBeInTheDocument();
      expect(screen.getByTestId('bot-editor-modal')).toBeInTheDocument();
    });
  });

  it('never falls back to archived sessions on delete/boot, auto-creates a fresh active session when active sessions are deleted, and offers New session from here on archived sessions', async () => {
    const user = userEvent.setup();
    const { client, calls, sessions } = createMockDaemonClient();

    // Put a newer-timestamped archived session FIRST in the list to prove initial load & delete never pick it
    sessions.unshift({
      id: 'sess_archived_old',
      botId: TINA_SYSTEM_BOT_ID,
      itemId: null,
      projectId: 'proj_1',
      kind: 'bot_main',
      title: 'Tina · Archived History',
      harnessId: 'mock',
      modelId: 'mock-pro',
      thinkingLevel: 'medium',
      worktreePath: '/workspace/tina',
      branchName: 'main',
      jsonlPath: '/data/transcripts/sess_archived_old.jsonl',
      parentSessionId: null,
      forkFromTurnId: null,
      externalSessionId: null,
      status: 'archived',
      archivedAt: '2026-12-31T05:00:00.000Z',
      createdAt: '2026-12-31T03:00:00.000Z',
      updatedAt: '2026-12-31T05:00:00.000Z',
      lastActivityAt: '2026-12-31T05:00:00.000Z',
    });

    // Also add an archived-only session for Builder to test ⌘K bot switching fallback
    sessions.push({
      id: 'sess_builder_archived',
      botId: 'bot_builder',
      itemId: null,
      projectId: 'proj_1',
      kind: 'bot_main',
      title: 'Builder · Archived Only',
      harnessId: 'dsh',
      modelId: 'provider/beta-model',
      thinkingLevel: 'high',
      worktreePath: '/workspace/tina',
      branchName: 'main',
      jsonlPath: '/data/transcripts/sess_builder_archived.jsonl',
      parentSessionId: null,
      forkFromTurnId: null,
      externalSessionId: null,
      status: 'archived',
      archivedAt: '2026-12-31T05:00:00.000Z',
      createdAt: '2026-12-31T03:00:00.000Z',
      updatedAt: '2026-12-31T05:00:00.000Z',
      lastActivityAt: '2026-12-31T05:00:00.000Z',
    });

    render(<App client={client} />);

    const left = await screen.findByTestId('left-sidebar');
    const center = screen.getByTestId('center-chat-pane');

    // 1. Initial load always picks non-archived active session, never the archived session
    await waitFor(() => {
      expect(within(center).getByRole('heading', { name: 'Tina · Main' })).toBeInTheDocument();
      expect(within(center).queryByTestId('archived-session-banner')).not.toBeInTheDocument();
      expect(within(center).getByLabelText('Message composer')).toBeInTheDocument();
    });

    // 2. Deleting Tina's last active session auto-creates & selects a fresh active session (never stuck on archived)
    const deleteActiveBtn = within(left).getByRole('button', {
      name: 'Delete session Tina · Main',
    });
    await user.click(deleteActiveBtn);

    await waitFor(() => {
      expect(
        calls.some(
          (c) =>
            c.method === 'sessions.delete' &&
            (c.params as { sessionId: string }).sessionId === 'sess_main',
        ),
      ).toBe(true);
      expect(
        calls.some(
          (c) =>
            c.method === 'sessions.create' &&
            (c.params as { botId: string }).botId === TINA_SYSTEM_BOT_ID,
        ),
      ).toBe(true);
      expect(
        within(center).getByRole('heading', { name: 'Tina · New session' }),
      ).toBeInTheDocument();
      expect(within(center).queryByTestId('archived-session-banner')).not.toBeInTheDocument();
      expect(within(center).getByLabelText('Message composer')).toBeInTheDocument();
    });

    // 3. Proactively clicking an archived session shows clear read-only banner + "New session from here" CTA
    await user.click(within(left).getByRole('button', { name: 'Tina · Archived History' }));

    const archivedBanner = await within(center).findByTestId('archived-session-banner');
    expect(archivedBanner).toHaveTextContent('已归档会话');
    expect(within(center).getByTestId('archived-session-readonly-footer')).toBeInTheDocument();
    expect(within(center).queryByLabelText('Message composer')).not.toBeInTheDocument();

    const createCallsBefore = calls.filter((c) => c.method === 'sessions.create').length;
    await user.click(within(archivedBanner).getByTestId('new-session-from-archived-btn'));

    await waitFor(() => {
      const createCallsAfter = calls.filter((c) => c.method === 'sessions.create');
      expect(createCallsAfter.length).toBe(createCallsBefore + 1);
      expect(within(center).queryByTestId('archived-session-banner')).not.toBeInTheDocument();
      expect(within(center).getByLabelText('Message composer')).toBeInTheDocument();
    });

    // 4. Switching to a Bot via ⌘K that only has archived sessions auto-creates a fresh active session
    fireEvent.keyDown(window, { key: 'k', metaKey: true });
    const palette = await screen.findByTestId('command-palette');
    await user.click(within(palette).getByText('Builder'));

    await waitFor(() => {
      expect(
        calls.some(
          (c) =>
            c.method === 'sessions.create' &&
            (c.params as { botId: string }).botId === 'bot_builder',
        ),
      ).toBe(true);
      expect(
        within(center).getByRole('heading', { name: 'Builder · New session' }),
      ).toBeInTheDocument();
      expect(within(center).queryByTestId('archived-session-banner')).not.toBeInTheDocument();
    });
  });

  it('shows 0ms optimistic feedback, live reasoning stream, expandable live & persisted tool cards in CenterChatPane and RightItemsPane', async () => {
    const user = userEvent.setup();
    const { client, emit, turnsBySession, sessions } = createMockDaemonClient();

    // Intercept sessions.send and sessions.dispatch with controllable deferred promises
    const baseCall = client.call;
    let resolveMainSend: ((val: unknown) => void) | null = null;
    let resolveItemDispatch: ((val: unknown) => void) | null = null;

    client.call = vi.fn(async <M extends RpcMethodName>(method: M, params?: unknown) => {
      if (method === 'sessions.send') {
        const p = params as { sessionId: string; prompt: string };
        return (await new Promise((resolve) => {
          resolveMainSend = () => {
            turnsBySession[p.sessionId] = [
              ...(turnsBySession[p.sessionId] ?? []),
              {
                turnId: 'turn_live_1',
                role: 'user',
                content: p.prompt,
                timestamp: new Date().toISOString(),
              },
              {
                turnId: 'turn_live_1',
                role: 'assistant',
                content: 'Directory contains README.md and package.json.',
                reasoning: 'Need to inspect directory contents first.',
                thinkingDurationMs: 4800,
                harnessId: 'agy',
                modelId: 'alpha-model',
                thinkingLevel: 'high',
                toolCalls: [
                  {
                    toolCallId: 'tc_live_1',
                    toolName: 'run_command',
                    status: 'completed',
                    ok: true,
                    inputSummary: 'ls -la',
                    rawInput: { CommandLine: 'ls -la' },
                    outputSummary: 'README.md\npackage.json',
                    rawOutput: { output: 'README.md\npackage.json' },
                    durationMs: 320,
                  },
                ],
                timestamp: new Date().toISOString(),
              },
              {
                turnId: 'turn_tokens_only',
                role: 'assistant',
                content: 'Token-only thinking summary.',
                reasoning: null,
                thinkingTokens: 445,
                thinkingDurationMs: 2100,
                harnessId: 'agy',
                modelId: 'alpha-model',
                thinkingLevel: 'high',
                timestamp: new Date().toISOString(),
              },
            ];
            resolve({
              session: sessions.find((s) => s.id === p.sessionId)!,
              turn: {
                turnId: 'turn_live_1',
                workerId: 'wrk_live_1',
                text: 'Directory contains README.md and package.json.',
                reasoning: 'Need to inspect directory contents first.',
                thinkingDurationMs: 4800,
                aborted: false,
              },
            });
          };
        })) as RpcMethodMap[M]['result'];
      }
      if (method === 'sessions.dispatch') {
        const p = params as { itemId: string; prompt: string };
        return (await new Promise((resolve) => {
          resolveItemDispatch = () => {
            const targetSession = sessions.find((s) => s.itemId === p.itemId)!;
            turnsBySession[targetSession.id] = [
              ...(turnsBySession[targetSession.id] ?? []),
              {
                turnId: 'item_live_turn',
                role: 'user',
                content: p.prompt,
                timestamp: new Date().toISOString(),
              },
              {
                turnId: 'item_live_turn',
                role: 'assistant',
                content: 'Item tool run complete.',
                reasoning: 'Checking item details.',
                thinkingDurationMs: 1200,
                toolCalls: [
                  {
                    toolCallId: 'tc_item_1',
                    toolName: 'read_file',
                    status: 'completed',
                    ok: true,
                    inputSummary: 'wal.ts',
                    outputSummary: 'export const keep = 7;',
                    durationMs: 120,
                  },
                ],
                timestamp: new Date().toISOString(),
              },
            ];
            resolve({
              session: targetSession,
              created: false,
              turn: {
                turnId: 'item_live_turn',
                workerId: 'wrk_item_1',
                text: 'Item tool run complete.',
                aborted: false,
              },
            });
          };
        })) as RpcMethodMap[M]['result'];
      }
      return baseCall(method, params as never);
    }) as TinaDaemonClientLike['call'];

    render(<App client={client} />);
    const center = await screen.findByTestId('center-chat-pane');
    await within(center).findByText('Tina · Main');
    await within(center).findByTestId('assistant-turn-turn_1');
    const composer = within(center).getByLabelText('Message composer') as HTMLTextAreaElement;

    // 1. Click send -> 0ms optimistic user message + immediate live status bar before any WS event
    fireEvent.change(composer, { target: { value: 'Inspect current folder' } });
    fireEvent.click(within(center).getByRole('button', { name: 'Send message' }));

    expect(await within(center).findByText('Inspect current folder')).toBeInTheDocument();
    const liveTurn = await within(center).findByTestId('live-streaming-turn');
    expect(within(liveTurn).getByTestId('live-status-bar')).toBeInTheDocument();
    expect(within(liveTurn).getByTestId('live-status-phase')).toHaveTextContent('正在思考…');
    expect(within(liveTurn).getByTestId('live-status-timer')).toHaveTextContent(/\d+\.\ds/);

    // 2. Live reasoning stream arrives -> collapsed into single outer row (no double placeholder), expands on click
    emit({
      type: 'session.reasoning',
      sessionId: 'sess_main',
      turnId: 'turn_live_1',
      stepId: 'step_1',
      text: 'Need to inspect directory contents first.',
    });
    const liveOuterToggle = await within(liveTurn).findByTestId('turn-timeline-toggle');
    expect(within(liveTurn).queryByTestId('live-status-bar')).not.toBeInTheDocument();
    expect(within(liveTurn).queryByTestId('turn-timeline-panel')).not.toBeInTheDocument();
    await user.click(liveOuterToggle);
    const liveReasoningToggle = await within(liveTurn).findByTestId('step-toggle-step_1');
    expect(within(liveTurn).queryByTestId('step-detail-step_1')).not.toBeInTheDocument();
    await user.click(liveReasoningToggle);
    expect(within(liveTurn).getByTestId('step-detail-step_1')).toHaveTextContent(
      'Need to inspect directory contents first.',
    );

    // 3. Live tool call starts -> collapsed by default as step_2; single-tool row directly expands Input/Output on 1 click
    emit({
      type: 'session.tool_call',
      sessionId: 'sess_main',
      turnId: 'turn_live_1',
      stepId: 'step_2',
      toolCallId: 'tc_live_1',
      toolName: 'run_command',
      inputSummary: 'ls -la',
      rawInput: { CommandLine: 'ls -la' },
    });
    await waitFor(() => {
      const step2Toggle = within(liveTurn).getByTestId('step-toggle-step_2');
      expect(step2Toggle).toHaveTextContent(/工具调用.*run_command.*ls -la/);
      expect(within(liveTurn).queryByTestId('step-detail-step_2')).not.toBeInTheDocument();
    });
    await user.click(within(liveTurn).getByTestId('step-toggle-step_2'));
    const liveToolDetail = await within(liveTurn).findByTestId('tool-call-detail-tc_live_1');
    expect(liveToolDetail).toHaveAttribute('data-tool-status', 'running');
    expect(liveToolDetail).toHaveTextContent('ls -la');

    // 4. Live tool result completes -> stays open (sticky expansion), detail updates to completed with output
    emit({
      type: 'session.tool_result',
      sessionId: 'sess_main',
      turnId: 'turn_live_1',
      stepId: 'step_2',
      toolCallId: 'tc_live_1',
      toolName: 'run_command',
      ok: true,
      outputSummary: 'README.md\npackage.json',
      rawOutput: { output: 'README.md\npackage.json' },
      durationMs: 320,
    });
    await waitFor(() => {
      const detail = within(liveTurn).getByTestId('tool-call-detail-tc_live_1');
      expect(detail).toHaveAttribute('data-tool-status', 'completed');
      expect(detail).toHaveTextContent('README.md');
      expect(within(liveTurn).getByTestId('step-toggle-step_2')).toHaveTextContent('0.3s');
    });

    // 5. Live text delta arrives -> manually opened outer timeline + step 1 & step 2 remain sticky-open
    emit({
      type: 'session.delta',
      sessionId: 'sess_main',
      turnId: 'turn_live_1',
      text: 'Directory contains README.md and package.json.',
    });
    await waitFor(() => {
      expect(within(liveTurn).getByText('Directory contains README.md and package.json.')).toBeInTheDocument();
      expect(within(liveTurn).getByTestId('step-detail-step_1')).toBeInTheDocument();
      expect(within(liveTurn).getByTestId('tool-call-detail-tc_live_1')).toBeInTheDocument();
    });

    // 6. Complete turn -> sticky user-expanded outer timeline + step 1 & step 2 remain open on persisted turn; token-only turn expands to show tokens
    resolveMainSend?.(undefined);
    emit({
      type: 'session.turn_completed',
      sessionId: 'sess_main',
      turnId: 'turn_live_1',
      thinkingDurationMs: 4800,
    });

    const persistedTurn = await within(center).findByTestId('assistant-turn-turn_live_1');
    const step1Toggle = within(persistedTurn).getByTestId('step-toggle-step_1');
    expect(step1Toggle).toHaveTextContent('思考 · 4.8s');
    // Sticky state preserved across live -> persisted transition!
    expect(within(persistedTurn).getByTestId('step-detail-step_1')).toHaveTextContent(
      'Need to inspect directory contents first.',
    );

    const step2Toggle = within(persistedTurn).getByTestId('step-toggle-step_2');
    expect(step2Toggle).toHaveTextContent(/工具调用.*run_command.*ls -la/);
    expect(within(persistedTurn).getByTestId('tool-call-detail-tc_live_1')).toHaveTextContent('README.md');

    const tokenOnlyTurn = within(center).getByTestId('assistant-turn-turn_tokens_only');
    await user.click(within(tokenOnlyTurn).getByTestId('turn-timeline-toggle'));
    expect(within(tokenOnlyTurn).getByTestId('step-row-step_1')).toHaveTextContent(
      '思考 · 2.1s · 445 tokens',
    );

    // 7. RightItemsPane comment posts owner_comment immediately, shows Tina silent-wake indicator, and displays tina_reply
    const right = screen.getByTestId('right-items-pane');
    await user.click(within(right).getByText('SQLite WAL retention policy'));
    const itemComposer = await within(right).findByLabelText('对这个待办留言或下达调整指令');
    fireEvent.change(itemComposer, { target: { value: 'Check wal.ts' } });
    fireEvent.click(within(right).getByTestId('item-send-btn'));

    expect(await within(right).findByText('Check wal.ts')).toBeInTheDocument();
    expect(await within(right).findByTestId('item-tina-wake-indicator')).toHaveTextContent(
      'Tina 正在处理…',
    );

    emit({
      type: 'item.event_created',
      itemId: 'item_wal',
      event: {
        id: 'ievt_tina_wal_reply',
        itemId: 'item_wal',
        kind: 'tina_reply',
        authorRole: 'tina',
        authorBotId: TINA_SYSTEM_BOT_ID,
        linkedSessionId: null,
        content: 'Item wal.ts check complete.',
        metadata: null,
        createdAt: new Date().toISOString(),
      },
    });
    emit({
      type: 'item.tina_wake_status',
      itemId: 'item_wal',
      status: 'idle',
    });
    await waitFor(() => {
      expect(within(right).getByText('Item wal.ts check complete.')).toBeInTheDocument();
      expect(within(right).queryByTestId('item-tina-wake-indicator')).not.toBeInTheDocument();
    });
  });
});
