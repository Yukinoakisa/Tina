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
      defaultModelId: 'deepseek-reasoner',
      defaultThinkingLevel: 'high',
      soulPath: '/data/memory/bots/builder/SOUL.md',
      memoryPath: '/data/memory/bots/builder/MEMORY.md',
      maxHops: 6,
      tokenBudget: 120000,
      isSystem: false,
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

  const harnesses: HarnessDescriptor[] = [
    {
      id: 'dsh',
      name: 'dsh CLI',
      binaryPath: '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh',
      version: '0.3.0-rc.4',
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
          id: 'deepseek-reasoner',
          harnessId: 'dsh',
          displayName: 'DeepSeek Reasoner',
          supportsThinking: true,
          defaultThinkingLevel: 'high',
        },
      ],
      scannedAt: now,
    },
    {
      id: 'mock',
      name: 'Local Simulator (mock)',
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
          harnessId: 'mock',
          displayName: 'Mock Pro',
          supportsThinking: true,
          defaultThinkingLevel: 'medium',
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
          return { bots } as RpcMethodMap[M]['result'];
        case 'sessions.list':
          return { sessions } as RpcMethodMap[M]['result'];
        case 'items.list':
          return { items } as RpcMethodMap[M]['result'];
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

  return { client, calls, emit };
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
    expect(within(right).getByText('Items')).toBeInTheDocument();
    expect(within(right).queryByRole('tab', { name: /^Diff$/i })).not.toBeInTheDocument();
    expect(await within(right).findByText('SQLite WAL retention policy')).toBeInTheDocument();
    expect(within(right).queryByRole('button', { name: 'Keep 7 snapshots' })).not.toBeInTheDocument();
  });

  it('opens an Item in-place in the right pane with left/right bubbles and resolves Needs you via approvals.resolve', async () => {
    const user = userEvent.setup();
    const { client, calls } = createMockDaemonClient();
    render(<App client={client} />);

    const right = await screen.findByTestId('right-items-pane');
    await user.click(within(right).getByText('SQLite WAL retention policy'));

    const thread = await within(right).findByTestId('item-detail-thread');
    expect(within(thread).getByText(/WAL snapshots are ready/i)).toBeInTheDocument();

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
      expect(within(card).getByText('Resolved')).toBeInTheDocument();
    });
  });

  it('syncs messages sent from the center main chat into the active Item thread in the right pane', async () => {
    const user = userEvent.setup();
    const { client, calls } = createMockDaemonClient();
    render(<App client={client} />);

    const right = await screen.findByTestId('right-items-pane');
    await user.click(await within(right).findByText('SQLite WAL retention policy'));
    await within(right).findByTestId('item-detail-thread');

    const center = screen.getByTestId('center-chat-pane');
    await within(center).findByText('Tina · Main');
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
      expect((sendCall?.params as { linkedItemId?: string })?.linkedItemId).toBe(
        'item_wal',
      );
    });

    // Right pane Item thread immediately renders the synced user message & reply
    const thread = within(right).getByTestId('item-detail-thread');
    await waitFor(() => {
      expect(within(thread).getByText('Apply the 7-day retention limit')).toBeInTheDocument();
      expect(within(thread).getByText('Synced from main chat')).toBeInTheDocument();
    });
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
      name: /Working tree diff/i,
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
      within(center).getByRole('button', { name: /example\.com\/tina-spec.*Web preview/i }),
    );
    await waitFor(() => {
      expect(within(preview).getByLabelText('Preview URL')).toHaveValue(
        'https://example.com/tina-spec',
      );
    });

    // Verify 3 tabs exist and switching back to Diff works
    expect(within(preview).getAllByRole('tab')).toHaveLength(3);
    await user.click(
      within(preview).getByRole('button', { name: /^Working tree diff$/i }),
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

  it('renders structured Diff summary chips in both center chat and right Item thread and opens the live diff preview on click', async () => {
    const user = userEvent.setup();
    const { client, calls } = createMockDaemonClient();
    render(<App client={client} />);

    // 1. Center chat pane structured Diff summary chip (`2 files · +61 -11`)
    const center = await screen.findByTestId('center-chat-pane');
    const centerDiffChip = await within(center).findByTestId('diff-summary-chip-turn_1');
    expect(centerDiffChip).toHaveTextContent('2 files · +61 -11');

    await user.click(centerDiffChip);
    const preview = await screen.findByTestId('preview-split-pane');
    await waitFor(() => {
      expect(within(preview).getByText('tina/item_wal-wal-policy')).toBeInTheDocument();
      expect(within(preview).getByText('+2')).toBeInTheDocument();
      expect(within(preview).getByText('-1')).toBeInTheDocument();
      expect(calls.some((c) => c.method === 'preview.readDiff')).toBe(true);
    });

    // Close preview then test clicking Diff summary chip inside Right Item thread
    await user.click(within(preview).getByRole('button', { name: 'Close preview' }));
    await waitFor(() => {
      expect(screen.queryByTestId('preview-split-pane')).not.toBeInTheDocument();
    });

    const right = screen.getByTestId('right-items-pane');
    await user.click(within(right).getByText('SQLite WAL retention policy'));
    const itemDiffChip = await within(right).findByTestId(
      'item-diff-summary-chip-item_turn_1',
    );
    expect(itemDiffChip).toHaveTextContent('2 files · +61 -11');

    await user.click(itemDiffChip);
    const reopenedPreview = await screen.findByTestId('preview-split-pane');
    await waitFor(() => {
      expect(within(reopenedPreview).getByText('+2')).toBeInTheDocument();
    });
  });

  it('triggers manual Home rollover from the minimal header button and switches seamlessly to the fresh Home session with active Items handoff', async () => {
    const user = userEvent.setup();
    const { client, calls } = createMockDaemonClient();
    render(<App client={client} />);

    const center = await screen.findByTestId('center-chat-pane');
    await within(center).findByText('Tina · Main');

    const rolloverBtn = within(center).getByRole('button', { name: 'Rollover session' });
    await user.click(rolloverBtn);

    await waitFor(() => {
      expect(calls.some((c) => c.method === 'sessions.rollover')).toBe(true);
      expect(within(center).getByText('Tina · Main #2')).toBeInTheDocument();
    });

    const handoffBanner = await within(center).findByTestId('rollover-handoff-banner');
    expect(handoffBanner).toHaveTextContent('SQLite WAL retention policy');
    expect(handoffBanner).toHaveTextContent('Verify Daemon SSE reconnect');
  });

  it('supports Settings Cron Jobs creation + Test now trigger and Message Proxy channel + simulator + reply draft copy without cluttering left sidebar', async () => {
    const user = userEvent.setup();
    const { client, calls } = createMockDaemonClient();
    render(<App client={client} />);

    await screen.findByTestId('left-sidebar');
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    const modal = await screen.findByTestId('settings-modal');

    // 1. Settings -> Cron Jobs: create job & trigger "Test now"
    await user.click(within(modal).getByRole('button', { name: 'Cron Jobs' }));
    const cronPanel = await within(modal).findByTestId('settings-cron-panel');
    await user.type(within(cronPanel).getByLabelText('Cron job name'), 'Morning Digest');
    await user.type(
      within(cronPanel).getByLabelText('Cron prompt template'),
      'Summarize open items',
    );
    await user.click(within(cronPanel).getByRole('button', { name: /Add Job/i }));

    const jobCard = await within(cronPanel).findByTestId('cron-job-cron_1');
    expect(jobCard).toHaveTextContent('Morning Digest');

    await user.click(within(jobCard).getByRole('button', { name: /Test Morning Digest/i }));
    await waitFor(() => {
      expect(calls.some((c) => c.method === 'cronJobs.trigger')).toBe(true);
      expect(jobCard).toHaveTextContent('succeeded');
    });

    // 2. Settings -> Message Proxy: add Webhook channel & simulate inbound message
    await user.click(within(modal).getByRole('button', { name: 'Message Proxy' }));
    const proxyPanel = await within(modal).findByTestId('settings-channels-panel');
    await user.type(within(proxyPanel).getByLabelText('Channel name'), 'Ops Webhook');
    await user.click(within(proxyPanel).getByRole('button', { name: /Add Channel/i }));

    const chCard = await within(proxyPanel).findByTestId('channel-card-chn_1');
    expect(chCard).toHaveTextContent('Ops Webhook');
    expect(chCard).toHaveTextContent('/ingress/webhook/chn_1');

    // Simulate inbound message -> NEW_ITEM + copyable plain-text reply draft
    const simSection = await within(proxyPanel).findByTestId('ingress-simulator');
    await user.type(
      within(simSection).getByLabelText('Simulated message text'),
      'Please investigate login timeout in EU cluster',
    );
    await user.click(within(simSection).getByRole('button', { name: /Send Test/i }));

    const simResult = await within(simSection).findByTestId('ingress-simulator-result');
    expect(simResult).toHaveTextContent('NEW_ITEM');
    expect(simResult).toHaveTextContent('Plain-text Reply Draft');

    await user.click(within(simResult).getByRole('button', { name: 'Copy reply draft' }));
    await waitFor(() => {
      expect(simResult).toHaveTextContent('Copied');
    });

    // Left sidebar must NOT contain any Message Proxy session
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
    expect(liveBanner).toHaveTextContent('Execution error');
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

    // Right Item thread also renders session.error cleanly
    const right = screen.getByTestId('right-items-pane');
    await user.click(within(right).getByText('SQLite WAL retention policy'));
    const thread = await within(right).findByTestId('item-detail-thread');
    emit({
      type: 'session.error',
      sessionId: 'sess_item_wal',
      level: 'error',
      message: 'Item harness execution failed',
    });
    const itemErr = await within(thread).findByTestId('item-error-note');
    expect(itemErr).toHaveTextContent('Item harness execution failed');
  });

  it('keeps bottom Harness/Model/Thinking selector 100% synced with sessions.switchHarness, sessions.switchModel, and sessions.send', async () => {
    const user = userEvent.setup();
    const { client, calls } = createMockDaemonClient();
    render(<App client={client} />);

    const center = await screen.findByTestId('center-chat-pane');
    await within(center).findByText('Tina · Main');

    const selectorBtn = within(center).getByRole('button', {
      name: 'Select harness and model',
    });
    expect(selectorBtn).toHaveTextContent('mock');
    expect(selectorBtn).toHaveTextContent('Mock Pro');

    // Open Harness + Model popover and switch to dsh / DeepSeek Reasoner
    await user.click(selectorBtn);
    const dshModelOption = await screen.findByRole('button', {
      name: /DeepSeek Reasoner/i,
    });
    await user.click(dshModelOption);

    await waitFor(() => {
      expect(
        calls.some(
          (c) =>
            c.method === 'sessions.switchHarness' &&
            (c.params as { harnessId: string; modelId: string }).harnessId === 'dsh' &&
            (c.params as { modelId: string }).modelId === 'deepseek-reasoner',
        ),
      ).toBe(true);
      expect(selectorBtn).toHaveTextContent('dsh');
      expect(selectorBtn).toHaveTextContent('DeepSeek Reasoner');
    });

    // Switch thinking depth to High
    const thinkingGroup = within(center).getByRole('group', { name: 'Thinking depth' });
    await user.click(within(thinkingGroup).getByRole('button', { name: 'High' }));
    await waitFor(() => {
      expect(
        calls.some(
          (c) =>
            c.method === 'sessions.switchModel' &&
            (c.params as { modelId: string; thinkingLevel: string }).modelId ===
              'deepseek-reasoner' &&
            (c.params as { thinkingLevel: string }).thinkingLevel === 'high',
        ),
      ).toBe(true);
    });

    // Send message and verify backend receives the exact switched harness/model/thinkingLevel
    const composer = within(center).getByLabelText('Message composer');
    fireEvent.change(composer, { target: { value: 'Verify switched engine' } });
    fireEvent.click(within(center).getByRole('button', { name: 'Send message' }));

    await waitFor(() => {
      const sendCall = calls.find((c) => c.method === 'sessions.send');
      expect(sendCall?.params).toMatchObject({
        sessionId: 'sess_main',
        harnessId: 'dsh',
        modelId: 'deepseek-reasoner',
        thinkingLevel: 'high',
        prompt: 'Verify switched engine',
      });
    });
  });
});
