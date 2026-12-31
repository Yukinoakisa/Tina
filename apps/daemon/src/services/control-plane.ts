import {
  buildTinaSystemPrompt,
  DEFAULT_BOT_HOP_MAX_DEPTH,
  DEFAULT_BOT_HOP_TOKEN_BUDGET,
  TINA_SYSTEM_BOT_ID,
  TinaError,
  type Approval,
  type ApprovalKind,
  type ApprovalOption,
  type ApprovalSelectionMode,
  type BotHop,
  type CrossEngineHandoffContext,
  type HarnessAdapter,
  type HarnessDescriptor,
  type HarnessId,
  type HarnessModelDescriptor,
  type HarnessRunHandle,
  type Item,
  type ItemStatus,
  type Session,
  type SessionKind,
  type SessionTurnResult,
  type ThinkingLevel,
  type Worker,
} from '@tina/core';
import {
  scanLocalHarnesses,
  type HarnessScanOptions,
} from '../harness/discovery.js';
import { buildCrossEngineHandoffContext } from '../harness/handoff.js';
import type { MemoryStore } from '../storage/memory-store.js';
import { makeId, type TinaStore } from '../storage/sqlite-store.js';
import type { TranscriptStore } from '../storage/transcript-store.js';
import type { DaemonEventBus } from './registry.js';

interface ActiveRun {
  sessionId: string;
  workerId: string;
  turnId: string;
  controller: AbortController;
  handle: HarnessRunHandle;
  stopPromise?: Promise<void>;
}

export interface ControlPlaneDeps {
  store: TinaStore;
  transcripts: TranscriptStore;
  memory: MemoryStore;
  eventBus: DaemonEventBus;
  harnesses: Map<HarnessId, HarnessAdapter>;
  scanOptions?: HarnessScanOptions;
}

/**
 * Deterministic Tina Control Plane:
 * - Zero-token hard ops (session routing, atomic stop, approvals, model switch)
 * - Cross-bot hop circuit breaker (mandatory item_id + depth & token budgets)
 * - Harness turn orchestration + cross-engine lossless handoff
 */
export class ControlPlane {
  private readonly activeRuns = new Map<string, ActiveRun>();
  private readonly workerToSession = new Map<string, string>();
  private readonly pendingHandoffs = new Map<string, CrossEngineHandoffContext>();
  private cachedHarnesses: HarnessDescriptor[] | null = null;

  constructor(private readonly deps: ControlPlaneDeps) {}

  // ---------------------------------------------------------------------------
  // Deterministic Session Management, Dispatch & Main <-> Item Sync
  // ---------------------------------------------------------------------------

  async createSession(input: {
    botId: string;
    itemId?: string | null;
    projectId?: string | null;
    kind?: SessionKind;
    title?: string | null;
    harnessId?: HarnessId | null;
    modelId?: string | null;
    thinkingLevel?: ThinkingLevel;
    worktreePath?: string | null;
    branchName?: string | null;
  }): Promise<Session> {
    const bot = this.deps.store.getBot(input.botId);
    if (!bot) {
      throw new TinaError('NOT_FOUND', `Bot not found: ${input.botId}`);
    }

    const session = this.deps.store.createSession({
      botId: bot.id,
      itemId: input.itemId ?? null,
      projectId: input.projectId ?? null,
      kind: input.kind ?? (input.itemId ? 'item_primary' : 'bot_main'),
      title: input.title ?? `${bot.name} · New chat`,
      harnessId: input.harnessId ?? bot.defaultHarnessId ?? 'mock',
      modelId: input.modelId ?? bot.defaultModelId ?? null,
      thinkingLevel: input.thinkingLevel ?? bot.defaultThinkingLevel ?? 'medium',
      worktreePath: input.worktreePath ?? null,
      branchName: input.branchName ?? null,
    });

    await this.deps.transcripts.append(session.id, {
      id: makeId('evt'),
      sessionId: session.id,
      timestamp: new Date().toISOString(),
      type: 'session_header',
      botId: session.botId,
      itemId: session.itemId,
      parentSessionId: null,
      forkFromTurnId: null,
    });

    return session;
  }

  /**
   * Sends a message on an existing session.
   * When sent from a coordinator/main session that references an Item (either
   * via `linkedItemId` or an inline `#item_...` token), both the user prompt
   * and assistant response are mirrored into that Item's primary session so
   * the right-hand Item thread stays strictly in sync.
   */
  async sendMessage(input: {
    sessionId: string;
    prompt: string;
    linkedItemId?: string | null;
    attachments?: Array<{ path: string; mimeType?: string }>;
    harnessId?: HarnessId;
    modelId?: string;
    thinkingLevel?: ThinkingLevel;
    cwd?: string;
    execute?: boolean;
  }): Promise<{
    session: Session;
    turn?: SessionTurnResult;
    syncedItemId?: string | null;
    syncedSessionId?: string | null;
  }> {
    let session = this.deps.store.getSession(input.sessionId);
    if (!session) {
      throw new TinaError('NOT_FOUND', `Session not found: ${input.sessionId}`);
    }
    if (!input.prompt || !input.prompt.trim()) {
      throw new TinaError('VALIDATION_ERROR', 'Message prompt cannot be empty');
    }

    if (
      (input.harnessId && input.harnessId !== session.harnessId) ||
      (input.modelId && input.modelId !== session.modelId) ||
      (input.thinkingLevel && input.thinkingLevel !== session.thinkingLevel)
    ) {
      session = this.deps.store.updateSession({
        sessionId: session.id,
        harnessId: input.harnessId ?? session.harnessId,
        modelId: input.modelId ?? session.modelId,
        thinkingLevel: input.thinkingLevel ?? session.thinkingLevel,
      });
    }

    const resolvedLinkedItemId = this.resolveLinkedItemId(
      session,
      input.prompt,
      input.linkedItemId,
    );

    if (input.execute === false) {
      return { session, syncedItemId: resolvedLinkedItemId, syncedSessionId: null };
    }

    const turn = await this.executeTurn({
      session,
      prompt: input.prompt,
      attachments: input.attachments,
      cwd: input.cwd,
    });

    let syncedSessionId: string | null = null;
    if (
      resolvedLinkedItemId &&
      session.itemId !== resolvedLinkedItemId &&
      this.deps.store.getItem(resolvedLinkedItemId)
    ) {
      syncedSessionId = await this.mirrorTurnToItemSession({
        sourceSession: session,
        itemId: resolvedLinkedItemId,
        turnId: turn.turnId,
        userPrompt: input.prompt,
        attachments: input.attachments,
        assistantText: turn.text,
        reasoning: turn.reasoning ?? null,
        aborted: turn.aborted,
      });
    }

    const refreshed = this.deps.store.getSession(session.id) ?? session;
    return {
      session: refreshed,
      turn,
      syncedItemId: syncedSessionId ? resolvedLinkedItemId : null,
      syncedSessionId,
    };
  }

  private resolveLinkedItemId(
    session: Session,
    prompt: string,
    explicitItemId?: string | null,
  ): string | null {
    if (explicitItemId?.trim()) {
      return explicitItemId.trim();
    }
    if (session.itemId) {
      return session.itemId;
    }
    const mentionMatch = /#(item_[a-zA-Z0-9_-]+)/.exec(prompt);
    if (mentionMatch?.[1]) {
      return mentionMatch[1];
    }
    return null;
  }

  private async mirrorTurnToItemSession(input: {
    sourceSession: Session;
    itemId: string;
    turnId: string;
    userPrompt: string;
    attachments?: Array<{ path: string; mimeType?: string }>;
    assistantText: string;
    reasoning: string | null;
    aborted: boolean;
  }): Promise<string> {
    const { session: targetSession, created } = this.deps.store.upsertPrimarySession(
      TINA_SYSTEM_BOT_ID,
      input.itemId,
      {
        harnessId: input.sourceSession.harnessId,
        modelId: input.sourceSession.modelId,
        thinkingLevel: input.sourceSession.thinkingLevel,
      },
    );

    const now = new Date().toISOString();
    if (created) {
      await this.deps.transcripts.append(targetSession.id, {
        id: makeId('evt'),
        sessionId: targetSession.id,
        timestamp: now,
        type: 'session_header',
        botId: targetSession.botId,
        itemId: targetSession.itemId,
        parentSessionId: null,
        forkFromTurnId: null,
      });
    }

    await this.deps.transcripts.append(targetSession.id, {
      id: makeId('evt'),
      sessionId: targetSession.id,
      timestamp: now,
      type: 'turn_user',
      turnId: input.turnId,
      content: input.userPrompt,
      sourceSessionId: input.sourceSession.id,
      ...(input.attachments && input.attachments.length > 0
        ? { attachments: input.attachments }
        : {}),
    });

    await this.deps.transcripts.append(targetSession.id, {
      id: makeId('evt'),
      sessionId: targetSession.id,
      timestamp: new Date().toISOString(),
      type: 'turn_assistant',
      turnId: input.turnId,
      content: input.assistantText,
      reasoning: input.reasoning,
      harnessId: (input.sourceSession.harnessId ?? 'mock') as HarnessId,
      modelId: input.sourceSession.modelId ?? 'default',
      thinkingLevel: input.sourceSession.thinkingLevel,
      aborted: input.aborted,
    });

    this.deps.store.updateSession({
      sessionId: targetSession.id,
      lastActivityAt: new Date().toISOString(),
    });

    this.deps.eventBus.publish(
      {
        type: 'item.message_synced',
        itemId: input.itemId,
        sourceSessionId: input.sourceSession.id,
        targetSessionId: targetSession.id,
        turnId: input.turnId,
      },
      {
        itemId: input.itemId,
        sessionId: targetSession.id,
        botId: targetSession.botId,
      },
    );

    return targetSession.id;
  }

  async dispatchSession(input: {
    botId: string;
    itemId: string;
    projectId?: string | null;
    prompt?: string;
    execute?: boolean;
    harnessId?: HarnessId;
    modelId?: string;
    thinkingLevel?: ThinkingLevel;
    cwd?: string;
  }): Promise<{
    session: Session;
    created: boolean;
    turn?: SessionTurnResult;
  }> {
    if (!input.botId?.trim()) {
      throw new TinaError('VALIDATION_ERROR', 'botId is required');
    }
    if (!input.itemId?.trim()) {
      throw new TinaError('VALIDATION_ERROR', 'itemId is required');
    }

    const { session: baseSession, created } = this.deps.store.upsertPrimarySession(
      input.botId,
      input.itemId,
      {
        projectId: input.projectId,
        harnessId: input.harnessId,
        modelId: input.modelId,
        thinkingLevel: input.thinkingLevel,
      },
    );

    if (created) {
      await this.deps.transcripts.append(baseSession.id, {
        id: makeId('evt'),
        sessionId: baseSession.id,
        timestamp: new Date().toISOString(),
        type: 'session_header',
        botId: baseSession.botId,
        itemId: baseSession.itemId,
        parentSessionId: null,
        forkFromTurnId: null,
      });
    }

    let session = baseSession;
    if (
      (input.harnessId && input.harnessId !== session.harnessId) ||
      (input.modelId && input.modelId !== session.modelId) ||
      (input.thinkingLevel && input.thinkingLevel !== session.thinkingLevel)
    ) {
      session = this.deps.store.updateSession({
        sessionId: session.id,
        harnessId: input.harnessId ?? session.harnessId,
        modelId: input.modelId ?? session.modelId,
        thinkingLevel: input.thinkingLevel ?? session.thinkingLevel,
      });
    }

    if (!input.prompt || input.execute === false) {
      return { session, created };
    }

    const turn = await this.executeTurn({
      session,
      prompt: input.prompt,
      cwd: input.cwd,
    });

    const refreshed = this.deps.store.getSession(session.id) ?? session;
    return { session: refreshed, created, turn };
  }

  async executeTurn(input: {
    session: Session;
    prompt: string;
    attachments?: Array<{ path: string; mimeType?: string }>;
    cwd?: string;
  }): Promise<SessionTurnResult> {
    const { session } = input;
    if (this.activeRuns.has(session.id)) {
      throw new TinaError(
        'SESSION_BUSY',
        `Session ${session.id} already has an active running turn`,
      );
    }

    const harnessId = (session.harnessId ?? 'mock') as HarnessId;
    const adapter = this.deps.harnesses.get(harnessId);
    if (!adapter) {
      throw new TinaError(
        'HARNESS_UNAVAILABLE',
        `No HarnessAdapter registered for "${harnessId}"`,
      );
    }

    const bot = this.deps.store.getBot(session.botId);
    const project = session.projectId
      ? this.deps.store.getProject(session.projectId)
      : null;
    const item = session.itemId ? this.deps.store.getItem(session.itemId) : null;
    const cwd = input.cwd ?? session.worktreePath ?? project?.rootPath ?? process.cwd();
    const modelId = session.modelId ?? bot?.defaultModelId ?? 'default';

    const turnId = makeId('turn');
    const startedAtMs = Date.now();

    await this.deps.transcripts.append(session.id, {
      id: makeId('evt'),
      sessionId: session.id,
      timestamp: new Date().toISOString(),
      type: 'turn_user',
      turnId,
      content: input.prompt,
      ...(input.attachments && input.attachments.length > 0
        ? { attachments: input.attachments }
        : {}),
    });

    const memoryBundle = await this.deps.memory.loadBundle({
      botSlug: bot?.slug,
      ...(project ? { projectId: project.id, projectRoot: project.rootPath } : {}),
    });

    const systemPrompt = buildTinaSystemPrompt({
      bot: bot ?? undefined,
      project,
      item,
      memory: memoryBundle,
      availableSpecialists:
        bot?.role === 'coordinator'
          ? this.deps.store.listBots().filter((b) => !b.isSystem)
          : undefined,
    });

    const handoffContext = this.pendingHandoffs.get(session.id) ?? null;
    if (handoffContext) {
      this.pendingHandoffs.delete(session.id);
    }

    const worker = this.deps.store.createWorker({
      sessionId: session.id,
      botId: session.botId,
      itemId: session.itemId,
      harnessId,
      modelId,
      worktreePath: session.worktreePath ?? cwd,
      status: 'running',
    });

    this.deps.store.updateSession({
      sessionId: session.id,
      status: 'streaming',
      lastActivityAt: new Date().toISOString(),
    });

    this.deps.eventBus.publish(
      {
        type: 'worker.status',
        workerId: worker.id,
        sessionId: session.id,
        status: 'running',
      },
      { sessionId: session.id, itemId: session.itemId ?? undefined, botId: session.botId },
    );

    const controller = new AbortController();
    let handle: HarnessRunHandle;
    try {
      handle = await adapter.run({
        sessionId: session.id,
        turnId,
        botId: session.botId,
        itemId: session.itemId,
        prompt: input.prompt,
        systemPrompt,
        modelId,
        thinkingLevel: session.thinkingLevel,
        cwd,
        externalSessionId: handoffContext ? null : session.externalSessionId,
        handoffContext,
        memory: memoryBundle,
        signal: controller.signal,
      });
    } catch (err) {
      const finishedAt = new Date().toISOString();
      const message = err instanceof Error ? err.message : String(err);
      this.deps.store.updateWorker({
        workerId: worker.id,
        status: 'failed',
        finishedAt,
        durationMs: Date.now() - startedAtMs,
        errorMessage: message,
      });
      this.deps.store.updateSession({
        sessionId: session.id,
        status: 'idle',
      });
      this.deps.eventBus.publish(
        {
          type: 'worker.status',
          workerId: worker.id,
          sessionId: session.id,
          status: 'failed',
          errorMessage: message,
        },
        { sessionId: session.id, itemId: session.itemId ?? undefined, botId: session.botId },
      );
      throw err;
    }

    if (handle.pid) {
      this.deps.store.updateWorker({ workerId: worker.id, pid: handle.pid });
    }

    const activeRun: ActiveRun = {
      sessionId: session.id,
      workerId: worker.id,
      turnId,
      controller,
      handle,
    };
    this.activeRuns.set(session.id, activeRun);
    this.workerToSession.set(worker.id, session.id);

    let fullText = '';
    let reasoning = '';
    let aborted = false;
    let errorMessage: string | null = null;
    let externalSessionId = session.externalSessionId;
    let hasUsage = false;
    const usageTotals = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      estimatedCostUsd: 0,
    };

    const eventMeta = {
      sessionId: session.id,
      itemId: session.itemId ?? undefined,
      botId: session.botId,
    };

    try {
      for await (const ev of handle.events) {
        switch (ev.type) {
          case 'turn_started':
            if (ev.externalSessionId) {
              externalSessionId = ev.externalSessionId;
            }
            break;
          case 'text_delta':
            fullText += ev.text;
            this.deps.eventBus.publish(
              {
                type: 'session.delta',
                sessionId: session.id,
                turnId,
                text: ev.text,
              },
              eventMeta,
            );
            break;
          case 'reasoning_delta':
            reasoning += ev.text;
            this.deps.eventBus.publish(
              {
                type: 'session.reasoning',
                sessionId: session.id,
                turnId,
                text: ev.text,
              },
              eventMeta,
            );
            break;
          case 'tool_start':
            await this.deps.transcripts.append(session.id, {
              id: makeId('evt'),
              sessionId: session.id,
              timestamp: new Date().toISOString(),
              type: 'tool_call',
              turnId,
              toolCallId: ev.toolCallId,
              toolName: ev.toolName,
              inputSummary: ev.input !== undefined ? JSON.stringify(ev.input).slice(0, 240) : undefined,
            });
            this.deps.eventBus.publish(
              {
                type: 'session.tool_call',
                sessionId: session.id,
                turnId,
                toolCallId: ev.toolCallId,
                toolName: ev.toolName,
              },
              eventMeta,
            );
            break;
          case 'tool_end':
            await this.deps.transcripts.append(session.id, {
              id: makeId('evt'),
              sessionId: session.id,
              timestamp: new Date().toISOString(),
              type: 'tool_result',
              turnId,
              toolCallId: ev.toolCallId,
              ok: ev.ok,
              outputSummary:
                ev.output !== undefined ? String(ev.output).slice(0, 240) : undefined,
            });
            this.deps.eventBus.publish(
              {
                type: 'session.tool_result',
                sessionId: session.id,
                turnId,
                toolCallId: ev.toolCallId,
                ok: ev.ok,
              },
              eventMeta,
            );
            break;
          case 'usage':
            hasUsage = true;
            usageTotals.inputTokens += ev.inputTokens;
            usageTotals.outputTokens += ev.outputTokens;
            usageTotals.cacheReadTokens += ev.cacheReadTokens ?? 0;
            usageTotals.cacheWriteTokens += ev.cacheWriteTokens ?? 0;
            usageTotals.estimatedCostUsd += ev.estimatedCostUsd ?? 0;
            break;
          case 'turn_completed':
            if (ev.finalText && !fullText) {
              fullText = ev.finalText;
            }
            if (ev.externalSessionId) {
              externalSessionId = ev.externalSessionId;
            }
            break;
          case 'aborted':
            aborted = true;
            break;
          case 'error':
            errorMessage = ev.message;
            break;
        }
      }
    } finally {
      this.activeRuns.delete(session.id);
      this.workerToSession.delete(worker.id);
    }

    const finishedAt = new Date().toISOString();
    const durationMs = Date.now() - startedAtMs;
    const currentWorker = this.deps.store.getWorker(worker.id);

    if (aborted || controller.signal.aborted || currentWorker?.status === 'cancelled') {
      aborted = true;
      if (currentWorker?.status !== 'cancelled') {
        this.deps.store.updateWorker({
          workerId: worker.id,
          status: 'cancelled',
          finishedAt,
          durationMs,
        });
      }
      this.deps.store.updateSession({
        sessionId: session.id,
        status: 'aborted',
        externalSessionId,
        lastActivityAt: finishedAt,
      });

      await this.deps.transcripts.append(session.id, {
        id: makeId('evt'),
        sessionId: session.id,
        timestamp: finishedAt,
        type: 'turn_assistant',
        turnId,
        content: fullText,
        reasoning: reasoning || null,
        harnessId,
        modelId,
        thinkingLevel: session.thinkingLevel,
        aborted: true,
      });
    } else if (errorMessage) {
      this.deps.store.updateWorker({
        workerId: worker.id,
        status: 'failed',
        finishedAt,
        durationMs,
        errorMessage,
      });
      this.deps.store.updateSession({
        sessionId: session.id,
        status: 'idle',
        externalSessionId,
        lastActivityAt: finishedAt,
      });
      await this.deps.transcripts.append(session.id, {
        id: makeId('evt'),
        sessionId: session.id,
        timestamp: finishedAt,
        type: 'system_note',
        level: 'error',
        message: errorMessage,
      });
      this.deps.eventBus.publish(
        {
          type: 'worker.status',
          workerId: worker.id,
          sessionId: session.id,
          status: 'failed',
          errorMessage,
        },
        eventMeta,
      );
      throw new TinaError('INTERNAL_ERROR', errorMessage);
    } else {
      this.deps.store.updateWorker({
        workerId: worker.id,
        status: 'completed',
        finishedAt,
        durationMs,
        exitCode: 0,
      });
      this.deps.store.updateSession({
        sessionId: session.id,
        status: 'idle',
        externalSessionId,
        lastActivityAt: finishedAt,
      });

      await this.deps.transcripts.append(session.id, {
        id: makeId('evt'),
        sessionId: session.id,
        timestamp: finishedAt,
        type: 'turn_assistant',
        turnId,
        content: fullText,
        reasoning: reasoning || null,
        harnessId,
        modelId,
        thinkingLevel: session.thinkingLevel,
        aborted: false,
      });

      if (hasUsage) {
        this.deps.store.recordUsage({
          sessionId: session.id,
          workerId: worker.id,
          botId: session.botId,
          itemId: session.itemId,
          harnessId,
          modelId,
          inputTokens: usageTotals.inputTokens,
          outputTokens: usageTotals.outputTokens,
          cacheReadTokens: usageTotals.cacheReadTokens,
          cacheWriteTokens: usageTotals.cacheWriteTokens,
          estimatedCostUsd: usageTotals.estimatedCostUsd,
          durationMs,
        });
      }

      this.deps.eventBus.publish(
        {
          type: 'worker.status',
          workerId: worker.id,
          sessionId: session.id,
          status: 'completed',
          exitCode: 0,
        },
        eventMeta,
      );
      this.deps.eventBus.publish(
        {
          type: 'session.turn_completed',
          sessionId: session.id,
          turnId,
          inputTokens: hasUsage ? usageTotals.inputTokens : undefined,
          outputTokens: hasUsage ? usageTotals.outputTokens : undefined,
        },
        eventMeta,
      );
    }

    return {
      turnId,
      workerId: worker.id,
      text: fullText,
      reasoning: reasoning || null,
      aborted,
      ...(hasUsage
        ? {
            usage: {
              inputTokens: usageTotals.inputTokens,
              outputTokens: usageTotals.outputTokens,
              estimatedCostUsd: usageTotals.estimatedCostUsd,
            },
          }
        : {}),
    };
  }

  // ---------------------------------------------------------------------------
  // Atomic Zero-Token Cancellation (Stop)
  // ---------------------------------------------------------------------------

  async stopSession(
    sessionId: string,
    reason = 'user_stop',
  ): Promise<{ stopped: boolean; workerIds: string[] }> {
    const active = this.activeRuns.get(sessionId);
    if (!active) {
      return { stopped: false, workerIds: [] };
    }

    if (!active.stopPromise) {
      active.stopPromise = (async () => {
        active.controller.abort();
        await active.handle.abort(reason);

        const now = new Date().toISOString();
        this.deps.store.updateWorker({
          workerId: active.workerId,
          status: 'cancelled',
          finishedAt: now,
          errorMessage: reason,
        });
        this.deps.store.updateSession({
          sessionId,
          status: 'aborted',
          lastActivityAt: now,
        });
        await this.deps.transcripts.append(sessionId, {
          id: makeId('evt'),
          sessionId,
          timestamp: now,
          type: 'system_note',
          level: 'warning',
          message: `Worker ${active.workerId} cancelled (${reason})`,
        });

        const session = this.deps.store.getSession(sessionId);
        const meta = {
          sessionId,
          itemId: session?.itemId ?? undefined,
          botId: session?.botId,
        };

        this.deps.eventBus.publish(
          {
            type: 'worker.status',
            workerId: active.workerId,
            sessionId,
            status: 'cancelled',
            errorMessage: reason,
          },
          meta,
        );
        this.deps.eventBus.publish(
          {
            type: 'session.aborted',
            sessionId,
            turnId: active.turnId,
            workerId: active.workerId,
            reason,
          },
          meta,
        );

        this.activeRuns.delete(sessionId);
        this.workerToSession.delete(active.workerId);
      })();
    }

    await active.stopPromise;
    return { stopped: true, workerIds: [active.workerId] };
  }

  async stopWorker(
    workerId: string,
    reason = 'user_stop',
  ): Promise<{ stopped: boolean; worker: Worker | null }> {
    const sessionId = this.workerToSession.get(workerId);
    if (!sessionId) {
      return { stopped: false, worker: this.deps.store.getWorker(workerId) };
    }
    await this.stopSession(sessionId, reason);
    return { stopped: true, worker: this.deps.store.getWorker(workerId) };
  }

  // ---------------------------------------------------------------------------
  // Cross-Bot Invocation Hard Circuit Breaker (`bots.hop`)
  // ---------------------------------------------------------------------------

  async hopBot(input: {
    itemId: string;
    fromBotId: string;
    toBotId: string;
    fromSessionId: string;
    reason: string;
    prompt?: string;
    execute?: boolean;
    maxHops?: number;
    tokenBudget?: number;
    tokensHint?: number;
  }): Promise<{
    tripped: boolean;
    hop: BotHop;
    approval?: Approval;
    targetSession?: Session;
    turn?: SessionTurnResult;
  }> {
    if (!input.itemId || !input.itemId.trim()) {
      throw new TinaError(
        'VALIDATION_ERROR',
        'Cross-bot hop rejected: itemId is mandatory for every bot-to-bot dispatch',
      );
    }

    const item = this.deps.store.getItem(input.itemId);
    if (!item) {
      throw new TinaError(
        'NOT_FOUND',
        `Cross-bot hop rejected: Item "${input.itemId}" does not exist`,
      );
    }

    const fromBot = this.deps.store.getBot(input.fromBotId);
    const toBot = this.deps.store.getBot(input.toBotId);
    if (!fromBot) {
      throw new TinaError('NOT_FOUND', `Source bot not found: ${input.fromBotId}`);
    }
    if (!toBot) {
      throw new TinaError('NOT_FOUND', `Target bot not found: ${input.toBotId}`);
    }

    const stats = this.deps.store.getItemHopStats(item.id);
    const nextDepth = stats.completedOrActiveHops + 1;
    const projectedTokens = stats.effectiveTokens + (input.tokensHint ?? 0);

    const maxHops = input.maxHops ?? fromBot.maxHops ?? DEFAULT_BOT_HOP_MAX_DEPTH;
    const tokenBudget =
      input.tokenBudget ?? fromBot.tokenBudget ?? DEFAULT_BOT_HOP_TOKEN_BUDGET;

    const depthExceeded = nextDepth > maxHops;
    const budgetExceeded = projectedTokens > tokenBudget;

    if (depthExceeded || budgetExceeded) {
      const tripReason = depthExceeded
        ? `Cross-bot hop limit reached (${nextDepth}/${maxHops} hops on item ${item.id})`
        : `Cross-bot token budget exceeded (${projectedTokens}/${tokenBudget} tokens on item ${item.id})`;

      const { approval } = this.createApproval({
        itemId: item.id,
        sessionId: input.fromSessionId,
        botId: fromBot.id,
        kind: 'circuit_breaker',
        title: `Circuit breaker tripped: ${fromBot.name} -> ${toBot.name}`,
        prompt: `${tripReason}. Reason for requested hop: ${input.reason}`,
        options: [
          {
            id: 'approve_continue',
            label: 'Approve & expand budget',
            description: 'Allow additional cross-bot hops on this Item',
            style: 'primary',
          },
          {
            id: 'escalate_tina',
            label: 'Return to Tina',
            description: 'Stop specialist chain and synthesize with Tina',
            style: 'secondary',
          },
          {
            id: 'abort_hop',
            label: 'Stop hop',
            description: 'Cancel this cross-bot delegation',
            style: 'danger',
          },
        ],
        recommendedOptionId: 'escalate_tina',
        selectionMode: 'single',
        metadata: {
          fromBotId: fromBot.id,
          toBotId: toBot.id,
          hopDepth: nextDepth,
          maxHops,
          cumulativeTokens: projectedTokens,
          tokenBudget,
          tripKind: depthExceeded ? 'max_hops' : 'token_budget',
        },
      });

      const trippedHop = this.deps.store.createBotHop({
        itemId: item.id,
        fromBotId: fromBot.id,
        toBotId: toBot.id,
        fromSessionId: input.fromSessionId,
        toSessionId: null,
        hopDepth: nextDepth,
        tokensUsed: 0,
        cumulativeTokens: projectedTokens,
        reason: input.reason,
        status: 'tripped',
        approvalId: approval.id,
      });

      this.deps.eventBus.publish(
        {
          type: 'bot_hop.tripped',
          hop: trippedHop,
          approval,
        },
        { itemId: item.id, botId: fromBot.id, sessionId: input.fromSessionId },
      );

      return {
        tripped: true,
        hop: trippedHop,
        approval,
      };
    }

    const hop = this.deps.store.createBotHop({
      itemId: item.id,
      fromBotId: fromBot.id,
      toBotId: toBot.id,
      fromSessionId: input.fromSessionId,
      toSessionId: null,
      hopDepth: nextDepth,
      tokensUsed: input.tokensHint ?? 0,
      cumulativeTokens: projectedTokens,
      reason: input.reason,
      status: 'running',
    });

    this.deps.eventBus.publish(
      { type: 'bot_hop.created', hop },
      { itemId: item.id, botId: fromBot.id, sessionId: input.fromSessionId },
    );

    const dispatched = await this.dispatchSession({
      botId: toBot.id,
      itemId: item.id,
      prompt: input.prompt,
      execute: input.execute,
    });

    const turnTokens = dispatched.turn?.usage
      ? dispatched.turn.usage.inputTokens + dispatched.turn.usage.outputTokens
      : input.tokensHint ?? 0;

    const updatedHop = this.deps.store.updateBotHop({
      hopId: hop.id,
      toSessionId: dispatched.session.id,
      tokensUsed: turnTokens,
      cumulativeTokens: stats.effectiveTokens + turnTokens,
      status: 'completed',
      resolvedAt: new Date().toISOString(),
    });

    return {
      tripped: false,
      hop: updatedHop,
      targetSession: dispatched.session,
      turn: dispatched.turn,
    };
  }

  // ---------------------------------------------------------------------------
  // Approvals (Needs you) synchronized with Item status
  // ---------------------------------------------------------------------------

  createApproval(input: {
    itemId: string;
    sessionId?: string | null;
    botId?: string;
    kind?: ApprovalKind;
    title: string;
    prompt: string;
    options: ApprovalOption[];
    recommendedOptionId?: string | null;
    selectionMode?: ApprovalSelectionMode;
    metadata?: Record<string, unknown> | null;
  }): { approval: Approval; item: Item } {
    const approval = this.deps.store.createApproval(input);
    const currentItem = this.deps.store.getItem(input.itemId);
    if (!currentItem) {
      throw new TinaError('NOT_FOUND', `Item not found: ${input.itemId}`);
    }

    const updatedItem =
      currentItem.status === 'needs_you'
        ? currentItem
        : this.deps.store.updateItem({
            itemId: currentItem.id,
            expectedVersion: currentItem.version,
            status: 'needs_you',
          });

    const meta = {
      itemId: updatedItem.id,
      sessionId: input.sessionId ?? undefined,
      botId: input.botId ?? TINA_SYSTEM_BOT_ID,
    };

    this.deps.eventBus.publish({ type: 'approval.created', approval }, meta);
    if (updatedItem.version !== currentItem.version) {
      this.deps.eventBus.publish({ type: 'item.updated', item: updatedItem }, meta);
    }

    return { approval, item: updatedItem };
  }

  resolveApproval(input: {
    approvalId: string;
    selectedOptionId?: string;
    selectedOptionIds?: string[];
    userNote?: string | null;
    nextItemStatus?: ItemStatus;
  }): { approval: Approval; item: Item } {
    const resolved = this.deps.store.resolveApproval(input);
    const currentItem = this.deps.store.getItem(resolved.itemId);
    if (!currentItem) {
      throw new TinaError('NOT_FOUND', `Item not found: ${resolved.itemId}`);
    }

    const remainingPending = this.deps.store.listApprovals({
      itemId: resolved.itemId,
      status: 'pending',
    });

    const targetStatus: ItemStatus =
      input.nextItemStatus ??
      (remainingPending.length === 0 && currentItem.status === 'needs_you'
        ? 'in_progress'
        : currentItem.status);

    const updatedItem =
      targetStatus === currentItem.status
        ? currentItem
        : this.deps.store.updateItem({
            itemId: currentItem.id,
            expectedVersion: currentItem.version,
            status: targetStatus,
          });

    const meta = {
      itemId: updatedItem.id,
      sessionId: resolved.sessionId ?? undefined,
      botId: resolved.botId,
    };

    this.deps.eventBus.publish({ type: 'approval.resolved', approval: resolved }, meta);
    if (updatedItem.version !== currentItem.version) {
      this.deps.eventBus.publish({ type: 'item.updated', item: updatedItem }, meta);
    }

    return { approval: resolved, item: updatedItem };
  }

  cancelApproval(approvalId: string, reason?: string): Approval {
    const cancelled = this.deps.store.cancelApproval(approvalId, reason);
    this.deps.eventBus.publish(
      { type: 'approval.cancelled', approval: cancelled },
      { itemId: cancelled.itemId, sessionId: cancelled.sessionId ?? undefined },
    );
    return cancelled;
  }

  // ---------------------------------------------------------------------------
  // Session Rewind, Fork, Hot Model Switch, Cross-Engine Handoff
  // ---------------------------------------------------------------------------

  async rewindSession(
    sessionId: string,
    toTurnId: string,
    reason?: string,
  ) {
    const session = this.deps.store.getSession(sessionId);
    if (!session) {
      throw new TinaError('NOT_FOUND', `Session not found: ${sessionId}`);
    }
    const activeTurns = await this.deps.transcripts.rewind(sessionId, toTurnId, reason);
    this.deps.eventBus.publish(
      {
        type: 'session.rewound',
        sessionId,
        targetTurnId: toTurnId,
        activeTurnCount: activeTurns.length,
      },
      { sessionId, itemId: session.itemId ?? undefined, botId: session.botId },
    );
    return { sessionId, targetTurnId: toTurnId, activeTurns };
  }

  async forkSession(
    sessionId: string,
    fromTurnId: string,
    title?: string,
  ): Promise<{ session: Session; copiedTurnCount: number }> {
    const parent = this.deps.store.getSession(sessionId);
    if (!parent) {
      throw new TinaError('NOT_FOUND', `Session not found: ${sessionId}`);
    }

    const childSession = this.deps.store.createSession({
      botId: parent.botId,
      itemId: parent.itemId,
      projectId: parent.projectId,
      kind: 'item_fork',
      title: title ?? `${parent.title ?? parent.id} (fork)`,
      harnessId: parent.harnessId,
      modelId: parent.modelId,
      thinkingLevel: parent.thinkingLevel,
      worktreePath: parent.worktreePath,
      branchName: parent.branchName,
      parentSessionId: parent.id,
      forkFromTurnId: fromTurnId,
    });

    const { copiedTurnCount } = await this.deps.transcripts.fork({
      sourceSessionId: parent.id,
      fromTurnId,
      newSessionId: childSession.id,
      botId: childSession.botId,
      itemId: childSession.itemId,
    });

    this.deps.eventBus.publish(
      {
        type: 'session.forked',
        parentSessionId: parent.id,
        childSession,
        fromTurnId,
      },
      {
        sessionId: childSession.id,
        itemId: childSession.itemId ?? undefined,
        botId: childSession.botId,
      },
    );

    return { session: childSession, copiedTurnCount };
  }

  async switchModel(input: {
    sessionId: string;
    modelId: string;
    thinkingLevel?: ThinkingLevel;
  }): Promise<Session> {
    const existing = this.deps.store.getSession(input.sessionId);
    if (!existing) {
      throw new TinaError('NOT_FOUND', `Session not found: ${input.sessionId}`);
    }

    const updated = this.deps.store.updateSession({
      sessionId: existing.id,
      modelId: input.modelId,
      thinkingLevel: input.thinkingLevel ?? existing.thinkingLevel,
    });

    await this.deps.transcripts.append(existing.id, {
      id: makeId('evt'),
      sessionId: existing.id,
      timestamp: new Date().toISOString(),
      type: 'model_switch',
      fromHarnessId: existing.harnessId,
      fromModelId: existing.modelId,
      toHarnessId: updated.harnessId ?? 'mock',
      toModelId: input.modelId,
      thinkingLevel: updated.thinkingLevel,
    });

    this.deps.eventBus.publish(
      {
        type: 'session.model_switched',
        session: updated,
        previousModelId: existing.modelId,
        thinkingLevel: updated.thinkingLevel,
      },
      { sessionId: updated.id, itemId: updated.itemId ?? undefined, botId: updated.botId },
    );

    return updated;
  }

  async switchHarness(input: {
    sessionId: string;
    harnessId: HarnessId;
    modelId?: string;
    thinkingLevel?: ThinkingLevel;
  }): Promise<{
    session: Session;
    handoffContext: CrossEngineHandoffContext;
  }> {
    const existing = this.deps.store.getSession(input.sessionId);
    if (!existing) {
      throw new TinaError('NOT_FOUND', `Session not found: ${input.sessionId}`);
    }
    if (!this.deps.harnesses.has(input.harnessId)) {
      throw new TinaError(
        'HARNESS_UNAVAILABLE',
        `Target harness "${input.harnessId}" is not registered`,
      );
    }

    const bot = this.deps.store.getBot(existing.botId);
    const project = existing.projectId
      ? this.deps.store.getProject(existing.projectId)
      : null;

    const previousHarnessId = (existing.harnessId ?? 'mock') as HarnessId;
    const handoffContext = await buildCrossEngineHandoffContext({
      session: existing,
      previousHarnessId,
      targetHarnessId: input.harnessId,
      transcriptStore: this.deps.transcripts,
      memoryStore: this.deps.memory,
      botSlug: bot?.slug ?? 'tina',
      projectRoot: project?.rootPath ?? null,
    });

    const updated = this.deps.store.updateSession({
      sessionId: existing.id,
      harnessId: input.harnessId,
      modelId: input.modelId ?? existing.modelId,
      thinkingLevel: input.thinkingLevel ?? existing.thinkingLevel,
      externalSessionId: null,
    });

    this.pendingHandoffs.set(updated.id, handoffContext);

    const now = new Date().toISOString();
    await this.deps.transcripts.append(updated.id, {
      id: makeId('evt'),
      sessionId: updated.id,
      timestamp: now,
      type: 'handoff',
      fromHarnessId: previousHarnessId,
      toHarnessId: input.harnessId,
      summary: `Cross-engine handoff (${handoffContext.recentTurns.length} active turns)`,
    });

    this.deps.eventBus.publish(
      {
        type: 'session.harness_switched',
        session: updated,
        previousHarnessId,
        targetHarnessId: input.harnessId,
        handoffTriggered: true,
      },
      { sessionId: updated.id, itemId: updated.itemId ?? undefined, botId: updated.botId },
    );

    return { session: updated, handoffContext };
  }

  // ---------------------------------------------------------------------------
  // Harness Discovery & Model Catalog
  // ---------------------------------------------------------------------------

  async scanHarnesses(forceRescan = false): Promise<HarnessDescriptor[]> {
    if (!forceRescan && this.cachedHarnesses) {
      return this.cachedHarnesses;
    }

    const scanned = await scanLocalHarnesses(this.deps.scanOptions);
    const byId = new Map<HarnessId, HarnessDescriptor>(
      scanned.map((d) => [d.id, d]),
    );

    for (const [id, adapter] of this.deps.harnesses) {
      if (!byId.has(id)) {
        byId.set(id, await adapter.probe());
      }
    }

    this.cachedHarnesses = Array.from(byId.values());
    return this.cachedHarnesses;
  }

  async listHarnessModels(harnessId?: HarnessId): Promise<HarnessModelDescriptor[]> {
    const harnesses = await this.scanHarnesses(false);
    const filtered = harnessId
      ? harnesses.filter((h) => h.id === harnessId)
      : harnesses;
    return filtered.flatMap((h) => h.models);
  }
}
