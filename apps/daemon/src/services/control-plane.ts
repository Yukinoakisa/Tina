import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  buildTinaSystemPrompt,
  DEFAULT_BOT_HOP_MAX_DEPTH,
  DEFAULT_BOT_HOP_TOKEN_BUDGET,
  TINA_SYSTEM_BOT_ID,
  TINA_SYSTEM_BOT_SLUG,
  TinaError,
  type Approval,
  type ApprovalKind,
  type ApprovalOption,
  type ApprovalSelectionMode,
  type BotHop,
  type CrossEngineHandoffContext,
  type DeliveryMode,
  type HarnessAdapter,
  type HarnessDescriptor,
  type HarnessId,
  type HarnessModelDescriptor,
  type HarnessRunHandle,
  type Item,
  type ItemCloseResult,
  type ItemEvent,
  type ItemEventAuthorRole,
  type ItemEventKind,
  type ItemPriority,
  type ItemStatus,
  type ItemTinaWakeStatus,
  type MemoryInjectionSummary,
  type QueuedMessage,
  type Session,
  type SessionKind,
  type SessionRolloverReason,
  type SessionRolloverResult,
  type SessionTurnResult,
  type ThinkingLevel,
  type ToolCallRecord,
  type TurnDiffSummary,
  type TurnStep,
  type TurnThinkingStep,
  type TurnToolsStep,
  type Worker,
  type WorktreeCleanupResult,
  type WorktreeInfo,
  type WorktreeStatusSummary,
} from '@tina/core';
import {
  summarizeToolInput,
  summarizeToolOutput,
  truncateRawPayload,
} from '../harness/acp-client.js';
import {
  scanLocalHarnesses,
  type HarnessScanOptions,
} from '../harness/discovery.js';
import { buildCrossEngineHandoffContext } from '../harness/handoff.js';
import type { MemoryStore } from '../storage/memory-store.js';
import { makeId, type TinaStore } from '../storage/sqlite-store.js';
import type { TranscriptStore } from '../storage/transcript-store.js';
import { sanitizeWorktreeSlug, type WorktreeManager } from '../worktree/manager.js';
import { distillItemMemory } from './memory-distiller.js';
import {
  getGitHeadSha,
  resolveRealPathSafe,
  summarizeWorktreeDiff,
} from './preview.js';
import type { DaemonEventBus } from './registry.js';

/**
 * Filters scanned harness descriptors for user-facing exposure (B1):
 * In normal production runtime, hides the internal `mock` (Simulator) harness
 * whenever at least one real CLI engine (`agy`/`dsh`/`codex`/`claude`) is
 * available, unless explicitly enabled via `TINA_ENABLE_MOCK=1` or running
 * under an automated test environment.
 */
export function filterVisibleHarnesses(
  descriptors: readonly HarnessDescriptor[],
  env: NodeJS.ProcessEnv = process.env,
): HarnessDescriptor[] {
  const rawFlag = env['TINA_ENABLE_MOCK']?.trim().toLowerCase();
  const explicitEnable = rawFlag === '1' || rawFlag === 'true';
  const explicitDisable = rawFlag === '0' || rawFlag === 'false';
  const isTestEnv =
    !explicitDisable && (Boolean(env['VITEST']) || env['NODE_ENV'] === 'test');
  const hasRealAvailable = descriptors.some((d) => d.id !== 'mock' && d.available);

  if (explicitEnable || isTestEnv || !hasRealAvailable) {
    return [...descriptors];
  }
  return descriptors.filter((d) => d.id !== 'mock');
}

type CancelKind = 'manual_stop' | 'interrupt_now' | 'system';

interface ActiveRun {
  sessionId: string;
  workerId: string;
  turnId: string;
  harnessId: HarnessId;
  externalSessionId: string | null;
  controller: AbortController;
  handle: HarnessRunHandle | null;
  cancelled: boolean;
  cancelReason?: string;
  cancelKind?: CancelKind;
  finalSteps?: TurnStep[];
  startPromise?: Promise<void>;
  stopPromise?: Promise<void>;
  completionPromise: Promise<void>;
  resolveCompletion: () => void;
}

class TurnStepRecorder {
  private readonly steps: TurnStep[] = [];
  private readonly stepStartedAtMs = new Map<string, number>();
  private readonly toolCallToStep = new Map<string, TurnToolsStep>();
  private activeStep: TurnStep | null = null;
  private stepSeq = 0;

  private closeActiveStep(
    nowMs: number,
    mode: 'completed' | 'interrupted' = 'completed',
  ): void {
    const step = this.activeStep;
    if (!step) return;
    const endedAt = new Date(nowMs).toISOString();
    const startMs = this.stepStartedAtMs.get(step.id) ?? nowMs;
    const wallMs = Math.max(0, nowMs - startMs);

    if (step.kind === 'thinking') {
      step.endedAt = endedAt;
      step.durationMs = Math.max(1, wallMs);
      step.status = mode === 'interrupted' ? 'interrupted' : 'completed';
    } else {
      for (const tc of step.toolCalls) {
        if (tc.status === 'running') {
          if (mode === 'interrupted') {
            tc.endedAt = endedAt;
            tc.status = 'interrupted';
          } else if (tc.ok === false) {
            tc.endedAt = endedAt;
            tc.status = 'error';
          } else if (tc.ok === true) {
            tc.endedAt = endedAt;
            tc.status = 'completed';
          }
        }
      }
      const hasRunning = step.toolCalls.some((tc) => tc.status === 'running');
      const hasFailure = step.toolCalls.some(
        (tc) => tc.status === 'error' || tc.ok === false,
      );
      const hasInterrupted =
        mode === 'interrupted' ||
        step.toolCalls.some((tc) => tc.status === 'interrupted');
      const maxToolMs = step.toolCalls.reduce(
        (max, tc) => Math.max(max, tc.durationMs ?? 0),
        0,
      );
      step.endedAt = endedAt;
      step.durationMs = wallMs > 0 ? wallMs : maxToolMs;
      step.status = hasInterrupted
        ? 'interrupted'
        : hasRunning
          ? 'running'
          : hasFailure
            ? 'failed'
            : 'completed';
    }

    this.activeStep = null;
  }

  onReasoningDelta(
    rawText: string,
    nowMs: number,
  ): { stepId: string; text: string } | null {
    if (!rawText) return null;

    if (this.activeStep?.kind === 'tools') {
      this.closeActiveStep(nowMs, 'completed');
    }

    if (!this.activeStep || this.activeStep.kind !== 'thinking') {
      const cleaned = rawText.replace(/^\n+/, '');
      if (cleaned.length === 0) {
        return null;
      }
      this.stepSeq += 1;
      const id = `step_${this.stepSeq}`;
      const step: TurnThinkingStep = {
        id,
        kind: 'thinking',
        content: cleaned,
        startedAt: new Date(nowMs).toISOString(),
        status: 'running',
      };
      this.steps.push(step);
      this.stepStartedAtMs.set(id, nowMs);
      this.activeStep = step;
      return { stepId: id, text: cleaned };
    }

    this.activeStep.content += rawText;
    return { stepId: this.activeStep.id, text: rawText };
  }

  onToolStart(
    input: {
      toolCallId: string;
      toolName: string;
      inputSummary?: string;
      rawInput?: unknown;
    },
    nowMs: number,
  ): string {
    if (this.activeStep?.kind === 'thinking') {
      this.closeActiveStep(nowMs, 'completed');
    }

    const existingStep = this.toolCallToStep.get(input.toolCallId);
    if (existingStep) {
      const existingCall = existingStep.toolCalls.find(
        (tc) => tc.toolCallId === input.toolCallId,
      );
      if (existingCall) {
        existingCall.toolName = input.toolName || existingCall.toolName;
        if (input.inputSummary !== undefined) {
          existingCall.inputSummary = input.inputSummary;
        }
        if (input.rawInput !== undefined) {
          existingCall.rawInput = input.rawInput;
        }
      }
      return existingStep.id;
    }

    if (!this.activeStep || this.activeStep.kind !== 'tools') {
      this.stepSeq += 1;
      const id = `step_${this.stepSeq}`;
      const step: TurnToolsStep = {
        id,
        kind: 'tools',
        toolCalls: [],
        startedAt: new Date(nowMs).toISOString(),
        status: 'running',
      };
      this.steps.push(step);
      this.stepStartedAtMs.set(id, nowMs);
      this.activeStep = step;
    }

    const record: ToolCallRecord = {
      toolCallId: input.toolCallId,
      toolName: input.toolName,
      status: 'running',
      ...(input.inputSummary !== undefined ? { inputSummary: input.inputSummary } : {}),
      ...(input.rawInput !== undefined ? { rawInput: input.rawInput } : {}),
      startedAt: new Date(nowMs).toISOString(),
    };
    this.activeStep.toolCalls.push(record);
    this.toolCallToStep.set(input.toolCallId, this.activeStep);
    return this.activeStep.id;
  }

  onToolEnd(
    input: {
      toolCallId: string;
      toolName: string;
      ok: boolean;
      outputSummary?: string;
      rawOutput?: unknown;
      durationMs?: number;
    },
    nowMs: number,
  ): string {
    const endedAt = new Date(nowMs).toISOString();
    const existingStep = this.toolCallToStep.get(input.toolCallId);
    if (existingStep) {
      const existingCall = existingStep.toolCalls.find(
        (tc) => tc.toolCallId === input.toolCallId,
      );
      if (existingCall) {
        existingCall.toolName = input.toolName || existingCall.toolName;
        existingCall.ok = input.ok;
        existingCall.status = input.ok ? 'completed' : 'error';
        if (input.outputSummary !== undefined) {
          existingCall.outputSummary = input.outputSummary;
        }
        if (input.rawOutput !== undefined) {
          existingCall.rawOutput = input.rawOutput;
        }
        if (input.durationMs !== undefined) {
          existingCall.durationMs = input.durationMs;
        }
        existingCall.endedAt = endedAt;
      }
      // If this tools step was already closed earlier, recompute its failure status/duration.
      if (existingStep.status !== 'running') {
        const hasFailure = existingStep.toolCalls.some(
          (tc) => tc.status === 'error' || tc.ok === false,
        );
        if (hasFailure && existingStep.status === 'completed') {
          existingStep.status = 'failed';
        }
      }
      return existingStep.id;
    }

    if (this.activeStep?.kind === 'thinking') {
      this.closeActiveStep(nowMs, 'completed');
    }

    if (!this.activeStep || this.activeStep.kind !== 'tools') {
      this.stepSeq += 1;
      const id = `step_${this.stepSeq}`;
      const step: TurnToolsStep = {
        id,
        kind: 'tools',
        toolCalls: [],
        startedAt: endedAt,
        status: 'running',
      };
      this.steps.push(step);
      this.stepStartedAtMs.set(id, nowMs);
      this.activeStep = step;
    }

    const record: ToolCallRecord = {
      toolCallId: input.toolCallId,
      toolName: input.toolName,
      status: input.ok ? 'completed' : 'error',
      ok: input.ok,
      ...(input.outputSummary !== undefined ? { outputSummary: input.outputSummary } : {}),
      ...(input.rawOutput !== undefined ? { rawOutput: input.rawOutput } : {}),
      ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
      startedAt: endedAt,
      endedAt,
    };
    this.activeStep.toolCalls.push(record);
    this.toolCallToStep.set(input.toolCallId, this.activeStep);
    return this.activeStep.id;
  }

  onTextDelta(nowMs: number): void {
    if (this.activeStep?.kind === 'thinking') {
      this.closeActiveStep(nowMs, 'completed');
    } else if (
      this.activeStep?.kind === 'tools' &&
      this.activeStep.toolCalls.every((tc) => tc.status !== 'running')
    ) {
      this.closeActiveStep(nowMs, 'completed');
    }
  }

  finalize(
    nowMs: number,
    options: {
      interrupted: boolean;
      aborted: boolean;
      thinkingTokens: number | null;
      thinkingDurationMs: number | null;
      turnStartedAtMs: number;
      firstNonThinkingMs: number | null;
    },
  ): TurnStep[] {
    const closeMode: 'completed' | 'interrupted' =
      options.interrupted || options.aborted ? 'interrupted' : 'completed';
    this.closeActiveStep(nowMs, closeMode);

    const endedAt = new Date(nowMs).toISOString();
    for (const step of this.steps) {
      if (step.kind === 'thinking' && step.status === 'running') {
        const startMs = this.stepStartedAtMs.get(step.id) ?? nowMs;
        step.endedAt = endedAt;
        step.durationMs = Math.max(1, nowMs - startMs);
        step.status = closeMode;
      } else if (step.kind === 'tools') {
        for (const tc of step.toolCalls) {
          if (tc.status === 'running') {
            tc.endedAt = endedAt;
            tc.status =
              closeMode === 'interrupted'
                ? 'interrupted'
                : tc.ok === false
                  ? 'error'
                  : 'completed';
          }
        }
        const hasInterrupted = step.toolCalls.some(
          (tc) => tc.status === 'interrupted',
        );
        const hasFailure = step.toolCalls.some(
          (tc) => tc.status === 'error' || tc.ok === false,
        );
        if (hasInterrupted) {
          step.endedAt = endedAt;
          step.status = 'interrupted';
        } else if (step.status === 'running') {
          step.endedAt = endedAt;
          step.status =
            closeMode === 'interrupted'
              ? 'interrupted'
              : hasFailure
                ? 'failed'
                : 'completed';
        }
      }
    }

    const thinkingSteps = this.steps.filter(
      (s): s is TurnThinkingStep => s.kind === 'thinking',
    );
    if (typeof options.thinkingTokens === 'number' && options.thinkingTokens > 0) {
      if (thinkingSteps.length === 0) {
        const tokenEndMs = options.firstNonThinkingMs ?? nowMs;
        const durationMs =
          options.thinkingDurationMs ?? Math.max(1, tokenEndMs - options.turnStartedAtMs);
        const tokenStep: TurnThinkingStep = {
          id: this.steps.length === 0 ? 'step_1' : 'step_thinking',
          kind: 'thinking',
          content: '',
          thinkingTokens: options.thinkingTokens,
          startedAt: new Date(options.turnStartedAtMs).toISOString(),
          endedAt: new Date(tokenEndMs).toISOString(),
          durationMs,
          status: closeMode,
        };
        this.steps.unshift(tokenStep);
      } else if (thinkingSteps.length === 1) {
        thinkingSteps[0]!.thinkingTokens = options.thinkingTokens;
      }
    }

    return this.steps.map((step) =>
      step.kind === 'thinking'
        ? { ...step }
        : { ...step, toolCalls: step.toolCalls.map((tc) => ({ ...tc })) },
    );
  }
}

export interface ControlPlaneDeps {
  store: TinaStore;
  transcripts: TranscriptStore;
  memory: MemoryStore;
  worktrees: WorktreeManager;
  eventBus: DaemonEventBus;
  harnesses: Map<HarnessId, HarnessAdapter>;
  scanOptions?: HarnessScanOptions;
  runtimeInfoPath?: string;
  homeRolloverMaxTurns?: number;
  homeRolloverMaxTokens?: number;
}

const VALID_ITEM_EVENT_KINDS = new Set<ItemEventKind>([
  'created',
  'dispatched',
  'progress',
  'deliverable',
  'owner_comment',
  'tina_reply',
  'approval_created',
  'approval_resolved',
  'status_changed',
]);

interface ActiveItemWake {
  wakeId: string;
  controller: AbortController;
  handle: HarnessRunHandle | null;
  tinaRepliedViaRpc: boolean;
}

/**
 * Deterministic Tina Control Plane:
 * - Zero-token hard ops (session routing, atomic stop, approvals, model switch)
 * - Cross-bot hop circuit breaker (mandatory item_id + depth & token budgets)
 * - Harness turn orchestration + cross-engine lossless handoff
 * - Item event timeline (`item_events`) & silent coordinator wake
 */
export class ControlPlane {
  private readonly activeRuns = new Map<string, ActiveRun>();
  private readonly workerToSession = new Map<string, string>();
  private readonly pendingHandoffs = new Map<string, CrossEngineHandoffContext>();
  private readonly pendingQueues = new Map<string, QueuedMessage[]>();
  private readonly startingSessions = new Set<string>();
  private readonly cancelledStartingSessions = new Set<string>();
  private readonly interruptingSessions = new Set<string>();
  private readonly itemWakeChains = new Map<string, Promise<void>>();
  private readonly activeItemWakes = new Map<string, ActiveItemWake>();
  private readonly backgroundDispatches = new Set<Promise<void>>();
  private httpUrlProvider: (() => string) | null = null;
  private disposed = false;
  private tinaMainCreateInFlight: Promise<Session> | null = null;
  private cachedHarnesses: HarnessDescriptor[] | null = null;

  constructor(private readonly deps: ControlPlaneDeps) {}

  setHttpUrlProvider(provider: () => string): void {
    this.httpUrlProvider = provider;
  }

  async stopAllActiveRuns(reason = 'daemon_shutdown'): Promise<{
    stoppedSessionIds: string[];
    stoppedWakeItemIds: string[];
  }> {
    const stoppedSessionIds = new Set<string>();
    const stoppedWakeItemIds = new Set<string>();

    // Clear all pending queued turns immediately so nothing drains while stopping.
    for (const sessionId of Array.from(this.pendingQueues.keys())) {
      this.clearSessionQueue(sessionId, true);
    }
    this.pendingQueues.clear();

    // Mark any starting sessions as cancelled so they exit before spawning.
    for (const sessionId of Array.from(this.startingSessions)) {
      this.cancelledStartingSessions.add(sessionId);
    }

    // Multiple passes ensure runs that transitioned from startingSessions -> activeRuns
    // or queued wakes that started right at the boundary are also atomically aborted.
    for (let pass = 0; pass < 3; pass++) {
      const runningSessionIds = Array.from(this.activeRuns.keys());
      const activeWakes = Array.from(this.activeItemWakes.entries());
      const wakeChains = Array.from(this.itemWakeChains.values());
      const bgDispatches = Array.from(this.backgroundDispatches.values());

      if (
        runningSessionIds.length === 0 &&
        activeWakes.length === 0 &&
        wakeChains.length === 0 &&
        bgDispatches.length === 0
      ) {
        break;
      }

      const tasks: Promise<unknown>[] = [];

      for (const sessionId of runningSessionIds) {
        stoppedSessionIds.add(sessionId);
        tasks.push(
          this.stopSession(sessionId, reason, {
            cancelKind: 'system',
            waitForCompletion: true,
          }).catch(() => undefined),
        );
      }

      for (const [itemId, wake] of activeWakes) {
        stoppedWakeItemIds.add(itemId);
        wake.controller.abort();
        if (wake.handle) {
          tasks.push(wake.handle.abort(reason).catch(() => undefined));
        }
      }

      for (const chain of wakeChains) {
        tasks.push(chain.catch(() => undefined));
      }

      for (const bg of bgDispatches) {
        tasks.push(bg.catch(() => undefined));
      }

      await Promise.allSettled(tasks);
    }

    this.activeItemWakes.clear();
    this.itemWakeChains.clear();
    this.backgroundDispatches.clear();
    this.pendingQueues.clear();
    this.startingSessions.clear();
    this.cancelledStartingSessions.clear();

    return {
      stoppedSessionIds: Array.from(stoppedSessionIds),
      stoppedWakeItemIds: Array.from(stoppedWakeItemIds),
    };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.stopAllActiveRuns('daemon_shutdown');
  }

  // ---------------------------------------------------------------------------
  // Item Event Timeline & Silent Tina Wake
  // ---------------------------------------------------------------------------

  createItem(input: {
    id?: string;
    title: string;
    summary?: string | null;
    projectId?: string | null;
    ownerBotId?: string;
    assigneeBotId?: string | null;
    parentItemId?: string | null;
    status?: ItemStatus;
    priority?: ItemPriority;
    sourceChannel?: string | null;
    sourceRef?: string | null;
  }): Item {
    const item = this.deps.store.createItem(input);
    this.deps.eventBus.publish({ type: 'item.created', item }, { itemId: item.id });

    const createdContent = item.summary?.trim()
      ? `已创建待办「${item.title}」：${item.summary.trim()}`
      : `已创建待办「${item.title}」`;
    this.addItemEvent({
      itemId: item.id,
      kind: 'created',
      authorRole: 'system',
      authorBotId: item.ownerBotId,
      content: createdContent,
      metadata: {
        status: item.status,
        priority: item.priority,
        ...(item.projectId ? { projectId: item.projectId } : {}),
        ...(item.assigneeBotId ? { assigneeBotId: item.assigneeBotId } : {}),
      },
    });

    return item;
  }

  async updateItem(input: {
    itemId: string;
    expectedVersion: number;
    title?: string;
    summary?: string | null;
    status?: ItemStatus;
    priority?: ItemPriority;
    assigneeBotId?: string | null;
  }): Promise<Item> {
    const before = this.deps.store.getItem(input.itemId);
    const item = this.deps.store.updateItem(input);
    this.deps.eventBus.publish({ type: 'item.updated', item }, { itemId: item.id });

    if (before && before.status !== item.status) {
      this.addItemEvent({
        itemId: item.id,
        kind: 'status_changed',
        authorRole: 'system',
        content: `状态变更：${formatItemStatusLabel(before.status)} → ${formatItemStatusLabel(item.status)}`,
        metadata: {
          fromStatus: before.status,
          toStatus: item.status,
        },
      });
    }

    if (before && before.status !== 'done' && item.status === 'done') {
      await this.closeItem({ itemId: item.id, status: 'done' });
    }

    return this.deps.store.getItem(item.id) ?? item;
  }

  getItemEvents(itemId: string): {
    item: Item;
    events: ItemEvent[];
    approvals: Approval[];
  } {
    const item = this.deps.store.getItem(itemId);
    if (!item) {
      throw new TinaError('NOT_FOUND', `Item not found: ${itemId}`);
    }
    const events = this.deps.store.listItemEvents(item.id);
    const approvals = this.deps.store.listApprovals({ itemId: item.id });
    return { item, events, approvals };
  }

  addItemEvent(input: {
    itemId: string;
    kind: ItemEventKind;
    content: string;
    authorRole?: ItemEventAuthorRole;
    authorBotId?: string | null;
    linkedSessionId?: string | null;
    metadata?: Record<string, unknown> | null;
  }): ItemEvent {
    if (!input.itemId?.trim()) {
      throw new TinaError('VALIDATION_ERROR', 'itemId is required');
    }
    if (!VALID_ITEM_EVENT_KINDS.has(input.kind)) {
      throw new TinaError('VALIDATION_ERROR', `Invalid item event kind: ${String(input.kind)}`);
    }
    const trimmedContent = typeof input.content === 'string' ? input.content.trim() : '';
    if (!trimmedContent) {
      throw new TinaError('VALIDATION_ERROR', 'Item event content cannot be empty');
    }

    const existingItem = this.deps.store.getItem(input.itemId);
    if (!existingItem) {
      throw new TinaError('NOT_FOUND', `Item not found: ${input.itemId}`);
    }

    const resolvedLinkedSessionId =
      input.linkedSessionId && this.deps.store.getSession(input.linkedSessionId)
        ? input.linkedSessionId
        : null;

    // Idempotency & post-done ordering guard for `dispatched` events:
    // 1. Same itemId + linkedSessionId returns the existing dispatched event without duplicating or rebroadcasting.
    // 2. When Item is already `done` (not reopened), never append a ghost dispatched event after completion.
    if (input.kind === 'dispatched') {
      const existingEvents = this.deps.store.listItemEvents(existingItem.id);
      if (resolvedLinkedSessionId) {
        const duplicate = existingEvents.find(
          (ev) =>
            ev.kind === 'dispatched' &&
            ev.linkedSessionId === resolvedLinkedSessionId,
        );
        if (duplicate) {
          return duplicate;
        }
      }
      if (existingItem.status === 'done') {
        const existingDispatched = [...existingEvents]
          .reverse()
          .find((ev) => ev.kind === 'dispatched');
        if (existingDispatched) {
          return existingDispatched;
        }
        throw new TinaError(
          'CONFLICT',
          `Cannot append dispatched event to completed item ${existingItem.id}; reopen the item first`,
        );
      }
    }

    // Idempotency guard for `deliverable` events carrying a workerId.
    if (input.kind === 'deliverable') {
      const workerId =
        typeof input.metadata?.['workerId'] === 'string'
          ? input.metadata['workerId'].trim()
          : '';
      if (workerId) {
        const existingEvents = this.deps.store.listItemEvents(existingItem.id);
        const duplicate = existingEvents.find(
          (ev) =>
            ev.kind === 'deliverable' &&
            ev.metadata?.['workerId'] === workerId,
        );
        if (duplicate) {
          return duplicate;
        }
      }
    }

    const authorRole: ItemEventAuthorRole =
      input.authorRole ??
      inferItemEventAuthorRole(input.kind, input.authorBotId ?? null);

    const event = this.deps.store.createItemEvent({
      itemId: input.itemId,
      kind: input.kind,
      authorRole,
      authorBotId: input.authorBotId ?? null,
      linkedSessionId: resolvedLinkedSessionId,
      content: trimmedContent,
      metadata: input.metadata ?? null,
    });

    if (input.kind === 'tina_reply') {
      const activeWake = this.activeItemWakes.get(input.itemId);
      if (activeWake) {
        activeWake.tinaRepliedViaRpc = true;
      }
    }

    this.deps.eventBus.publish(
      {
        type: 'item.event_created',
        itemId: event.itemId,
        event,
      },
      {
        itemId: event.itemId,
        ...(event.authorBotId ? { botId: event.authorBotId } : {}),
        ...(event.linkedSessionId ? { sessionId: event.linkedSessionId } : {}),
      },
    );

    return event;
  }

  async commentOnItem(input: {
    itemId: string;
    content: string;
    attachments?: Array<{ path: string; mimeType?: string }>;
  }): Promise<{
    item: Item;
    event: ItemEvent;
    wakeTriggered: boolean;
  }> {
    const item = this.deps.store.getItem(input.itemId);
    if (!item) {
      throw new TinaError('NOT_FOUND', `Item not found: ${input.itemId}`);
    }
    const trimmed = typeof input.content === 'string' ? input.content.trim() : '';
    if (!trimmed) {
      throw new TinaError('VALIDATION_ERROR', 'Comment content cannot be empty');
    }
    await this.validateAttachments(input.attachments);

    const metadata =
      input.attachments && input.attachments.length > 0
        ? { attachments: input.attachments }
        : null;

    const event = this.addItemEvent({
      itemId: item.id,
      kind: 'owner_comment',
      authorRole: 'owner',
      authorBotId: null,
      linkedSessionId: null,
      content: trimmed,
      metadata,
    });

    this.enqueueSilentTinaWakeForItem({
      itemId: item.id,
      trigger: 'owner_comment',
      ownerComment: trimmed,
      attachments: input.attachments,
    });

    return {
      item,
      event,
      wakeTriggered: true,
    };
  }

  private publishTinaWakeStatus(
    itemId: string,
    status: ItemTinaWakeStatus,
    error?: string,
  ): void {
    this.deps.eventBus.publish(
      {
        type: 'item.tina_wake_status',
        itemId,
        status,
        ...(error ? { error } : {}),
      },
      { itemId, botId: TINA_SYSTEM_BOT_ID },
    );
  }

  private enqueueSilentTinaWakeForItem(input: {
    itemId: string;
    trigger: 'owner_comment' | 'approval_resolved' | 'specialist_completed';
    ownerComment?: string;
    attachments?: Array<{ path: string; mimeType?: string }>;
    approval?: Approval;
    chosenLabel?: string;
    specialistBotId?: string;
    specialistBotName?: string;
    specialistSessionId?: string;
    specialistWorkerId?: string;
    deliverableSummary?: string;
  }): void {
    if (this.disposed) return;

    const prev = this.itemWakeChains.get(input.itemId) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(() => this.runSilentTinaWakeForItem(input))
      .catch(() => undefined);

    this.itemWakeChains.set(input.itemId, next);
    void next.finally(() => {
      if (this.itemWakeChains.get(input.itemId) === next) {
        this.itemWakeChains.delete(input.itemId);
      }
    });
  }

  private async runSilentTinaWakeForItem(input: {
    itemId: string;
    trigger: 'owner_comment' | 'approval_resolved' | 'specialist_completed';
    ownerComment?: string;
    attachments?: Array<{ path: string; mimeType?: string }>;
    approval?: Approval;
    chosenLabel?: string;
    specialistBotId?: string;
    specialistBotName?: string;
    specialistSessionId?: string;
    specialistWorkerId?: string;
    deliverableSummary?: string;
  }): Promise<void> {
    if (this.disposed) return;

    const item = this.safeGetItem(input.itemId);
    const tinaBot = this.safeGetBot(TINA_SYSTEM_BOT_ID);
    if (!item || !tinaBot) return;

    const wakeId = makeId('wake');
    const controller = new AbortController();
    const wakeState: ActiveItemWake = {
      wakeId,
      controller,
      handle: null,
      tinaRepliedViaRpc: false,
    };
    this.activeItemWakes.set(item.id, wakeState);
    this.publishTinaWakeStatus(item.id, 'running');

    try {
      const resolved = await this.resolveEffectiveHarnessAndModel({
        botDefaultHarnessId: tinaBot.defaultHarnessId,
        botDefaultModelId: tinaBot.defaultModelId,
      });
      if (this.disposed) return;

      const adapter = this.deps.harnesses.get(resolved.harnessId);
      if (!adapter) {
        throw new TinaError(
          'HARNESS_UNAVAILABLE',
          `No HarnessAdapter registered for "${resolved.harnessId}"`,
        );
      }

      const project = item.projectId ? this.deps.store.getProject(item.projectId) : null;
      const cwd = project?.rootPath ?? process.cwd();
      const recentEvents = this.deps.store.listItemEvents(item.id).slice(-20);
      const linkedSessions = this.deps.store
        .listSessions({ itemId: item.id, includeArchived: false })
        .filter((s) => s.botId !== TINA_SYSTEM_BOT_ID);
      const allBots = this.deps.store.listBots();
      const botNameById = new Map(allBots.map((b) => [b.id, b.name]));

      const memoryBundle = await this.deps.memory.loadBundle({
        botSlug: tinaBot.slug,
        ...(project ? { projectId: project.id, projectRoot: project.rootPath } : {}),
      });
      if (this.disposed) return;

      const storedGuardrails = this.deps.store.getStoredGuardrailOverrides();
      const effectiveBotForPrompt = {
        ...tinaBot,
        maxHops: storedGuardrails.maxHops ?? tinaBot.maxHops,
        tokenBudget: storedGuardrails.tokenBudget ?? tinaBot.tokenBudget,
      };

      const systemPrompt = buildTinaSystemPrompt({
        bot: effectiveBotForPrompt,
        project,
        item,
        memory: memoryBundle,
        availableSpecialists: allBots.filter((b) => !b.isSystem),
        controlPlane: {
          httpUrl: this.httpUrlProvider?.() ?? null,
          runtimeInfoPath: this.deps.runtimeInfoPath ?? null,
        },
      });

      const wakePrompt = buildSilentItemWakePrompt({
        item,
        project,
        recentEvents,
        linkedSessions,
        botNameById,
        trigger: input.trigger,
        ownerComment: input.ownerComment,
        attachments: input.attachments,
        approval: input.approval,
        chosenLabel: input.chosenLabel,
        specialistBotId: input.specialistBotId,
        specialistBotName: input.specialistBotName,
        specialistSessionId: input.specialistSessionId,
        specialistWorkerId: input.specialistWorkerId,
        deliverableSummary: input.deliverableSummary,
      });

      const runHandle = await adapter.run({
        sessionId: `item_wake_${item.id}_${wakeId}`,
        turnId: makeId('wturn'),
        botId: TINA_SYSTEM_BOT_ID,
        itemId: item.id,
        prompt: wakePrompt,
        systemPrompt,
        modelId: resolved.modelId,
        thinkingLevel: tinaBot.defaultThinkingLevel ?? 'medium',
        cwd,
        externalSessionId: null,
        memory: memoryBundle,
        signal: controller.signal,
      });
      wakeState.handle = runHandle;

      if (this.disposed || controller.signal.aborted) {
        await runHandle.abort('daemon_shutdown').catch(() => undefined);
        return;
      }

      let fullText = '';
      let errorMessage: string | null = null;
      for await (const ev of runHandle.events) {
        if (this.disposed || controller.signal.aborted) break;
        if (ev.type === 'text_delta') {
          fullText += ev.text;
        } else if (ev.type === 'turn_completed' && ev.finalText && !fullText) {
          fullText = ev.finalText;
        } else if (ev.type === 'error') {
          errorMessage = ev.message;
        }
      }

      if (this.disposed || controller.signal.aborted) return;

      if (!this.safeGetItem(item.id)) {
        this.publishTinaWakeStatus(item.id, 'idle');
        return;
      }

      if (errorMessage) {
        if (!wakeState.tinaRepliedViaRpc) {
          const errorPrefix =
            input.trigger === 'specialist_completed'
              ? '验收子 Bot 交付结果时遇到错误：'
              : '处理本次指令时遇到错误：';
          this.addItemEvent({
            itemId: item.id,
            kind: 'tina_reply',
            authorRole: 'tina',
            authorBotId: TINA_SYSTEM_BOT_ID,
            content: `${errorPrefix}${errorMessage}`,
            metadata: {
              trigger: input.trigger,
              wakeId,
              error: true,
              ...(input.specialistSessionId
                ? { specialistSessionId: input.specialistSessionId }
                : {}),
              ...(input.specialistWorkerId
                ? { specialistWorkerId: input.specialistWorkerId }
                : {}),
            },
          });
        }
        this.publishTinaWakeStatus(item.id, 'error', errorMessage);
        return;
      }

      if (!wakeState.tinaRepliedViaRpc) {
        const replyText =
          fullText.trim() ||
          (input.trigger === 'specialist_completed'
            ? `已收到 ${input.specialistBotName ?? '子 Bot'} 的交付结果并完成验收跟进。`
            : '已收到你的批示，我会继续跟进该待办并在右侧更新进展。');
        this.addItemEvent({
          itemId: item.id,
          kind: 'tina_reply',
          authorRole: 'tina',
          authorBotId: TINA_SYSTEM_BOT_ID,
          content: replyText,
          metadata: {
            trigger: input.trigger,
            wakeId,
            ...(input.specialistSessionId
              ? { specialistSessionId: input.specialistSessionId }
              : {}),
            ...(input.specialistWorkerId
              ? { specialistWorkerId: input.specialistWorkerId }
              : {}),
          },
        });
      }

      this.publishTinaWakeStatus(item.id, 'idle');
    } catch (err) {
      if (this.disposed || controller.signal.aborted) return;
      const errMsg = err instanceof Error ? err.message : String(err);
      if (this.safeGetItem(item.id) && !wakeState.tinaRepliedViaRpc) {
        try {
          this.addItemEvent({
            itemId: item.id,
            kind: 'tina_reply',
            authorRole: 'tina',
            authorBotId: TINA_SYSTEM_BOT_ID,
            content: `处理本次指令时遇到错误：${errMsg}`,
            metadata: {
              trigger: input.trigger,
              wakeId,
              error: true,
            },
          });
        } catch {
          // Ignore write failures during shutdown races.
        }
      }
      this.publishTinaWakeStatus(item.id, 'error', errMsg);
    } finally {
      if (this.activeItemWakes.get(item.id) === wakeState) {
        this.activeItemWakes.delete(item.id);
      }
    }
  }

  private safeGetItem(itemId: string): Item | null {
    if (this.disposed) return null;
    try {
      return this.deps.store.getItem(itemId);
    } catch {
      return null;
    }
  }

  private safeGetBot(botId: string) {
    if (this.disposed) return null;
    try {
      return this.deps.store.getBot(botId);
    } catch {
      return null;
    }
  }

  private publishSessionCreated(session: Session): void {
    this.deps.eventBus.publish(
      { type: 'session.created', session },
      {
        sessionId: session.id,
        itemId: session.itemId ?? undefined,
        botId: session.botId,
      },
    );
  }

  private publishSessionUpdated(session: Session): void {
    this.deps.eventBus.publish(
      { type: 'session.updated', session },
      {
        sessionId: session.id,
        itemId: session.itemId ?? undefined,
        botId: session.botId,
      },
    );
  }

  private publishSessionDeleted(
    sessionId: string,
    meta?: { botId?: string; itemId?: string | null },
  ): void {
    this.deps.eventBus.publish(
      {
        type: 'session.deleted',
        sessionId,
        ...(meta?.botId ? { botId: meta.botId } : {}),
        ...(meta?.itemId !== undefined ? { itemId: meta.itemId } : {}),
      },
      {
        sessionId,
        itemId: meta?.itemId ?? undefined,
        botId: meta?.botId,
      },
    );
  }

  hasHarness(harnessId: HarnessId): boolean {
    return this.deps.harnesses.has(harnessId);
  }

  resolveDefaultHarnessId(): HarnessId {
    if (this.deps.harnesses.has('mock')) {
      return 'mock';
    }
    const first = this.deps.harnesses.keys().next().value;
    return (first ?? 'mock') as HarnessId;
  }

  private async probeRegisteredHarnesses(): Promise<HarnessDescriptor[]> {
    if (this.cachedHarnesses) {
      return this.cachedHarnesses;
    }
    const results = await Promise.all(
      Array.from(this.deps.harnesses.values()).map((adapter) => adapter.probe()),
    );
    this.cachedHarnesses = results;
    return results;
  }

  /**
   * Resolves a valid, available harness and model for a new or updated session,
   * automatically falling back to an installed local harness and one of its
   * probed models when the bot's configured defaults are unavailable or empty.
   */
  private async resolveEffectiveHarnessAndModel(input: {
    requestedHarnessId?: HarnessId | null;
    requestedModelId?: string | null;
    botDefaultHarnessId?: HarnessId | null;
    botDefaultModelId?: string | null;
  }): Promise<{ harnessId: HarnessId; modelId: string }> {
    const explicitModel = input.requestedModelId?.trim();

    // Fast path: caller explicitly specified a registered harness and model.
    if (
      input.requestedHarnessId &&
      this.deps.harnesses.has(input.requestedHarnessId) &&
      explicitModel
    ) {
      return { harnessId: input.requestedHarnessId, modelId: explicitModel };
    }

    // Fast path: caller explicitly requested a single registered harness without a model.
    if (input.requestedHarnessId && this.deps.harnesses.has(input.requestedHarnessId)) {
      const cached = this.cachedHarnesses?.find(
        (d) => d.id === input.requestedHarnessId,
      );
      const desc =
        cached ?? (await this.deps.harnesses.get(input.requestedHarnessId)!.probe());
      const models = desc.models ?? [];
      const inheritedModel =
        input.requestedHarnessId === input.botDefaultHarnessId
          ? input.botDefaultModelId?.trim()
          : undefined;
      if (
        inheritedModel &&
        (models.length === 0 ||
          models.some(
            (m) =>
              m.id === inheritedModel ||
              m.baseModelId === inheritedModel ||
              m.efforts?.some((e) => e.resolvedModelId === inheritedModel),
          ))
      ) {
        return { harnessId: input.requestedHarnessId, modelId: inheritedModel };
      }
      return {
        harnessId: input.requestedHarnessId,
        modelId: models[0]?.id ?? 'default',
      };
    }

    const descriptors = await this.probeRegisteredHarnesses();
    const byId = new Map<HarnessId, HarnessDescriptor>(
      descriptors.map((d) => [d.id, d]),
    );

    const isUsable = (id: HarnessId | null | undefined): id is HarnessId => {
      if (!id || !this.deps.harnesses.has(id)) return false;
      const desc = byId.get(id);
      return desc ? desc.available : id === 'mock';
    };

    let harnessId: HarnessId;
    if (isUsable(input.botDefaultHarnessId)) {
      harnessId = input.botDefaultHarnessId;
    } else {
      const firstRealAvailable = descriptors.find(
        (d) => d.available && d.id !== 'mock' && this.deps.harnesses.has(d.id),
      );
      harnessId = firstRealAvailable?.id ?? this.resolveDefaultHarnessId();
    }

    const desc = byId.get(harnessId);
    const models = desc?.models ?? [];

    if (explicitModel) {
      return { harnessId, modelId: explicitModel };
    }

    const inheritedModel =
      harnessId === input.botDefaultHarnessId
        ? input.botDefaultModelId?.trim()
        : undefined;
    if (
      inheritedModel &&
      (models.length === 0 ||
        models.some(
          (m) =>
            m.id === inheritedModel ||
            m.baseModelId === inheritedModel ||
            m.efforts?.some((e) => e.resolvedModelId === inheritedModel),
        ))
    ) {
      return { harnessId, modelId: inheritedModel };
    }

    return {
      harnessId,
      modelId: models[0]?.id ?? 'default',
    };
  }

  // ---------------------------------------------------------------------------
  // Deterministic Session Management, Dispatch & Main <-> Item Sync
  // ---------------------------------------------------------------------------

  private async validateAttachments(
    attachments?: Array<{ path: string; mimeType?: string }>,
  ): Promise<void> {
    if (!attachments || attachments.length === 0) return;

    const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
    const home = os.homedir();
    const forbiddenRoots = [
      path.join(home, '.ssh'),
      path.join(home, '.gnupg'),
      path.join(home, '.aws'),
      path.join(home, '.kube'),
      path.join(home, '.tina', 'state'),
      path.join(home, '.tina', 'run'),
      ...(process.platform !== 'win32'
        ? ['/etc', '/private/etc', '/proc', '/sys']
        : []),
    ];

    for (const att of attachments) {
      const rawPath = typeof att?.path === 'string' ? att.path.trim() : '';
      if (!rawPath || rawPath.includes('\0') || !path.isAbsolute(rawPath)) {
        throw new TinaError(
          'VALIDATION_ERROR',
          `Invalid attachment path (must be an existing absolute file path): ${att?.path ?? ''}`,
        );
      }

      const realTarget = await resolveRealPathSafe(rawPath);
      for (const forbidden of forbiddenRoots) {
        const realForbidden = await resolveRealPathSafe(forbidden);
        const rel = path.relative(realForbidden, realTarget);
        if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
          throw new TinaError(
            'FORBIDDEN',
            `Attachment path points to a restricted location: ${rawPath}`,
          );
        }
      }

      let stat;
      try {
        stat = await fs.stat(realTarget);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new TinaError(
            'VALIDATION_ERROR',
            `Attachment file does not exist: ${rawPath}`,
          );
        }
        throw new TinaError(
          'VALIDATION_ERROR',
          `Unable to inspect attachment file: ${rawPath}`,
        );
      }

      if (!stat.isFile()) {
        throw new TinaError(
          'VALIDATION_ERROR',
          `Attachment path is not a regular file: ${rawPath}`,
        );
      }

      if (stat.size > MAX_ATTACHMENT_BYTES) {
        throw new TinaError(
          'VALIDATION_ERROR',
          `Attachment file exceeds 20 MB limit (${stat.size} bytes): ${path.basename(rawPath)}`,
        );
      }

      try {
        await fs.access(realTarget, fsConstants.R_OK);
      } catch {
        throw new TinaError(
          'VALIDATION_ERROR',
          `Attachment file is not readable: ${rawPath}`,
        );
      }
    }
  }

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
    repoPath?: string | null;
    baseRef?: string | null;
    createWorktree?: boolean;
    worktreeSlug?: string;
  }): Promise<Session> {
    const resolvedKind: SessionKind =
      input.kind ?? (input.itemId ? 'item_primary' : 'bot_main');
    const isTinaDefaultMain =
      input.botId === TINA_SYSTEM_BOT_ID &&
      resolvedKind === 'bot_main' &&
      !input.itemId &&
      input.title === 'Tina · Main';

    if (isTinaDefaultMain) {
      if (this.tinaMainCreateInFlight) {
        return this.tinaMainCreateInFlight;
      }
      const existingMain = this.deps.store
        .listSessions({
          botId: TINA_SYSTEM_BOT_ID,
          kind: 'bot_main',
          includeArchived: false,
        })
        .find((s) => s.status !== 'archived' && s.title === 'Tina · Main');
      if (existingMain) {
        return existingMain;
      }
      const pending = this.createSessionInternal(input, resolvedKind).finally(() => {
        if (this.tinaMainCreateInFlight === pending) {
          this.tinaMainCreateInFlight = null;
        }
      });
      this.tinaMainCreateInFlight = pending;
      return pending;
    }

    return this.createSessionInternal(input, resolvedKind);
  }

  private async createSessionInternal(
    input: {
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
      repoPath?: string | null;
      baseRef?: string | null;
      createWorktree?: boolean;
      worktreeSlug?: string;
    },
    resolvedKind: SessionKind,
  ): Promise<Session> {
    const bot = this.deps.store.getBot(input.botId);
    if (!bot) {
      throw new TinaError('NOT_FOUND', `Bot not found: ${input.botId}`);
    }

    const item = input.itemId ? this.deps.store.getItem(input.itemId) : null;
    const resolvedProjectId = input.projectId ?? item?.projectId ?? null;

    const resolved = await this.resolveEffectiveHarnessAndModel({
      requestedHarnessId: input.harnessId,
      requestedModelId: input.modelId,
      botDefaultHarnessId: bot.defaultHarnessId,
      botDefaultModelId: bot.defaultModelId,
    });

    let session = this.deps.store.createSession({
      botId: bot.id,
      itemId: input.itemId ?? null,
      projectId: resolvedProjectId,
      kind: resolvedKind,
      title: input.title ?? `${bot.name} · New chat`,
      harnessId: resolved.harnessId,
      modelId: resolved.modelId,
      thinkingLevel: input.thinkingLevel ?? bot.defaultThinkingLevel ?? 'medium',
      worktreePath: input.worktreePath ?? null,
      branchName: input.branchName ?? null,
      repoPath: input.repoPath ?? null,
      baseRef: input.baseRef ?? null,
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

    this.publishSessionCreated(session);

    if (input.createWorktree && !session.worktreePath) {
      const createdWt = await this.createWorktree({
        repoPath: input.repoPath ?? undefined,
        projectId: resolvedProjectId ?? undefined,
        itemId: session.itemId,
        sessionId: session.id,
        slug: input.worktreeSlug ?? item?.title ?? bot.slug,
        baseRef: input.baseRef ?? undefined,
      });
      if (createdWt.session) {
        session = createdWt.session;
      }
    }

    return session;
  }

  /**
   * Sends a message on an existing session.
   * - When idle, executes immediately.
   * - When running and `deliveryMode` is `'queue'` (default), appends to the session's
   *   FIFO pending queue and returns immediately without blocking the HTTP RPC.
   * - When running and `deliveryMode` is `'interrupt'`, atomically interrupts the active
   *   turn (preserving partial output/reasoning/tools in JSONL with `interrupted: true`)
   *   and immediately launches this message on the same session.
   *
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
    deliveryMode?: DeliveryMode;
  }): Promise<{
    session: Session;
    turn?: SessionTurnResult;
    queued?: boolean;
    queueItem?: QueuedMessage;
    queueLength?: number;
    steered?: boolean;
    syncedItemId?: string | null;
    syncedSessionId?: string | null;
    rollover?: SessionRolloverResult | null;
  }> {
    return this.sendMessageInternal(input);
  }

  private async sendMessageInternal(input: {
    sessionId: string;
    prompt: string;
    linkedItemId?: string | null;
    attachments?: Array<{ path: string; mimeType?: string }>;
    harnessId?: HarnessId;
    modelId?: string;
    thinkingLevel?: ThinkingLevel;
    cwd?: string;
    execute?: boolean;
    deliveryMode?: DeliveryMode;
    source?: 'send' | 'dispatch';
    skipAttachmentValidation?: boolean;
  }): Promise<{
    session: Session;
    turn?: SessionTurnResult;
    queued?: boolean;
    queueItem?: QueuedMessage;
    queueLength?: number;
    steered?: boolean;
    syncedItemId?: string | null;
    syncedSessionId?: string | null;
    rollover?: SessionRolloverResult | null;
  }> {
    if (this.disposed) {
      throw new TinaError('CONFLICT', 'Daemon is shutting down');
    }
    let session = this.deps.store.getSession(input.sessionId);
    if (!session) {
      throw new TinaError('NOT_FOUND', `Session not found: ${input.sessionId}`);
    }
    if (session.status === 'archived') {
      throw new TinaError(
        'CONFLICT',
        `Session ${session.id} is archived and read-only; start a new session instead`,
      );
    }
    if (!input.prompt || !input.prompt.trim()) {
      throw new TinaError('VALIDATION_ERROR', 'Message prompt cannot be empty');
    }
    if (!input.skipAttachmentValidation) {
      await this.validateAttachments(input.attachments);
    }

    const resolvedLinkedItemId = this.resolveLinkedItemId(
      session,
      input.prompt,
      input.linkedItemId,
    );

    if (input.execute === false) {
      session = await this.applyTurnOverridesIfNeeded(session, {
        harnessId: input.harnessId,
        modelId: input.modelId,
        thinkingLevel: input.thinkingLevel,
      });
      return { session, syncedItemId: resolvedLinkedItemId, syncedSessionId: null, rollover: null };
    }

    const deliveryMode: DeliveryMode = input.deliveryMode ?? 'queue';

    if (this.isSessionBusy(session.id)) {
      if (deliveryMode === 'queue') {
        const queueItem: QueuedMessage = {
          queueId: makeId('q'),
          sessionId: session.id,
          content: input.prompt,
          ...(input.attachments && input.attachments.length > 0
            ? { attachments: input.attachments }
            : {}),
          ...(input.modelId ? { modelOverride: input.modelId } : {}),
          ...(input.thinkingLevel ? { effortOverride: input.thinkingLevel } : {}),
          ...(input.harnessId ? { harnessOverride: input.harnessId } : {}),
          ...(resolvedLinkedItemId !== null ? { linkedItemId: resolvedLinkedItemId } : {}),
          ...(input.cwd ? { cwd: input.cwd } : {}),
          createdAt: new Date().toISOString(),
        };
        const queue = this.pendingQueues.get(session.id) ?? [];
        queue.push(queueItem);
        this.pendingQueues.set(session.id, queue);
        this.publishQueueUpdated(session.id);

        return {
          session,
          queued: true,
          queueItem,
          queueLength: queue.length,
          syncedItemId: resolvedLinkedItemId,
          syncedSessionId: null,
          rollover: null,
        };
      }

      // deliveryMode === 'interrupt'
      const steered = await this.tryNativeSteer(session, {
        prompt: input.prompt,
        attachments: input.attachments,
      });
      if (steered) {
        return {
          session: this.deps.store.getSession(session.id) ?? session,
          steered: true,
          syncedItemId: resolvedLinkedItemId,
          syncedSessionId: null,
          rollover: null,
        };
      }

      this.interruptingSessions.add(session.id);
      try {
        if (this.activeRuns.has(session.id)) {
          await this.stopSession(session.id, 'queue_interrupt', {
            cancelKind: 'interrupt_now',
            waitForCompletion: true,
          });
        }
        this.startingSessions.add(session.id);
      } finally {
        this.interruptingSessions.delete(session.id);
      }

      return this.executeMessageOnReservedSlot({
        sessionId: session.id,
        prompt: input.prompt,
        linkedItemId: resolvedLinkedItemId,
        attachments: input.attachments,
        harnessId: input.harnessId,
        modelId: input.modelId,
        thinkingLevel: input.thinkingLevel,
        cwd: input.cwd,
        source: input.source,
        skipAttachmentValidation: true,
      });
    }

    // Reserve session slot synchronously before any async I/O to eliminate concurrent send races.
    this.startingSessions.add(session.id);
    return this.executeMessageOnReservedSlot({
      sessionId: session.id,
      prompt: input.prompt,
      linkedItemId: resolvedLinkedItemId,
      attachments: input.attachments,
      harnessId: input.harnessId,
      modelId: input.modelId,
      thinkingLevel: input.thinkingLevel,
      cwd: input.cwd,
      source: input.source,
      skipAttachmentValidation: true,
    });
  }

  private async applyTurnOverridesIfNeeded(
    session: Session,
    overrides: {
      harnessId?: HarnessId;
      modelId?: string;
      thinkingLevel?: ThinkingLevel;
    },
  ): Promise<Session> {
    if (
      (overrides.harnessId && overrides.harnessId !== session.harnessId) ||
      (overrides.modelId && overrides.modelId !== session.modelId) ||
      (overrides.thinkingLevel && overrides.thinkingLevel !== session.thinkingLevel)
    ) {
      const harnessChanged = Boolean(
        overrides.harnessId && overrides.harnessId !== session.harnessId,
      );
      let nextModelId = overrides.modelId ?? session.modelId;
      if (harnessChanged && !overrides.modelId && overrides.harnessId) {
        const resolved = await this.resolveEffectiveHarnessAndModel({
          requestedHarnessId: overrides.harnessId,
        });
        nextModelId = resolved.modelId;
      }
      const updated = this.deps.store.updateSession({
        sessionId: session.id,
        harnessId: overrides.harnessId ?? session.harnessId,
        modelId: nextModelId,
        thinkingLevel: overrides.thinkingLevel ?? session.thinkingLevel,
        ...(harnessChanged ? { externalSessionId: null } : {}),
      });
      this.publishSessionUpdated(updated);
      return updated;
    }
    return session;
  }

  private async executeMessageOnReservedSlot(input: {
    sessionId: string;
    prompt: string;
    linkedItemId?: string | null;
    attachments?: Array<{ path: string; mimeType?: string }>;
    harnessId?: HarnessId;
    modelId?: string;
    thinkingLevel?: ThinkingLevel;
    cwd?: string;
    source?: 'send' | 'dispatch';
    skipAttachmentValidation?: boolean;
    onRegistered?: (info: { workerId: string; session: Session }) => void;
  }): Promise<{
    session: Session;
    turn?: SessionTurnResult;
    syncedItemId?: string | null;
    syncedSessionId?: string | null;
    rollover?: SessionRolloverResult | null;
  }> {
    let turn: SessionTurnResult;
    let session: Session;
    let registeredWorkerId: string | null = null;
    let activeSessionSnapshot: Session | null = null;
    const resolvedLinkedItemId = input.linkedItemId ?? null;
    const source = input.source ?? 'send';

    try {
      const latest = this.deps.store.getSession(input.sessionId);
      if (!latest || latest.status === 'archived') {
        throw new TinaError(
          latest ? 'CONFLICT' : 'NOT_FOUND',
          latest
            ? `Session ${latest.id} is archived and read-only`
            : `Session not found: ${input.sessionId}`,
        );
      }
      if (this.disposed || this.cancelledStartingSessions.has(input.sessionId)) {
        this.cancelledStartingSessions.delete(input.sessionId);
        return {
          session: latest,
          syncedItemId: resolvedLinkedItemId,
          syncedSessionId: null,
          rollover: null,
        };
      }

      session = await this.applyTurnOverridesIfNeeded(latest, {
        harnessId: input.harnessId,
        modelId: input.modelId,
        thinkingLevel: input.thinkingLevel,
      });
      activeSessionSnapshot = session;

      if (this.disposed || this.cancelledStartingSessions.has(input.sessionId)) {
        this.cancelledStartingSessions.delete(input.sessionId);
        return {
          session,
          syncedItemId: resolvedLinkedItemId,
          syncedSessionId: null,
          rollover: null,
        };
      }

      // executeTurn synchronously registers activeRuns before its first await,
      // so we release startingSessions inside executeTurn right after activeRuns.set().
      turn = await this.executeTurn({
        session,
        prompt: input.prompt,
        attachments: input.attachments,
        cwd: input.cwd,
        skipAttachmentValidation: input.skipAttachmentValidation,
        onRegistered: (info) => {
          registeredWorkerId = info.workerId;
          activeSessionSnapshot = info.session;
          input.onRegistered?.(info);
        },
      });
    } catch (err) {
      if (
        !this.disposed &&
        activeSessionSnapshot &&
        activeSessionSnapshot.itemId &&
        activeSessionSnapshot.botId !== TINA_SYSTEM_BOT_ID
      ) {
        this.recordSpecialistTurnError({
          session: activeSessionSnapshot,
          workerId: registeredWorkerId,
          error: err,
        });
      }
      throw err;
    } finally {
      this.startingSessions.delete(input.sessionId);
      this.cancelledStartingSessions.delete(input.sessionId);
    }

    if (
      !this.disposed &&
      !turn.aborted &&
      session.itemId &&
      session.botId !== TINA_SYSTEM_BOT_ID
    ) {
      this.handleSpecialistTurnCompleted({
        session,
        turn,
        source,
      });
    }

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
        thinkingTokens: turn.thinkingTokens ?? null,
        thinkingDurationMs: turn.thinkingDurationMs ?? null,
        steps: turn.steps,
        toolCalls: turn.toolCalls,
        aborted: turn.aborted,
        interrupted: turn.interrupted,
        commitSha: turn.commitSha ?? null,
        diffSummary: turn.diffSummary ?? null,
      });
    }

    const hasPendingQueued = this.getQueueSnapshot(session.id).length > 0;
    const rollover: SessionRolloverResult | null = null;

    // Auto-consume FIFO queue ONLY after a normal completion (never after manual stop, shutdown, or interrupt-now).
    if (
      !this.disposed &&
      !turn.aborted &&
      !this.interruptingSessions.has(session.id) &&
      hasPendingQueued
    ) {
      this.scheduleNextQueuedTurn(session.id);
    }

    const refreshed = this.deps.store.getSession(session.id) ?? session;
    return {
      session: refreshed,
      turn,
      syncedItemId: syncedSessionId ? resolvedLinkedItemId : null,
      syncedSessionId,
      rollover,
    };
  }

  private handleSpecialistTurnCompleted(input: {
    session: Session;
    turn: SessionTurnResult;
    source: 'send' | 'dispatch';
  }): void {
    const { session, turn, source } = input;
    if (this.disposed || turn.aborted || !session.itemId) return;
    if (session.botId === TINA_SYSTEM_BOT_ID) return;

    const item = this.safeGetItem(session.itemId);
    if (!item) return;

    // For casual user follow-up messages on already-closed specialist sessions,
    // do not re-trigger automated deliverable recording or Tina wake.
    if (source !== 'dispatch' && (item.status === 'done' || item.status === 'cancelled')) {
      return;
    }

    const existingEvents = this.deps.store.listItemEvents(item.id);
    if (
      existingEvents.some(
        (ev) =>
          ev.kind === 'deliverable' &&
          ev.metadata?.['workerId'] === turn.workerId,
      )
    ) {
      return;
    }

    const bot = this.safeGetBot(session.botId);
    const botDisplayName = bot?.name ?? session.botId;
    const rawDeliverable = turn.text.trim();
    const deliverableContent = rawDeliverable
      ? rawDeliverable.length > 16_000
        ? `${rawDeliverable.slice(0, 16_000)}\n\n…（完整内容请前往工作会话查看）`
        : rawDeliverable
      : `${botDisplayName} 已完成本轮任务（详情请前往工作会话查看）。`;

    try {
      this.addItemEvent({
        itemId: item.id,
        kind: 'deliverable',
        authorRole: 'bot',
        authorBotId: session.botId,
        linkedSessionId: session.id,
        content: deliverableContent,
        metadata: {
          workerId: turn.workerId,
          turnId: turn.turnId,
          botId: session.botId,
          targetBotId: session.botId,
          botName: botDisplayName,
          targetBotName: botDisplayName,
          sessionId: session.id,
          autoRecorded: true,
          ...(turn.commitSha ? { commitSha: turn.commitSha } : {}),
          ...(turn.diffSummary ? { filesChanged: turn.diffSummary.filesChanged } : {}),
        },
      });
    } catch {
      // Ignore write failures during shutdown/deletion races.
      return;
    }

    const deliverableSummary =
      deliverableContent.length > 1200
        ? `${deliverableContent.slice(0, 1200)}…`
        : deliverableContent;

    this.enqueueSilentTinaWakeForItem({
      itemId: item.id,
      trigger: 'specialist_completed',
      specialistBotId: session.botId,
      specialistBotName: botDisplayName,
      specialistSessionId: session.id,
      specialistWorkerId: turn.workerId,
      deliverableSummary,
    });
  }

  private recordSpecialistTurnError(input: {
    session: Session;
    workerId: string | null;
    error: unknown;
  }): void {
    const { session, workerId, error } = input;
    if (this.disposed || !session.itemId) return;
    if (session.botId === TINA_SYSTEM_BOT_ID) return;

    const item = this.safeGetItem(session.itemId);
    if (!item) return;

    if (workerId) {
      const existingEvents = this.deps.store.listItemEvents(item.id);
      if (
        existingEvents.some(
          (ev) =>
            ev.kind === 'progress' &&
            ev.metadata?.['error'] === true &&
            ev.metadata?.['workerId'] === workerId,
        )
      ) {
        return;
      }
    }

    const bot = this.safeGetBot(session.botId);
    const botDisplayName = bot?.name ?? session.botId;
    const errMsg = error instanceof Error ? error.message : String(error);

    try {
      this.addItemEvent({
        itemId: item.id,
        kind: 'progress',
        authorRole: 'bot',
        authorBotId: session.botId,
        linkedSessionId: session.id,
        content: `${botDisplayName} 执行出错：${errMsg}`,
        metadata: {
          error: true,
          errorMessage: errMsg,
          ...(workerId ? { workerId } : {}),
          botId: session.botId,
          targetBotId: session.botId,
          botName: botDisplayName,
          targetBotName: botDisplayName,
          sessionId: session.id,
        },
      });
    } catch {
      // Ignore write failures during shutdown/deletion races.
    }
  }

  private async tryNativeSteer(
    session: Session,
    input: { prompt: string; attachments?: Array<{ path: string; mimeType?: string }> },
  ): Promise<boolean> {
    const active = this.activeRuns.get(session.id);
    if (!active) return false;
    const adapter = this.deps.harnesses.get(active.harnessId);
    if (!adapter?.supportsMidTurnSteer || typeof adapter.steer !== 'function') {
      return false;
    }
    try {
      return await adapter.steer({
        externalSessionId: active.externalSessionId ?? session.externalSessionId ?? undefined,
        prompt: input.prompt,
        attachments: input.attachments?.map((a) => a.path),
      });
    } catch {
      return false;
    }
  }

  private isSessionBusy(sessionId: string): boolean {
    return (
      this.activeRuns.has(sessionId) ||
      this.startingSessions.has(sessionId) ||
      this.interruptingSessions.has(sessionId)
    );
  }

  private getQueueSnapshot(sessionId: string): QueuedMessage[] {
    const list = this.pendingQueues.get(sessionId);
    return list ? list.map((item) => ({ ...item })) : [];
  }

  private publishQueueUpdated(sessionId: string): void {
    const session = this.deps.store.getSession(sessionId);
    const queue = this.getQueueSnapshot(sessionId);
    this.deps.eventBus.publish(
      {
        type: 'session.queue_updated',
        sessionId,
        queue,
      },
      {
        sessionId,
        itemId: session?.itemId ?? undefined,
        botId: session?.botId,
      },
    );
  }

  private clearSessionQueue(sessionId: string, forceBroadcast = false): void {
    const hadItems = (this.pendingQueues.get(sessionId)?.length ?? 0) > 0;
    this.pendingQueues.delete(sessionId);
    if (hadItems || forceBroadcast) {
      this.publishQueueUpdated(sessionId);
    }
  }

  private scheduleNextQueuedTurn(sessionId: string): void {
    setTimeout(() => {
      void this.drainNextQueuedTurn(sessionId);
    }, 0);
  }

  private async drainNextQueuedTurn(sessionId: string): Promise<void> {
    if (this.disposed || this.isSessionBusy(sessionId)) return;
    const session = this.deps.store.getSession(sessionId);
    if (!session || session.status === 'archived') {
      this.clearSessionQueue(sessionId);
      return;
    }
    const queue = this.pendingQueues.get(sessionId);
    if (!queue || queue.length === 0) return;

    const next = queue.shift()!;
    if (queue.length === 0) {
      this.pendingQueues.delete(sessionId);
    }
    this.publishQueueUpdated(sessionId);

    this.startingSessions.add(sessionId);
    try {
      await this.executeMessageOnReservedSlot({
        sessionId,
        prompt: next.content,
        linkedItemId: next.linkedItemId ?? null,
        attachments: next.attachments,
        harnessId: next.harnessOverride ?? undefined,
        modelId: next.modelOverride ?? undefined,
        thinkingLevel: next.effortOverride ?? undefined,
        cwd: next.cwd,
      });
    } catch {
      // Errors are already logged and published as session.error inside executeTurn.
    }
  }

  listQueuedMessages(sessionId: string): { sessionId: string; queue: QueuedMessage[] } {
    const session = this.deps.store.getSession(sessionId);
    if (!session) {
      throw new TinaError('NOT_FOUND', `Session not found: ${sessionId}`);
    }
    return {
      sessionId,
      queue: this.getQueueSnapshot(sessionId),
    };
  }

  removeQueuedMessage(
    sessionId: string,
    queueId: string,
  ): { sessionId: string; removed: boolean; queue: QueuedMessage[] } {
    const session = this.deps.store.getSession(sessionId);
    if (!session) {
      throw new TinaError('NOT_FOUND', `Session not found: ${sessionId}`);
    }
    const list = this.pendingQueues.get(sessionId);
    if (!list || list.length === 0) {
      return { sessionId, removed: false, queue: [] };
    }
    const idx = list.findIndex((item) => item.queueId === queueId);
    if (idx < 0) {
      return { sessionId, removed: false, queue: this.getQueueSnapshot(sessionId) };
    }
    list.splice(idx, 1);
    if (list.length === 0) {
      this.pendingQueues.delete(sessionId);
    }
    this.publishQueueUpdated(sessionId);
    return {
      sessionId,
      removed: true,
      queue: this.getQueueSnapshot(sessionId),
    };
  }

  async interruptNowQueuedMessage(
    sessionId: string,
    queueId: string,
  ): Promise<{
    session: Session;
    interrupted: boolean;
    steered?: boolean;
    queueItem: QueuedMessage;
    queue: QueuedMessage[];
  }> {
    const session = this.deps.store.getSession(sessionId);
    if (!session) {
      throw new TinaError('NOT_FOUND', `Session not found: ${sessionId}`);
    }
    if (session.status === 'archived') {
      throw new TinaError(
        'CONFLICT',
        `Session ${session.id} is archived and read-only`,
      );
    }

    const list = this.pendingQueues.get(sessionId);
    const idx = list ? list.findIndex((item) => item.queueId === queueId) : -1;
    if (!list || idx < 0) {
      throw new TinaError(
        'NOT_FOUND',
        `Queued message not found: ${queueId} in session ${sessionId}`,
      );
    }

    const [queueItem] = list.splice(idx, 1);
    if (list.length === 0) {
      this.pendingQueues.delete(sessionId);
    }
    this.publishQueueUpdated(sessionId);

    // Optional native steer fast path when supported by the active harness adapter
    const steered = await this.tryNativeSteer(session, {
      prompt: queueItem!.content,
      attachments: queueItem!.attachments,
    });
    if (steered) {
      return {
        session: this.deps.store.getSession(sessionId) ?? session,
        interrupted: true,
        steered: true,
        queueItem: queueItem!,
        queue: this.getQueueSnapshot(sessionId),
      };
    }

    this.interruptingSessions.add(sessionId);
    let interrupted = false;
    try {
      if (this.activeRuns.has(sessionId)) {
        const stopRes = await this.stopSession(sessionId, 'queue_interrupt', {
          cancelKind: 'interrupt_now',
          waitForCompletion: true,
        });
        interrupted = stopRes.stopped;
      }
      // Reserve slot synchronously before releasing interruptingSessions so no concurrent
      // send slips in before the interrupted message launches.
      this.startingSessions.add(sessionId);
    } finally {
      this.interruptingSessions.delete(sessionId);
    }

    // Launch the interrupted-now message immediately without blocking the RPC response.
    void this.executeMessageOnReservedSlot({
      sessionId,
      prompt: queueItem!.content,
      linkedItemId: queueItem!.linkedItemId ?? null,
      attachments: queueItem!.attachments,
      harnessId: queueItem!.harnessOverride ?? undefined,
      modelId: queueItem!.modelOverride ?? undefined,
      thinkingLevel: queueItem!.effortOverride ?? undefined,
      cwd: queueItem!.cwd,
    }).catch(() => undefined);

    return {
      session: this.deps.store.getSession(sessionId) ?? session,
      interrupted,
      queueItem: queueItem!,
      queue: this.getQueueSnapshot(sessionId),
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
    thinkingTokens?: number | null;
    thinkingDurationMs?: number | null;
    steps?: TurnStep[];
    toolCalls?: SessionTurnResult['toolCalls'];
    aborted: boolean;
    interrupted?: boolean;
    commitSha?: string | null;
    diffSummary?: TurnDiffSummary | null;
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
      this.publishSessionCreated(targetSession);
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

    if (input.toolCalls && input.toolCalls.length > 0) {
      for (const tc of input.toolCalls) {
        await this.deps.transcripts.append(targetSession.id, {
          id: makeId('evt'),
          sessionId: targetSession.id,
          timestamp: now,
          type: 'tool_call',
          turnId: input.turnId,
          toolCallId: tc.toolCallId,
          toolName: tc.toolName,
          ...(tc.inputSummary !== undefined ? { inputSummary: tc.inputSummary } : {}),
          ...(tc.rawInput !== undefined ? { rawInput: tc.rawInput } : {}),
        });
        if (
          tc.ok !== undefined ||
          tc.outputSummary !== undefined ||
          tc.rawOutput !== undefined ||
          tc.durationMs !== undefined
        ) {
          await this.deps.transcripts.append(targetSession.id, {
            id: makeId('evt'),
            sessionId: targetSession.id,
            timestamp: now,
            type: 'tool_result',
            turnId: input.turnId,
            toolCallId: tc.toolCallId,
            toolName: tc.toolName,
            ok: tc.ok !== false,
            ...(tc.outputSummary !== undefined ? { outputSummary: tc.outputSummary } : {}),
            ...(tc.rawOutput !== undefined ? { rawOutput: tc.rawOutput } : {}),
            ...(tc.durationMs !== undefined ? { durationMs: tc.durationMs } : {}),
          });
        }
      }
    }

    await this.deps.transcripts.append(targetSession.id, {
      id: makeId('evt'),
      sessionId: targetSession.id,
      timestamp: new Date().toISOString(),
      type: 'turn_assistant',
      turnId: input.turnId,
      content: input.assistantText,
      reasoning: input.reasoning,
      ...(input.thinkingTokens !== undefined && input.thinkingTokens !== null
        ? { thinkingTokens: input.thinkingTokens }
        : {}),
      ...(input.thinkingDurationMs !== undefined && input.thinkingDurationMs !== null
        ? { thinkingDurationMs: input.thinkingDurationMs }
        : {}),
      ...(input.steps && input.steps.length > 0 ? { steps: input.steps } : {}),
      harnessId: (input.sourceSession.harnessId ?? 'mock') as HarnessId,
      modelId: input.sourceSession.modelId ?? 'default',
      thinkingLevel: input.sourceSession.thinkingLevel,
      aborted: input.aborted,
      ...(input.interrupted ? { interrupted: true } : {}),
      ...(input.commitSha !== undefined ? { commitSha: input.commitSha } : {}),
      ...(input.diffSummary !== undefined ? { diffSummary: input.diffSummary } : {}),
    });

    const updatedTargetSession = this.deps.store.updateSession({
      sessionId: targetSession.id,
      lastActivityAt: new Date().toISOString(),
    });
    this.publishSessionUpdated(updatedTargetSession);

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
    attachments?: Array<{ path: string; mimeType?: string }>;
    execute?: boolean;
    wait?: boolean;
    async?: boolean;
    harnessId?: HarnessId;
    modelId?: string;
    thinkingLevel?: ThinkingLevel;
    cwd?: string;
    createWorktree?: boolean;
    worktreeSlug?: string;
    baseRef?: string;
    repoPath?: string;
    deliveryMode?: DeliveryMode;
    _dispatchContext?: {
      fromBotId?: string;
      fromBotName?: string;
      reason?: string;
    };
    _onTurnSettled?: (outcome: { turn?: SessionTurnResult; error?: unknown }) => void;
  }): Promise<{
    session: Session;
    sessionId: string;
    created: boolean;
    workerId?: string;
    status?: 'started' | 'queued' | 'steered' | 'completed' | 'idle';
    async?: boolean;
    turn?: SessionTurnResult;
    queued?: boolean;
    queueItem?: QueuedMessage;
    queueLength?: number;
    steered?: boolean;
  }> {
    if (!input.botId?.trim()) {
      throw new TinaError('VALIDATION_ERROR', 'botId is required');
    }
    if (!input.itemId?.trim()) {
      throw new TinaError('VALIDATION_ERROR', 'itemId is required');
    }
    await this.validateAttachments(input.attachments);

    const botForDispatch = this.deps.store.getBot(input.botId);
    const existingPrimary =
      this.deps.store.listSessions({
        botId: input.botId,
        itemId: input.itemId,
        kind: 'item_primary',
        includeArchived: true,
      })[0] ?? null;
    const resolvedDefaults =
      !existingPrimary || input.harnessId
        ? await this.resolveEffectiveHarnessAndModel({
            requestedHarnessId: input.harnessId ?? existingPrimary?.harnessId,
            requestedModelId: input.modelId ?? (input.harnessId ? undefined : existingPrimary?.modelId),
            botDefaultHarnessId: botForDispatch?.defaultHarnessId,
            botDefaultModelId: botForDispatch?.defaultModelId,
          })
        : null;

    const { session: baseSession, created } = this.deps.store.upsertPrimarySession(
      input.botId,
      input.itemId,
      {
        projectId: input.projectId,
        harnessId: resolvedDefaults?.harnessId ?? input.harnessId,
        modelId: resolvedDefaults?.modelId ?? input.modelId,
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
      this.publishSessionCreated(baseSession);
    }

    let session = baseSession;
    if (
      (input.harnessId && input.harnessId !== session.harnessId) ||
      (input.modelId && input.modelId !== session.modelId) ||
      (input.thinkingLevel && input.thinkingLevel !== session.thinkingLevel)
    ) {
      const harnessChanged = Boolean(
        input.harnessId && input.harnessId !== session.harnessId,
      );
      let nextModelId = input.modelId ?? session.modelId;
      if (harnessChanged && !input.modelId && input.harnessId) {
        const resolved = await this.resolveEffectiveHarnessAndModel({
          requestedHarnessId: input.harnessId,
        });
        nextModelId = resolved.modelId;
      }
      session = this.deps.store.updateSession({
        sessionId: session.id,
        harnessId: input.harnessId ?? session.harnessId,
        modelId: nextModelId,
        thinkingLevel: input.thinkingLevel ?? session.thinkingLevel,
        ...(harnessChanged ? { externalSessionId: null } : {}),
      });
      this.publishSessionUpdated(session);
    }

    if (input.createWorktree && !session.worktreePath) {
      const bot = this.deps.store.getBot(session.botId);
      const item = this.deps.store.getItem(input.itemId);
      const wt = await this.createWorktree({
        repoPath: input.repoPath,
        projectId: input.projectId ?? session.projectId ?? item?.projectId ?? undefined,
        itemId: input.itemId,
        sessionId: session.id,
        slug: input.worktreeSlug ?? bot?.slug ?? item?.title ?? 'work',
        baseRef: input.baseRef,
      });
      if (wt.session) {
        session = wt.session;
      }
    }

    if (input.botId !== TINA_SYSTEM_BOT_ID) {
      const currentItem = this.deps.store.getItem(input.itemId);
      if (currentItem && currentItem.status !== 'done') {
        const targetBot = botForDispatch ?? this.deps.store.getBot(input.botId);
        const botDisplayName = targetBot?.name ?? input.botId;
        const reasonOrPrompt = (
          input._dispatchContext?.reason?.trim() ||
          input.prompt?.trim() ||
          ''
        ).slice(0, 200);
        const fromBotName = input._dispatchContext?.fromBotName;
        const dispatchContent = fromBotName
          ? reasonOrPrompt
            ? `已由 ${fromBotName} 派发给 ${botDisplayName}：${reasonOrPrompt}`
            : `已由 ${fromBotName} 派发给 ${botDisplayName}`
          : reasonOrPrompt
            ? `已派发给 ${botDisplayName}：${reasonOrPrompt}`
            : `已派发给 ${botDisplayName}`;
        this.addItemEvent({
          itemId: input.itemId,
          kind: 'dispatched',
          authorRole:
            input._dispatchContext?.fromBotId &&
            input._dispatchContext.fromBotId !== TINA_SYSTEM_BOT_ID
              ? 'bot'
              : 'tina',
          authorBotId: input.botId,
          linkedSessionId: session.id,
          content: dispatchContent,
          metadata: {
            botId: input.botId,
            targetBotId: input.botId,
            botName: botDisplayName,
            targetBotName: botDisplayName,
            sessionId: session.id,
            fromBotId: input._dispatchContext?.fromBotId ?? TINA_SYSTEM_BOT_ID,
            ...(input._dispatchContext?.reason
              ? { reason: input._dispatchContext.reason }
              : {}),
          },
        });
      }
    }

    if (!input.prompt || input.execute === false) {
      return {
        session,
        sessionId: session.id,
        created,
        status: 'idle',
      };
    }

    const shouldWait = input.wait === true || input.async === false;

    if (shouldWait) {
      const sendRes = await this.sendMessageInternal({
        sessionId: session.id,
        prompt: input.prompt,
        attachments: input.attachments,
        harnessId: input.harnessId,
        modelId: input.modelId,
        thinkingLevel: input.thinkingLevel,
        cwd: input.cwd,
        deliveryMode: input.deliveryMode,
        source: 'dispatch',
        skipAttachmentValidation: true,
      });
      input._onTurnSettled?.({ turn: sendRes.turn });

      return {
        session: sendRes.session,
        sessionId: sendRes.session.id,
        created,
        ...(sendRes.turn?.workerId ? { workerId: sendRes.turn.workerId } : {}),
        status: sendRes.queued
          ? 'queued'
          : sendRes.steered
            ? 'steered'
            : 'completed',
        async: false,
        ...(sendRes.turn ? { turn: sendRes.turn } : {}),
        ...(sendRes.queued ? { queued: sendRes.queued } : {}),
        ...(sendRes.queueItem ? { queueItem: sendRes.queueItem } : {}),
        ...(sendRes.queueLength !== undefined ? { queueLength: sendRes.queueLength } : {}),
        ...(sendRes.steered ? { steered: sendRes.steered } : {}),
      };
    }

    // Default non-blocking asynchronous dispatch
    if (this.disposed) {
      throw new TinaError('CONFLICT', 'Daemon is shutting down');
    }
    if (session.status === 'archived') {
      throw new TinaError(
        'CONFLICT',
        `Session ${session.id} is archived and read-only; start a new session instead`,
      );
    }
    if (!input.prompt.trim()) {
      throw new TinaError('VALIDATION_ERROR', 'Message prompt cannot be empty');
    }

    const deliveryMode: DeliveryMode = input.deliveryMode ?? 'queue';

    if (this.isSessionBusy(session.id)) {
      if (deliveryMode === 'queue') {
        const queueItem: QueuedMessage = {
          queueId: makeId('q'),
          sessionId: session.id,
          content: input.prompt,
          ...(input.attachments && input.attachments.length > 0
            ? { attachments: input.attachments }
            : {}),
          ...(input.modelId ? { modelOverride: input.modelId } : {}),
          ...(input.thinkingLevel ? { effortOverride: input.thinkingLevel } : {}),
          ...(input.harnessId ? { harnessOverride: input.harnessId } : {}),
          ...(input.cwd ? { cwd: input.cwd } : {}),
          createdAt: new Date().toISOString(),
        };
        const queue = this.pendingQueues.get(session.id) ?? [];
        queue.push(queueItem);
        this.pendingQueues.set(session.id, queue);
        this.publishQueueUpdated(session.id);

        return {
          session,
          sessionId: session.id,
          created,
          status: 'queued',
          async: true,
          queued: true,
          queueItem,
          queueLength: queue.length,
        };
      }

      // deliveryMode === 'interrupt'
      const steered = await this.tryNativeSteer(session, {
        prompt: input.prompt,
        attachments: input.attachments,
      });
      if (steered) {
        const refreshed = this.deps.store.getSession(session.id) ?? session;
        return {
          session: refreshed,
          sessionId: refreshed.id,
          created,
          status: 'steered',
          async: true,
          steered: true,
        };
      }

      this.interruptingSessions.add(session.id);
      try {
        if (this.activeRuns.has(session.id)) {
          await this.stopSession(session.id, 'queue_interrupt', {
            cancelKind: 'interrupt_now',
            waitForCompletion: true,
          });
        }
        this.startingSessions.add(session.id);
      } finally {
        this.interruptingSessions.delete(session.id);
      }
    } else {
      this.startingSessions.add(session.id);
    }

    let settledRegistered = false;
    let resolveRegistered!: (info: { workerId: string; session: Session }) => void;
    let rejectRegistered!: (err: unknown) => void;
    const registeredPromise = new Promise<{ workerId: string; session: Session }>(
      (resolve, reject) => {
        resolveRegistered = (info) => {
          if (settledRegistered) return;
          settledRegistered = true;
          resolve(info);
        };
        rejectRegistered = (err) => {
          if (settledRegistered) return;
          settledRegistered = true;
          reject(err);
        };
      },
    );

    const bgTask = this.executeMessageOnReservedSlot({
      sessionId: session.id,
      prompt: input.prompt,
      linkedItemId: null,
      attachments: input.attachments,
      harnessId: input.harnessId,
      modelId: input.modelId,
      thinkingLevel: input.thinkingLevel,
      cwd: input.cwd,
      source: 'dispatch',
      skipAttachmentValidation: true,
      onRegistered: (info) => {
        resolveRegistered(info);
      },
    })
      .then((res) => {
        if (!settledRegistered) {
          resolveRegistered({
            workerId: res.turn?.workerId ?? '',
            session: res.session,
          });
        }
        input._onTurnSettled?.({ turn: res.turn });
      })
      .catch((err) => {
        if (!settledRegistered) {
          rejectRegistered(err);
        }
        input._onTurnSettled?.({ error: err });
      });

    this.backgroundDispatches.add(bgTask);
    void bgTask.finally(() => {
      this.backgroundDispatches.delete(bgTask);
    });

    const registered = await registeredPromise;
    return {
      session: registered.session,
      sessionId: registered.session.id,
      created,
      ...(registered.workerId ? { workerId: registered.workerId } : {}),
      status: 'started',
      async: true,
    };
  }

  async executeTurn(input: {
    session: Session;
    prompt: string;
    attachments?: Array<{ path: string; mimeType?: string }>;
    cwd?: string;
    skipAttachmentValidation?: boolean;
    onRegistered?: (info: { workerId: string; session: Session }) => void;
  }): Promise<SessionTurnResult> {
    const { session } = input;
    if (!input.skipAttachmentValidation) {
      await this.validateAttachments(input.attachments);
    }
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
    const item = session.itemId ? this.deps.store.getItem(session.itemId) : null;
    const resolvedProjectId = session.projectId ?? item?.projectId ?? null;
    const project = resolvedProjectId
      ? this.deps.store.getProject(resolvedProjectId)
      : null;
    const cwd = input.cwd ?? session.worktreePath ?? project?.rootPath ?? process.cwd();
    const diffTargetDir = session.worktreePath ?? input.cwd ?? project?.rootPath ?? null;
    const turnId = makeId('turn');
    const startedAtMs = Date.now();
    const modelId = session.modelId ?? bot?.defaultModelId ?? 'default';

    const worker = this.deps.store.createWorker({
      sessionId: session.id,
      botId: session.botId,
      itemId: session.itemId,
      harnessId,
      modelId,
      worktreePath: session.worktreePath ?? cwd,
      branchName: session.branchName ?? null,
      repoPath: session.repoPath ?? project?.rootPath ?? null,
      baseRef: session.baseRef ?? project?.defaultBranch ?? null,
      status: 'running',
    });

    const streamingSession = this.deps.store.updateSession({
      sessionId: session.id,
      status: 'streaming',
      lastActivityAt: new Date().toISOString(),
    });
    this.publishSessionUpdated(streamingSession);

    const controller = new AbortController();
    let resolveCompletion!: () => void;
    const completionPromise = new Promise<void>((resolve) => {
      resolveCompletion = resolve;
    });
    const activeRun: ActiveRun = {
      sessionId: session.id,
      workerId: worker.id,
      turnId,
      harnessId,
      externalSessionId: session.externalSessionId,
      controller,
      handle: null,
      cancelled: false,
      completionPromise,
      resolveCompletion,
    };
    // Register synchronously BEFORE any await so concurrent sends queue atomically
    // and stopSession/queueInterruptNow always observe the run immediately.
    this.activeRuns.set(session.id, activeRun);
    this.workerToSession.set(worker.id, session.id);
    this.startingSessions.delete(session.id);
    input.onRegistered?.({ workerId: worker.id, session: streamingSession });

    const releaseActiveRun = (): void => {
      if (this.activeRuns.get(session.id) === activeRun) {
        this.activeRuns.delete(session.id);
      }
      if (this.workerToSession.get(worker.id) === session.id) {
        this.workerToSession.delete(worker.id);
      }
    };

    try {
      const headBefore = diffTargetDir ? await getGitHeadSha(diffTargetDir) : null;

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

      this.deps.eventBus.publish(
        {
          type: 'worker.status',
          workerId: worker.id,
          sessionId: session.id,
          status: 'running',
        },
        { sessionId: session.id, itemId: session.itemId ?? undefined, botId: session.botId },
      );

      const memoryBundle = await this.deps.memory.loadBundle({
        botSlug: bot?.slug,
        ...(project ? { projectId: project.id, projectRoot: project.rootPath } : {}),
      });

      const memoryInjected: MemoryInjectionSummary = {
        global: Boolean(memoryBundle.globalMemory),
        botSoul: Boolean(memoryBundle.botSoul),
        botMemory: Boolean(memoryBundle.botMemory),
        project: Boolean(memoryBundle.projectContext),
      };

      const storedGuardrails = this.deps.store.getStoredGuardrailOverrides();
      const effectiveBotForPrompt = bot
        ? {
            ...bot,
            maxHops: storedGuardrails.maxHops ?? bot.maxHops,
            tokenBudget: storedGuardrails.tokenBudget ?? bot.tokenBudget,
          }
        : undefined;

      const systemPrompt = buildTinaSystemPrompt({
        bot: effectiveBotForPrompt,
        project,
        item,
        memory: memoryBundle,
        handoffSummary: session.handoffSummary ?? null,
        availableSpecialists:
          bot?.role === 'coordinator'
            ? this.deps.store.listBots().filter((b) => !b.isSystem)
            : undefined,
        controlPlane:
          bot?.role === 'coordinator'
            ? {
                httpUrl: this.httpUrlProvider?.() ?? null,
                runtimeInfoPath: this.deps.runtimeInfoPath ?? null,
              }
            : null,
      });

      const handoffContext = this.pendingHandoffs.get(session.id) ?? null;
      if (handoffContext) {
        this.pendingHandoffs.delete(session.id);
      }

      const effectiveTurnPrompt =
        input.attachments && input.attachments.length > 0
          ? `${input.prompt}\n\n<attached_files>\n${input.attachments
              .map((a) => `- ${a.path}${a.mimeType ? ` (${a.mimeType})` : ''}`)
              .join('\n')}\n</attached_files>`
          : input.prompt;

      let handle: HarnessRunHandle | null = null;
      let startError: unknown = null;
      activeRun.startPromise = (async () => {
        if (this.disposed || activeRun.cancelled || controller.signal.aborted) {
          return;
        }
        try {
          const started = await adapter.run({
            sessionId: session.id,
            turnId,
            botId: session.botId,
            itemId: session.itemId,
            prompt: effectiveTurnPrompt,
            systemPrompt,
            modelId,
            thinkingLevel: session.thinkingLevel,
            cwd,
            externalSessionId: handoffContext ? null : session.externalSessionId,
            handoffContext,
            memory: memoryBundle,
            signal: controller.signal,
          });
          activeRun.handle = started;
          handle = started;
          if (started.pid && !activeRun.cancelled && !this.disposed) {
            this.deps.store.updateWorker({ workerId: worker.id, pid: started.pid });
          }
          if (this.disposed || activeRun.cancelled || controller.signal.aborted) {
            await started.abort(activeRun.cancelReason ?? 'daemon_shutdown');
          }
        } catch (err) {
          startError = err;
        }
      })();

      await activeRun.startPromise;

      if (activeRun.cancelled || controller.signal.aborted) {
        const wasInterrupted = activeRun.cancelKind === 'interrupt_now';
        const finishedAt = new Date().toISOString();
        const currentWorker = this.deps.store.getWorker(worker.id);
        if (currentWorker && currentWorker.status !== 'cancelled') {
          this.deps.store.updateWorker({
            workerId: worker.id,
            status: 'cancelled',
            finishedAt,
            durationMs: Date.now() - startedAtMs,
            errorMessage: activeRun.cancelReason ?? 'user_stop',
          });
        }
        if (this.deps.store.getSession(session.id)) {
          const abortedSess = this.deps.store.updateSession({
            sessionId: session.id,
            status: 'aborted',
            lastActivityAt: finishedAt,
          });
          this.publishSessionUpdated(abortedSess);
          await this.deps.transcripts.append(session.id, {
            id: makeId('evt'),
            sessionId: session.id,
            timestamp: finishedAt,
            type: 'turn_assistant',
            turnId,
            content: '',
            reasoning: null,
            harnessId,
            modelId,
            thinkingLevel: session.thinkingLevel,
            aborted: true,
            ...(wasInterrupted ? { interrupted: true } : {}),
            memoryInjected,
          });
        }
        return {
          turnId,
          workerId: worker.id,
          text: '',
          reasoning: null,
          thinkingTokens: null,
          thinkingDurationMs: null,
          aborted: true,
          ...(wasInterrupted ? { interrupted: true } : {}),
          commitSha: null,
          diffSummary: null,
          memoryInjected,
        };
      }

      if (startError || !handle) {
        const err = startError ?? new Error('Harness failed to start');
        const finishedAt = new Date().toISOString();
        const message = err instanceof Error ? err.message : String(err);
        if (this.deps.store.getWorker(worker.id)) {
          this.deps.store.updateWorker({
            workerId: worker.id,
            status: 'failed',
            finishedAt,
            durationMs: Date.now() - startedAtMs,
            errorMessage: message,
          });
        }
        if (this.deps.store.getSession(session.id)) {
          const failedIdleSess = this.deps.store.updateSession({
            sessionId: session.id,
            status: 'idle',
            lastActivityAt: finishedAt,
          });
          this.publishSessionUpdated(failedIdleSess);
          await this.deps.transcripts.append(session.id, {
            id: makeId('evt'),
            sessionId: session.id,
            timestamp: finishedAt,
            type: 'system_note',
            level: 'error',
            message,
          });
        }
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
        this.deps.eventBus.publish(
          {
            type: 'session.error',
            sessionId: session.id,
            turnId,
            workerId: worker.id,
            level: 'error',
            message,
          },
          { sessionId: session.id, itemId: session.itemId ?? undefined, botId: session.botId },
        );
        throw err;
      }

      const runHandle: HarnessRunHandle = handle;

      let fullText = '';
      let reasoning = '';
      let aborted = false;
      let errorMessage: string | null = null;
      let externalSessionId = session.externalSessionId;
      let hasUsage = false;
      let thinkingTokens: number | null = null;
      let thinkingDurationMs: number | null = null;
      let reasoningStartMs: number | null = null;
      let reasoningEndMs: number | null = null;
      let firstNonThinkingMs: number | null = null;
      const stepRecorder = new TurnStepRecorder();
      const toolTracker = new Map<
        string,
        {
          toolCallId: string;
          toolName: string;
          status: 'running' | 'completed' | 'error' | 'interrupted';
          inputSummary?: string;
          rawInput?: unknown;
          ok?: boolean;
          outputSummary?: string;
          rawOutput?: unknown;
          durationMs?: number;
          startedAtMs: number;
        }
      >();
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

      // Serialize non-blocking transcript appends so EventBus publishes happen synchronously with 0ms delay.
      let pendingTranscriptChain = Promise.resolve();
      const enqueueTranscriptAppend = (
        entry: Parameters<TranscriptStore['append']>[1],
      ): void => {
        pendingTranscriptChain = pendingTranscriptChain
          .then(async () => {
            if (this.deps.store.getSession(session.id)) {
              await this.deps.transcripts.append(session.id, entry);
            }
          })
          .catch(() => undefined);
      };

      try {
        for await (const ev of runHandle.events) {
          if (activeRun.cancelled || controller.signal.aborted) {
            aborted = true;
            break;
          }
          const nowMs = Date.now();
          switch (ev.type) {
            case 'turn_started':
              if (ev.externalSessionId) {
                externalSessionId = ev.externalSessionId;
                activeRun.externalSessionId = ev.externalSessionId;
                if (this.deps.store.getSession(session.id)) {
                  this.deps.store.updateSession({
                    sessionId: session.id,
                    externalSessionId,
                  });
                }
              }
              break;
            case 'text_delta':
              if (firstNonThinkingMs === null) {
                firstNonThinkingMs = nowMs;
              }
              if (reasoningStartMs !== null && reasoningEndMs === null) {
                reasoningEndMs = nowMs;
              }
              stepRecorder.onTextDelta(nowMs);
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
            case 'reasoning_delta': {
              const recorded = stepRecorder.onReasoningDelta(ev.text, nowMs);
              if (reasoningStartMs === null) {
                reasoningStartMs = nowMs;
              }
              reasoningEndMs = nowMs;
              reasoning += ev.text;
              if (recorded) {
                this.deps.eventBus.publish(
                  {
                    type: 'session.reasoning',
                    sessionId: session.id,
                    turnId,
                    stepId: recorded.stepId,
                    text: recorded.text,
                  },
                  eventMeta,
                );
              }
              break;
            }
            case 'tool_start': {
              if (firstNonThinkingMs === null) {
                firstNonThinkingMs = nowMs;
              }
              if (reasoningStartMs !== null && reasoningEndMs === null) {
                reasoningEndMs = nowMs;
              }
              const inputSummary =
                ev.inputSummary ?? summarizeToolInput(ev.toolName, ev.input);
              const rawInput = truncateRawPayload(ev.input);
              const stepId = stepRecorder.onToolStart(
                {
                  toolCallId: ev.toolCallId,
                  toolName: ev.toolName,
                  ...(inputSummary !== undefined ? { inputSummary } : {}),
                  ...(rawInput !== undefined ? { rawInput } : {}),
                },
                nowMs,
              );
              const existing = toolTracker.get(ev.toolCallId);
              if (!existing) {
                toolTracker.set(ev.toolCallId, {
                  toolCallId: ev.toolCallId,
                  toolName: ev.toolName,
                  status: 'running',
                  ...(inputSummary !== undefined ? { inputSummary } : {}),
                  ...(rawInput !== undefined ? { rawInput } : {}),
                  startedAtMs: nowMs,
                });
              } else {
                existing.toolName = ev.toolName || existing.toolName;
                if (inputSummary !== undefined) existing.inputSummary = inputSummary;
                if (rawInput !== undefined) existing.rawInput = rawInput;
              }

              // Publish synchronously first for zero-latency live tool cards
              this.deps.eventBus.publish(
                {
                  type: 'session.tool_call',
                  sessionId: session.id,
                  turnId,
                  stepId,
                  toolCallId: ev.toolCallId,
                  toolName: ev.toolName,
                  ...(inputSummary !== undefined
                    ? { inputSummary, argsSummary: inputSummary }
                    : {}),
                  ...(rawInput !== undefined ? { rawInput } : {}),
                },
                eventMeta,
              );
              enqueueTranscriptAppend({
                id: makeId('evt'),
                sessionId: session.id,
                timestamp: new Date(nowMs).toISOString(),
                type: 'tool_call',
                turnId,
                stepId,
                toolCallId: ev.toolCallId,
                toolName: ev.toolName,
                ...(inputSummary !== undefined ? { inputSummary } : {}),
                ...(rawInput !== undefined ? { rawInput } : {}),
              });
              break;
            }
            case 'tool_end': {
              const tracked = toolTracker.get(ev.toolCallId);
              const toolName = ev.toolName ?? tracked?.toolName ?? 'tool';
              const outputSummary =
                ev.outputSummary ?? summarizeToolOutput(ev.output);
              const rawOutput = truncateRawPayload(ev.output);
              const toolDurationMs =
                typeof ev.durationMs === 'number' && Number.isFinite(ev.durationMs)
                  ? Math.max(0, Math.round(ev.durationMs))
                  : tracked
                    ? Math.max(0, nowMs - tracked.startedAtMs)
                    : undefined;
              const stepId = stepRecorder.onToolEnd(
                {
                  toolCallId: ev.toolCallId,
                  toolName,
                  ok: ev.ok,
                  ...(outputSummary !== undefined ? { outputSummary } : {}),
                  ...(rawOutput !== undefined ? { rawOutput } : {}),
                  ...(toolDurationMs !== undefined ? { durationMs: toolDurationMs } : {}),
                },
                nowMs,
              );

              if (tracked) {
                tracked.status = ev.ok ? 'completed' : 'error';
                tracked.ok = ev.ok;
                if (outputSummary !== undefined) tracked.outputSummary = outputSummary;
                if (rawOutput !== undefined) tracked.rawOutput = rawOutput;
                if (toolDurationMs !== undefined) tracked.durationMs = toolDurationMs;
              } else {
                toolTracker.set(ev.toolCallId, {
                  toolCallId: ev.toolCallId,
                  toolName,
                  status: ev.ok ? 'completed' : 'error',
                  ok: ev.ok,
                  ...(outputSummary !== undefined ? { outputSummary } : {}),
                  ...(rawOutput !== undefined ? { rawOutput } : {}),
                  ...(toolDurationMs !== undefined ? { durationMs: toolDurationMs } : {}),
                  startedAtMs: nowMs,
                });
              }

              // Publish synchronously first for zero-latency live tool result updates
              this.deps.eventBus.publish(
                {
                  type: 'session.tool_result',
                  sessionId: session.id,
                  turnId,
                  stepId,
                  toolCallId: ev.toolCallId,
                  toolName,
                  ok: ev.ok,
                  ...(outputSummary !== undefined ? { outputSummary } : {}),
                  ...(rawOutput !== undefined ? { rawOutput } : {}),
                  ...(toolDurationMs !== undefined ? { durationMs: toolDurationMs } : {}),
                },
                eventMeta,
              );
              enqueueTranscriptAppend({
                id: makeId('evt'),
                sessionId: session.id,
                timestamp: new Date(nowMs).toISOString(),
                type: 'tool_result',
                turnId,
                stepId,
                toolCallId: ev.toolCallId,
                toolName,
                ok: ev.ok,
                ...(outputSummary !== undefined ? { outputSummary } : {}),
                ...(rawOutput !== undefined ? { rawOutput } : {}),
                ...(toolDurationMs !== undefined ? { durationMs: toolDurationMs } : {}),
              });
              break;
            }
            case 'usage':
              hasUsage = true;
              usageTotals.inputTokens += ev.inputTokens;
              usageTotals.outputTokens += ev.outputTokens;
              usageTotals.cacheReadTokens += ev.cacheReadTokens ?? 0;
              usageTotals.cacheWriteTokens += ev.cacheWriteTokens ?? 0;
              usageTotals.estimatedCostUsd += ev.estimatedCostUsd ?? 0;
              if (typeof ev.thinkingTokens === 'number' && ev.thinkingTokens > 0) {
                thinkingTokens = (thinkingTokens ?? 0) + ev.thinkingTokens;
              }
              break;
            case 'turn_completed':
              if (ev.finalText && !fullText) {
                fullText = ev.finalText;
              }
              if (ev.externalSessionId) {
                externalSessionId = ev.externalSessionId;
                activeRun.externalSessionId = ev.externalSessionId;
              }
              if (typeof ev.thinkingTokens === 'number' && ev.thinkingTokens > 0) {
                thinkingTokens = ev.thinkingTokens;
              }
              if (
                typeof ev.thinkingDurationMs === 'number' &&
                ev.thinkingDurationMs > 0
              ) {
                thinkingDurationMs = Math.round(ev.thinkingDurationMs);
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
        await pendingTranscriptChain;
      }

      const finalizeNowMs = Date.now();
      const currentWorkerPreCheck = this.deps.store.getWorker(worker.id);
      const isAbortedRun =
        aborted ||
        activeRun.cancelled ||
        controller.signal.aborted ||
        currentWorkerPreCheck?.status === 'cancelled';
      const wasInterrupted = activeRun.cancelKind === 'interrupt_now';

      const finalSteps = stepRecorder.finalize(finalizeNowMs, {
        interrupted: wasInterrupted,
        aborted: isAbortedRun,
        thinkingTokens,
        thinkingDurationMs,
        turnStartedAtMs: startedAtMs,
        firstNonThinkingMs,
      });
      activeRun.finalSteps = finalSteps;

      if (thinkingDurationMs === null) {
        const thinkingStepsDuration = finalSteps
          .filter((s): s is TurnThinkingStep => s.kind === 'thinking')
          .reduce((acc, s) => acc + (s.durationMs ?? 0), 0);
        if (thinkingStepsDuration > 0) {
          thinkingDurationMs = thinkingStepsDuration;
        } else if (reasoningStartMs !== null) {
          const endMs = reasoningEndMs ?? firstNonThinkingMs ?? finalizeNowMs;
          thinkingDurationMs = Math.max(1, endMs - reasoningStartMs);
        } else if (thinkingTokens !== null && thinkingTokens > 0) {
          const endMs = firstNonThinkingMs ?? finalizeNowMs;
          thinkingDurationMs = Math.max(1, endMs - startedAtMs);
        }
      }

      const completedToolCalls: ToolCallRecord[] = Array.from(toolTracker.values()).map((tc) => ({
        toolCallId: tc.toolCallId,
        toolName: tc.toolName,
        status:
          tc.status === 'running'
            ? isAbortedRun
              ? ('interrupted' as const)
              : tc.ok === false
                ? ('error' as const)
                : ('completed' as const)
            : tc.status,
        ...(tc.inputSummary !== undefined ? { inputSummary: tc.inputSummary } : {}),
        ...(tc.rawInput !== undefined ? { rawInput: tc.rawInput } : {}),
        ...(tc.ok !== undefined ? { ok: tc.ok } : {}),
        ...(tc.outputSummary !== undefined ? { outputSummary: tc.outputSummary } : {}),
        ...(tc.rawOutput !== undefined ? { rawOutput: tc.rawOutput } : {}),
        ...(tc.durationMs !== undefined ? { durationMs: tc.durationMs } : {}),
      }));

      // If the session was deleted while this turn was aborting, exit cleanly without
      // writing back to removed SQLite rows or recreating its JSONL transcript.
      if (!this.deps.store.getSession(session.id)) {
        return {
          turnId,
          workerId: worker.id,
          text: fullText,
          reasoning: reasoning || null,
          thinkingTokens,
          thinkingDurationMs,
          ...(finalSteps.length > 0 ? { steps: finalSteps } : {}),
          ...(completedToolCalls.length > 0 ? { toolCalls: completedToolCalls } : {}),
          aborted: true,
          commitSha: null,
          diffSummary: null,
          memoryInjected,
        };
      }

      const finishedAt = new Date(finalizeNowMs).toISOString();
      const durationMs = finalizeNowMs - startedAtMs;
      const currentWorker = currentWorkerPreCheck;

      let turnCommitSha: string | null = null;
      let turnDiffSummary: TurnDiffSummary | null = null;

      if (isAbortedRun) {
        aborted = true;
        if (currentWorker && currentWorker.status !== 'cancelled') {
          this.deps.store.updateWorker({
            workerId: worker.id,
            status: 'cancelled',
            finishedAt,
            durationMs,
          });
        }
        const abortedAfterRunSess = this.deps.store.updateSession({
          sessionId: session.id,
          status: 'aborted',
          externalSessionId,
          lastActivityAt: finishedAt,
        });
        this.publishSessionUpdated(abortedAfterRunSess);

        await this.deps.transcripts.append(session.id, {
          id: makeId('evt'),
          sessionId: session.id,
          timestamp: finishedAt,
          type: 'turn_assistant',
          turnId,
          content: fullText,
          reasoning: reasoning || null,
          ...(thinkingTokens !== null ? { thinkingTokens } : {}),
          ...(thinkingDurationMs !== null ? { thinkingDurationMs } : {}),
          ...(finalSteps.length > 0 ? { steps: finalSteps } : {}),
          harnessId,
          modelId,
          thinkingLevel: session.thinkingLevel,
          aborted: true,
          ...(wasInterrupted ? { interrupted: true } : {}),
          memoryInjected,
        });
      } else if (errorMessage) {
        this.deps.store.updateWorker({
          workerId: worker.id,
          status: 'failed',
          finishedAt,
          durationMs,
          errorMessage,
        });
        const erroredIdleSess = this.deps.store.updateSession({
          sessionId: session.id,
          status: 'idle',
          externalSessionId,
          lastActivityAt: finishedAt,
        });
        this.publishSessionUpdated(erroredIdleSess);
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
        this.deps.eventBus.publish(
          {
            type: 'session.error',
            sessionId: session.id,
            turnId,
            workerId: worker.id,
            level: 'error',
            message: errorMessage,
          },
          eventMeta,
        );
        throw new TinaError('INTERNAL_ERROR', errorMessage);
      } else {
        if (diffTargetDir) {
          const headAfter = await getGitHeadSha(diffTargetDir);
          const liveDiff = await summarizeWorktreeDiff({ worktreePath: diffTargetDir });
          if (liveDiff) {
            turnDiffSummary = liveDiff;
            if (headAfter && headAfter !== headBefore) {
              turnCommitSha = headAfter;
              turnDiffSummary = { ...liveDiff, commitSha: headAfter };
            }
          } else if (headAfter && headAfter !== headBefore) {
            turnCommitSha = headAfter;
            turnDiffSummary = await summarizeWorktreeDiff({
              worktreePath: diffTargetDir,
              commitSha: headAfter,
            });
          }
        }

        this.deps.store.updateWorker({
          workerId: worker.id,
          status: 'completed',
          finishedAt,
          durationMs,
          exitCode: 0,
        });
        const completedIdleSess = this.deps.store.updateSession({
          sessionId: session.id,
          status: 'idle',
          externalSessionId,
          lastActivityAt: finishedAt,
        });
        this.publishSessionUpdated(completedIdleSess);

        await this.deps.transcripts.append(session.id, {
          id: makeId('evt'),
          sessionId: session.id,
          timestamp: finishedAt,
          type: 'turn_assistant',
          turnId,
          content: fullText,
          reasoning: reasoning || null,
          ...(thinkingTokens !== null ? { thinkingTokens } : {}),
          ...(thinkingDurationMs !== null ? { thinkingDurationMs } : {}),
          ...(finalSteps.length > 0 ? { steps: finalSteps } : {}),
          harnessId,
          modelId,
          thinkingLevel: session.thinkingLevel,
          aborted: false,
          commitSha: turnCommitSha,
          diffSummary: turnDiffSummary,
          memoryInjected,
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
            ...(thinkingTokens !== null ? { thinkingTokens } : {}),
            ...(thinkingDurationMs !== null ? { thinkingDurationMs } : {}),
            ...(finalSteps.length > 0 ? { steps: finalSteps } : {}),
            commitSha: turnCommitSha,
            diffSummary: turnDiffSummary,
            memoryInjected,
          },
          eventMeta,
        );
      }

      return {
        turnId,
        workerId: worker.id,
        text: fullText,
        reasoning: reasoning || null,
        ...(thinkingTokens !== null ? { thinkingTokens } : {}),
        ...(thinkingDurationMs !== null ? { thinkingDurationMs } : {}),
        ...(finalSteps.length > 0 ? { steps: finalSteps } : {}),
        ...(completedToolCalls.length > 0 ? { toolCalls: completedToolCalls } : {}),
        aborted,
        ...(aborted && wasInterrupted ? { interrupted: true } : {}),
        commitSha: turnCommitSha,
        diffSummary: turnDiffSummary,
        memoryInjected,
        ...(hasUsage
          ? {
              usage: {
                inputTokens: usageTotals.inputTokens,
                outputTokens: usageTotals.outputTokens,
                ...(thinkingTokens !== null ? { thinkingTokens } : {}),
                estimatedCostUsd: usageTotals.estimatedCostUsd,
              },
            }
          : {}),
      };
    } finally {
      releaseActiveRun();
      activeRun.resolveCompletion();
    }
  }

  // ---------------------------------------------------------------------------
  // Atomic Zero-Token Cancellation (Stop) & Safe Session Deletion
  // ---------------------------------------------------------------------------

  hasActiveRun(sessionId: string): boolean {
    return this.activeRuns.has(sessionId);
  }

  async deleteSession(sessionId: string): Promise<boolean> {
    const existing = this.deps.store.getSession(sessionId);
    this.clearSessionQueue(sessionId, true);
    if (this.activeRuns.has(sessionId) || this.startingSessions.has(sessionId)) {
      await this.stopSession(sessionId, 'session_deleted', {
        cancelKind: 'system',
        waitForCompletion: true,
      });
    }
    this.pendingHandoffs.delete(sessionId);
    const deleted = this.deps.store.deleteSession(sessionId);
    if (deleted) {
      this.publishSessionDeleted(sessionId, {
        botId: existing?.botId,
        itemId: existing?.itemId ?? null,
      });
    }
    return deleted;
  }

  /**
   * Atomically stops all active worker subprocesses, clears pending FIFO queues,
   * and cleans runtime locks for every session owned by `botId` before deleting
   * the Bot record from SQLite.
   */
  async deleteBot(botId: string): Promise<boolean> {
    const existing = this.deps.store.getBot(botId);
    if (!existing) {
      throw new TinaError('NOT_FOUND', `Bot not found: ${botId}`);
    }
    if (
      existing.isSystem ||
      existing.id === TINA_SYSTEM_BOT_ID ||
      existing.slug === TINA_SYSTEM_BOT_SLUG
    ) {
      throw new TinaError(
        'FORBIDDEN',
        'Built-in coordinator Bot Tina cannot be deleted',
      );
    }

    const ownedSessions = this.deps.store.listSessions({
      botId,
      includeArchived: true,
    });
    const sessionIds = new Set(ownedSessions.map((s) => s.id));

    for (const [runningSessionId] of this.activeRuns) {
      const sess = this.deps.store.getSession(runningSessionId);
      if (sess?.botId === botId) {
        sessionIds.add(runningSessionId);
      }
    }

    for (const sessionId of sessionIds) {
      this.clearSessionQueue(sessionId, true);
      if (this.activeRuns.has(sessionId) || this.startingSessions.has(sessionId)) {
        await this.stopSession(sessionId, 'bot_deleted', {
          cancelKind: 'system',
          waitForCompletion: true,
        });
      }
      this.pendingHandoffs.delete(sessionId);
    }

    const deleted = this.deps.store.deleteBot(botId);
    if (deleted) {
      this.deps.eventBus.publish({ type: 'bot.deleted', botId }, { botId });
    }
    return deleted;
  }

  async stopSession(
    sessionId: string,
    reason = 'user_stop',
    options?: { cancelKind?: CancelKind; waitForCompletion?: boolean },
  ): Promise<{ stopped: boolean; workerIds: string[] }> {
    const active = this.activeRuns.get(sessionId);
    if (!active) {
      if (this.startingSessions.has(sessionId)) {
        this.cancelledStartingSessions.add(sessionId);
        return { stopped: true, workerIds: [] };
      }
      return { stopped: false, workerIds: [] };
    }

    const cancelKind: CancelKind = options?.cancelKind ?? 'manual_stop';

    if (!active.stopPromise) {
      active.cancelled = true;
      active.cancelReason = reason;
      active.cancelKind = cancelKind;
      active.stopPromise = (async () => {
        try {
          active.controller.abort();
          if (active.handle) {
            await active.handle.abort(reason);
          } else if (active.startPromise) {
            await active.startPromise;
            const startedHandle = (active as ActiveRun).handle;
            if (startedHandle) {
              await startedHandle.abort(reason);
            }
          }

          // Wait for executeTurn to flush partial JSONL (thinking/tools/partialText)
          // and persist externalSessionId before returning or launching an interrupt turn.
          await active.completionPromise;

          const now = new Date().toISOString();
          const session = this.deps.store.getSession(sessionId);
          if (this.deps.store.getWorker(active.workerId)) {
            this.deps.store.updateWorker({
              workerId: active.workerId,
              status: 'cancelled',
              finishedAt: now,
              errorMessage: reason,
            });
          }
          if (session) {
            const stoppedSess = this.deps.store.updateSession({
              sessionId,
              status: 'aborted',
              lastActivityAt: now,
            });
            this.publishSessionUpdated(stoppedSess);
            await this.deps.transcripts.append(sessionId, {
              id: makeId('evt'),
              sessionId,
              timestamp: now,
              type: 'system_note',
              level: 'warning',
              message: `Worker ${active.workerId} cancelled (${reason})`,
            });
          }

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
              ...(cancelKind === 'interrupt_now' ? { interrupted: true } : {}),
              ...(active.finalSteps && active.finalSteps.length > 0
                ? { steps: active.finalSteps }
                : {}),
            },
            meta,
          );
        } finally {
          if (this.activeRuns.get(sessionId) === active) {
            this.activeRuns.delete(sessionId);
          }
          if (this.workerToSession.get(active.workerId) === sessionId) {
            this.workerToSession.delete(active.workerId);
          }
        }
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
    wait?: boolean;
    async?: boolean;
    maxHops?: number;
    tokenBudget?: number;
    tokensHint?: number;
  }): Promise<{
    tripped: boolean;
    hop: BotHop;
    approval?: Approval;
    targetSession?: Session;
    workerId?: string;
    status?: 'started' | 'queued' | 'steered' | 'completed' | 'idle';
    async?: boolean;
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

    const storedGuardrails = this.deps.store.getStoredGuardrailOverrides();
    const maxHops =
      input.maxHops ??
      storedGuardrails.maxHops ??
      fromBot.maxHops ??
      DEFAULT_BOT_HOP_MAX_DEPTH;
    const tokenBudget =
      input.tokenBudget ??
      storedGuardrails.tokenBudget ??
      fromBot.tokenBudget ??
      DEFAULT_BOT_HOP_TOKEN_BUDGET;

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
      wait: input.wait,
      async: input.async,
      _dispatchContext: {
        fromBotId: fromBot.id,
        fromBotName: fromBot.name,
        reason: input.reason,
      },
      _onTurnSettled: ({ turn, error }) => {
        if (this.disposed) return;
        const settledTokens = turn?.usage
          ? turn.usage.inputTokens + turn.usage.outputTokens
          : input.tokensHint ?? 0;
        try {
          this.deps.store.updateBotHop({
            hopId: hop.id,
            tokensUsed: settledTokens,
            cumulativeTokens: stats.effectiveTokens + settledTokens,
            status: error ? 'failed' : turn?.aborted ? 'cancelled' : 'completed',
            resolvedAt: new Date().toISOString(),
          });
        } catch {
          // Ignore update races during shutdown.
        }
      },
    });

    if (dispatched.async) {
      const runningHop = this.deps.store.updateBotHop({
        hopId: hop.id,
        toSessionId: dispatched.session.id,
        status: 'running',
      });
      return {
        tripped: false,
        hop: runningHop,
        targetSession: dispatched.session,
        ...(dispatched.workerId ? { workerId: dispatched.workerId } : {}),
        ...(dispatched.status ? { status: dispatched.status } : {}),
        async: true,
      };
    }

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
      ...(dispatched.workerId ? { workerId: dispatched.workerId } : {}),
      ...(dispatched.status ? { status: dispatched.status } : {}),
      async: false,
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

    this.addItemEvent({
      itemId: updatedItem.id,
      kind: 'approval_created',
      authorRole:
        (input.botId ?? TINA_SYSTEM_BOT_ID) === TINA_SYSTEM_BOT_ID ? 'tina' : 'bot',
      authorBotId: input.botId ?? TINA_SYSTEM_BOT_ID,
      linkedSessionId: input.sessionId ?? null,
      content: `需要你拍板：${approval.title}\n${approval.prompt}`,
      metadata: {
        approvalId: approval.id,
        title: approval.title,
        kind: approval.kind,
      },
    });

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

    const chosenLabels =
      resolved.selectedOptionIds.length > 0
        ? resolved.selectedOptionIds.map(
            (oid) => resolved.options.find((o) => o.id === oid)?.label ?? oid,
          )
        : [
            resolved.options.find((o) => o.id === resolved.selectedOptionId)?.label ??
              resolved.selectedOptionId ??
              resolved.status,
          ];
    const chosenLabel = chosenLabels.join('、');
    const noteSuffix = resolved.userNote?.trim()
      ? `（备注：${resolved.userNote.trim()}）`
      : '';

    this.addItemEvent({
      itemId: updatedItem.id,
      kind: 'approval_resolved',
      authorRole: 'owner',
      authorBotId: null,
      linkedSessionId: resolved.sessionId ?? null,
      content: `已拍板「${resolved.title}」：选择「${chosenLabel}」${noteSuffix}`,
      metadata: {
        approvalId: resolved.id,
        selectedOptionId: resolved.selectedOptionId,
        selectedOptionIds: resolved.selectedOptionIds,
        chosenLabel,
        ...(resolved.userNote ? { userNote: resolved.userNote } : {}),
      },
    });

    this.enqueueSilentTinaWakeForItem({
      itemId: updatedItem.id,
      trigger: 'approval_resolved',
      approval: resolved,
      chosenLabel,
    });

    return { approval: resolved, item: updatedItem };
  }

  cancelApproval(
    approvalId: string,
    reason?: string,
  ): { approval: Approval; item?: Item } {
    const cancelled = this.deps.store.cancelApproval(approvalId, reason);
    const currentItem = this.deps.store.getItem(cancelled.itemId);

    const remainingPending = this.deps.store.listApprovals({
      itemId: cancelled.itemId,
      status: 'pending',
    });

    let updatedItem: Item | undefined = currentItem ?? undefined;
    const shouldRestoreInProgress =
      remainingPending.length === 0 && currentItem?.status === 'needs_you';

    if (shouldRestoreInProgress && currentItem) {
      updatedItem = this.deps.store.updateItem({
        itemId: currentItem.id,
        expectedVersion: currentItem.version,
        status: 'in_progress',
      });
    }

    const meta = {
      itemId: cancelled.itemId,
      sessionId: cancelled.sessionId ?? undefined,
      botId: cancelled.botId,
    };

    this.deps.eventBus.publish({ type: 'approval.cancelled', approval: cancelled }, meta);
    this.deps.eventBus.publish({ type: 'approval.updated', approval: cancelled }, meta);

    if (updatedItem && currentItem && updatedItem.version !== currentItem.version) {
      this.deps.eventBus.publish({ type: 'item.updated', item: updatedItem }, meta);
    }

    if (currentItem) {
      const reasonSuffix = reason?.trim() ? `（原因：${reason.trim()}）` : '';
      const eventContent = shouldRestoreInProgress
        ? `审批「${cancelled.title}」已取消${reasonSuffix}，待办已恢复为进行中`
        : `审批「${cancelled.title}」已取消${reasonSuffix}`;
      this.addItemEvent({
        itemId: currentItem.id,
        kind: 'status_changed',
        authorRole: 'system',
        authorBotId: null,
        linkedSessionId: cancelled.sessionId ?? null,
        content: eventContent,
        metadata: {
          approvalId: cancelled.id,
          approvalStatus: cancelled.status,
          ...(shouldRestoreInProgress
            ? { fromStatus: 'needs_you', toStatus: 'in_progress' }
            : {}),
          ...(reason?.trim() ? { reason: reason.trim() } : {}),
        },
      });
    }

    return {
      approval: cancelled,
      ...(updatedItem ? { item: updatedItem } : {}),
    };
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

    this.publishSessionCreated(childSession);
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

  /**
   * Validates that a target harness is both registered and currently installed/available.
   * Uses the registered adapter's `probe()` (so unit tests injecting mock adapters stay
   * available without requiring real CLI binaries on disk).
   */
  async assertHarnessAvailable(harnessId: HarnessId): Promise<HarnessDescriptor> {
    const adapter = this.deps.harnesses.get(harnessId);
    if (!adapter) {
      throw new TinaError(
        'HARNESS_UNAVAILABLE',
        `Target harness "${harnessId}" is not registered`,
      );
    }

    const cached = this.cachedHarnesses?.find((d) => d.id === harnessId);
    if (cached?.available) {
      return cached;
    }

    const probed = await adapter.probe();
    if (!probed.available) {
      throw new TinaError(
        'VALIDATION_ERROR',
        `Target harness "${harnessId}" is not installed or unavailable`,
      );
    }
    return probed;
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
    await this.assertHarnessAvailable(input.harnessId);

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

    const resolvedTarget = await this.resolveEffectiveHarnessAndModel({
      requestedHarnessId: input.harnessId,
      requestedModelId: input.modelId,
    });

    const updated = this.deps.store.updateSession({
      sessionId: existing.id,
      harnessId: input.harnessId,
      modelId: resolvedTarget.modelId,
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
    const filterEnv = this.deps.scanOptions?.env ?? process.env;
    if (!forceRescan && this.cachedHarnesses) {
      return filterVisibleHarnesses(this.cachedHarnesses, filterEnv);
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
    return filterVisibleHarnesses(this.cachedHarnesses, filterEnv);
  }

  async listHarnessModels(harnessId?: HarnessId): Promise<HarnessModelDescriptor[]> {
    const harnesses = await this.scanHarnesses(false);
    const filtered = harnessId
      ? harnesses.filter((h) => h.id === harnessId)
      : harnesses;
    return filtered.flatMap((h) => h.models);
  }

  // ---------------------------------------------------------------------------
  // Git Worktree Lifecycle (Create, List, Status, Safe Cleanup)
  // ---------------------------------------------------------------------------

  async createWorktree(input: {
    repoPath?: string;
    projectId?: string;
    itemId?: string | null;
    sessionId?: string | null;
    workerId?: string | null;
    slug?: string;
    baseRef?: string;
  }): Promise<{
    worktree: WorktreeInfo;
    session: Session | null;
    worker: Worker | null;
  }> {
    let session = input.sessionId ? this.deps.store.getSession(input.sessionId) : null;
    if (input.sessionId && !session) {
      throw new TinaError('NOT_FOUND', `Session not found: ${input.sessionId}`);
    }

    let worker = input.workerId ? this.deps.store.getWorker(input.workerId) : null;
    if (input.workerId && !worker) {
      throw new TinaError('NOT_FOUND', `Worker not found: ${input.workerId}`);
    }

    const resolvedItemId = input.itemId ?? session?.itemId ?? worker?.itemId ?? null;
    const item = resolvedItemId ? this.deps.store.getItem(resolvedItemId) : null;
    const resolvedProjectId =
      input.projectId ?? session?.projectId ?? item?.projectId ?? null;
    const project = resolvedProjectId
      ? this.deps.store.getProject(resolvedProjectId)
      : null;

    const repoPath = input.repoPath ?? session?.repoPath ?? project?.rootPath;
    if (!repoPath) {
      throw new TinaError(
        'VALIDATION_ERROR',
        'repoPath or a linked projectId is required to create a Git worktree',
      );
    }

    const bot = session
      ? this.deps.store.getBot(session.botId)
      : worker
        ? this.deps.store.getBot(worker.botId)
        : null;

    const worktree = await this.deps.worktrees.createWorktree({
      repoPath,
      itemId: resolvedItemId,
      sessionId: session?.id ?? null,
      workerId: worker?.id ?? null,
      slug: input.slug ?? item?.title ?? bot?.slug ?? 'work',
      baseRef: input.baseRef ?? project?.defaultBranch,
    });

    if (session) {
      session = this.deps.store.updateSession({
        sessionId: session.id,
        worktreePath: worktree.worktreePath,
        branchName: worktree.branchName,
        repoPath: worktree.repoPath,
        baseRef: worktree.baseRef,
      });
      this.publishSessionUpdated(session);
    }

    if (worker) {
      worker = this.deps.store.updateWorker({
        workerId: worker.id,
        worktreePath: worktree.worktreePath,
        branchName: worktree.branchName,
        repoPath: worktree.repoPath,
        baseRef: worktree.baseRef,
      });
    }

    this.deps.eventBus.publish(
      { type: 'worktree.created', worktree },
      {
        sessionId: session?.id,
        itemId: resolvedItemId ?? undefined,
        botId: session?.botId ?? worker?.botId,
      },
    );

    return { worktree, session, worker };
  }

  async listWorktrees(filter?: {
    repoPath?: string;
    projectId?: string;
    itemId?: string;
    sessionId?: string;
  }): Promise<WorktreeInfo[]> {
    const project = filter?.projectId
      ? this.deps.store.getProject(filter.projectId)
      : null;
    const filterRepoPath = filter?.repoPath
      ? await fs.realpath(path.resolve(filter.repoPath)).catch(() => path.resolve(filter.repoPath!))
      : project?.rootPath
        ? await fs.realpath(path.resolve(project.rootPath)).catch(() => path.resolve(project.rootPath))
        : null;

    const sessions = this.deps.store.listSessions({
      itemId: filter?.itemId,
      includeArchived: true,
    });
    const workers = this.deps.store.listWorkers();
    const latestWorkerBySession = new Map<string, Worker>();
    for (const w of workers) {
      if (!latestWorkerBySession.has(w.sessionId)) {
        latestWorkerBySession.set(w.sessionId, w);
      }
    }

    const byPath = new Map<string, WorktreeInfo>();

    for (const s of sessions) {
      if (filter?.sessionId && s.id !== filter.sessionId) continue;
      if (!s.worktreePath) continue;

      const resolvedWt = path.resolve(s.worktreePath);
      const sRepo = s.repoPath
        ? await fs.realpath(path.resolve(s.repoPath)).catch(() => path.resolve(s.repoPath!))
        : null;
      if (filterRepoPath && sRepo && sRepo !== filterRepoPath) continue;
      if (filterRepoPath && !sRepo) continue;

      const exists = await fs
        .access(resolvedWt)
        .then(() => true)
        .catch(() => false);
      const headSha = exists ? await getGitHeadSha(resolvedWt) : null;
      const w = latestWorkerBySession.get(s.id);

      byPath.set(resolvedWt, {
        worktreePath: resolvedWt,
        branchName: s.branchName ?? '',
        repoPath: sRepo ?? s.repoPath ?? '',
        baseRef: s.baseRef ?? 'main',
        headSha,
        itemId: s.itemId,
        sessionId: s.id,
        workerId: w?.id ?? null,
        slug: sanitizeWorktreeSlug(path.basename(resolvedWt)),
        exists,
        createdAt: s.createdAt,
      });
    }

    if (filterRepoPath && !filter?.itemId && !filter?.sessionId) {
      const liveEntries = await this.deps.worktrees.listGitWorktrees(filterRepoPath);
      for (const entry of liveEntries) {
        const canonical = await fs
          .realpath(entry.worktreePath)
          .catch(() => path.resolve(entry.worktreePath));
        if (canonical === filterRepoPath) continue;
        if (byPath.has(canonical)) continue;
        byPath.set(canonical, {
          worktreePath: canonical,
          branchName: entry.branchName ?? '',
          repoPath: filterRepoPath,
          baseRef: project?.defaultBranch ?? 'main',
          headSha: entry.headSha,
          itemId: null,
          sessionId: null,
          workerId: null,
          slug: sanitizeWorktreeSlug(path.basename(canonical)),
          exists: true,
          createdAt: new Date().toISOString(),
        });
      }
    }

    return Array.from(byPath.values());
  }

  async getWorktreeStatus(input: {
    worktreePath?: string;
    sessionId?: string;
  }): Promise<WorktreeStatusSummary> {
    const session = input.sessionId ? this.deps.store.getSession(input.sessionId) : null;
    if (input.sessionId && !session) {
      throw new TinaError('NOT_FOUND', `Session not found: ${input.sessionId}`);
    }

    const worktreePath = input.worktreePath ?? session?.worktreePath;
    if (!worktreePath) {
      throw new TinaError(
        'VALIDATION_ERROR',
        'worktreePath or a sessionId with a bound worktree is required',
      );
    }

    return this.deps.worktrees.getWorktreeStatus({
      worktreePath,
      repoPath: session?.repoPath ?? null,
      baseRef: session?.baseRef ?? null,
    });
  }

  private async clearCleanedWorktreeReferences(worktreePath: string): Promise<Session[]> {
    const resolved = path.resolve(worktreePath);
    const real = await resolveRealPathSafe(resolved);
    const { updatedSessions } = this.deps.store.clearWorktreeReferences([
      worktreePath,
      resolved,
      real,
    ]);
    for (const updated of updatedSessions) {
      this.publishSessionUpdated(updated);
    }
    return updatedSessions;
  }

  async cleanupWorktree(input: {
    worktreePath?: string;
    sessionId?: string;
    deleteBranchIfMerged?: boolean;
    forceDeleteBranch?: boolean;
    forceRemoveDirty?: boolean;
  }): Promise<WorktreeCleanupResult> {
    const session = input.sessionId ? this.deps.store.getSession(input.sessionId) : null;
    if (input.sessionId && !session) {
      throw new TinaError('NOT_FOUND', `Session not found: ${input.sessionId}`);
    }

    const worktreePath = input.worktreePath ?? session?.worktreePath;
    if (!worktreePath) {
      throw new TinaError(
        'VALIDATION_ERROR',
        'worktreePath or a sessionId with a bound worktree is required',
      );
    }

    const cleanup = await this.deps.worktrees.cleanupWorktree({
      worktreePath,
      repoPath: session?.repoPath ?? null,
      branchName: session?.branchName ?? null,
      baseRef: session?.baseRef ?? null,
      deleteBranchIfMerged: input.deleteBranchIfMerged,
      forceDeleteBranch: input.forceDeleteBranch,
      forceRemoveDirty: input.forceRemoveDirty,
    });

    const stillExists = await fs
      .access(path.resolve(worktreePath))
      .then(() => true)
      .catch(() => false);
    if (cleanup.removedWorktree || !stillExists) {
      await this.clearCleanedWorktreeReferences(worktreePath);
    }

    this.deps.eventBus.publish(
      {
        type: 'worktree.cleaned',
        cleanup,
        sessionId: session?.id ?? null,
        itemId: session?.itemId ?? null,
      },
      {
        sessionId: session?.id,
        itemId: session?.itemId ?? undefined,
        botId: session?.botId,
      },
    );

    return cleanup;
  }

  // ---------------------------------------------------------------------------
  // Item Close Lifecycle (Safe Worktree Cleanup + Memory Distillation; Never Auto-Archive Sessions)
  // ---------------------------------------------------------------------------

  async closeItem(input: {
    itemId: string;
    expectedVersion?: number;
    status?: 'done' | 'cancelled';
    deleteBranchIfMerged?: boolean;
    forceDeleteBranch?: boolean;
    distillMemory?: boolean;
  }): Promise<ItemCloseResult> {
    const existing = this.deps.store.getItem(input.itemId);
    if (!existing) {
      throw new TinaError('NOT_FOUND', `Item not found: ${input.itemId}`);
    }

    const targetStatus = input.status ?? 'done';
    const expectedVersion = input.expectedVersion ?? existing.version;
    const updatedItem =
      existing.status === targetStatus && input.expectedVersion === undefined
        ? existing
        : this.deps.store.updateItem({
            itemId: existing.id,
            expectedVersion,
            status: targetStatus,
          });

    if (updatedItem.version !== existing.version) {
      this.deps.eventBus.publish(
        { type: 'item.updated', item: updatedItem },
        { itemId: updatedItem.id },
      );
      if (existing.status !== updatedItem.status) {
        this.addItemEvent({
          itemId: updatedItem.id,
          kind: 'status_changed',
          authorRole: 'system',
          content: `状态变更：${formatItemStatusLabel(existing.status)} → ${formatItemStatusLabel(updatedItem.status)}`,
          metadata: {
            fromStatus: existing.status,
            toStatus: updatedItem.status,
          },
        });
      }
    }

    const itemSessions = this.deps.store.listSessions({
      itemId: updatedItem.id,
      includeArchived: true,
    });

    // Closing an Item never auto-archives any Bot session: sessions remain idle and reusable.
    const archivedSessions: Session[] = [];
    const seenWorktrees = new Set<string>();
    const worktreeCleanups: WorktreeCleanupResult[] = [];
    const now = new Date().toISOString();

    for (const sess of itemSessions) {
      this.clearSessionQueue(sess.id);
      if (this.activeRuns.has(sess.id)) {
        await this.stopSession(sess.id, `item_${targetStatus}`, { cancelKind: 'system' });
      }

      const latestSess = this.deps.store.getSession(sess.id) ?? sess;
      if (latestSess.status !== 'idle' && latestSess.status !== 'archived') {
        const idleSess = this.deps.store.updateSession({
          sessionId: latestSess.id,
          status: 'idle',
          lastActivityAt: now,
        });
        this.publishSessionUpdated(idleSess);
      }

      if (
        sess.worktreePath &&
        this.deps.worktrees.isManagedWorktreePath(sess.worktreePath)
      ) {
        const normalizedWt = path.resolve(sess.worktreePath);
        if (!seenWorktrees.has(normalizedWt)) {
          seenWorktrees.add(normalizedWt);
          const cleanup = await this.deps.worktrees.cleanupWorktree({
            worktreePath: normalizedWt,
            repoPath: sess.repoPath ?? null,
            branchName: sess.branchName ?? null,
            baseRef: sess.baseRef ?? null,
            deleteBranchIfMerged: input.deleteBranchIfMerged,
            forceDeleteBranch: input.forceDeleteBranch,
          });
          const wtStillExists = await fs
            .access(normalizedWt)
            .then(() => true)
            .catch(() => false);
          if (cleanup.removedWorktree || !wtStillExists) {
            await this.clearCleanedWorktreeReferences(normalizedWt);
          }
          worktreeCleanups.push(cleanup);
          this.deps.eventBus.publish(
            {
              type: 'worktree.cleaned',
              cleanup,
              sessionId: sess.id,
              itemId: updatedItem.id,
            },
            { sessionId: sess.id, itemId: updatedItem.id, botId: sess.botId },
          );
        }
      }
    }

    let distillation = {
      itemId: updatedItem.id,
      writes: [] as ItemCloseResult['distillation']['writes'],
      addedCount: 0,
      skippedDuplicateCount: 0,
    };

    if (input.distillMemory !== false) {
      const project = updatedItem.projectId
        ? this.deps.store.getProject(updatedItem.projectId)
        : null;
      const itemApprovals = this.deps.store.listApprovals({ itemId: updatedItem.id });
      const sessionsWithTurns = await Promise.all(
        itemSessions.map(async (session) => ({
          session,
          bot: this.deps.store.getBot(session.botId),
          turns: await this.deps.transcripts.readActiveTurns(session.id),
        })),
      );

      distillation = await distillItemMemory({
        item: updatedItem,
        project,
        approvals: itemApprovals,
        sessions: sessionsWithTurns,
        memoryStore: this.deps.memory,
      });

      this.deps.eventBus.publish(
        {
          type: 'memory.distilled',
          itemId: updatedItem.id,
          writes: distillation.writes,
          addedCount: distillation.addedCount,
          skippedDuplicateCount: distillation.skippedDuplicateCount,
        },
        { itemId: updatedItem.id },
      );
    }

    return {
      item: updatedItem,
      archivedSessions,
      worktreeCleanups,
      distillation,
    };
  }

  async completeWorker(input: {
    workerId: string;
    exitCode?: number;
    errorMessage?: string | null;
    closeItem?: boolean;
    cleanupWorktree?: boolean;
    deleteBranchIfMerged?: boolean;
    forceDeleteBranch?: boolean;
  }): Promise<{
    worker: Worker;
    itemClose: ItemCloseResult | null;
    worktreeCleanup: WorktreeCleanupResult | null;
  }> {
    const existing = this.deps.store.getWorker(input.workerId);
    if (!existing) {
      throw new TinaError('NOT_FOUND', `Worker not found: ${input.workerId}`);
    }

    const now = new Date().toISOString();
    const exitCode = input.exitCode ?? 0;
    const status = exitCode === 0 && !input.errorMessage ? 'completed' : 'failed';

    const worker = this.deps.store.updateWorker({
      workerId: existing.id,
      status,
      finishedAt: existing.finishedAt ?? now,
      exitCode,
      errorMessage: input.errorMessage ?? existing.errorMessage,
    });

    this.deps.eventBus.publish(
      {
        type: 'worker.status',
        workerId: worker.id,
        sessionId: worker.sessionId,
        status: worker.status,
        exitCode: worker.exitCode,
        errorMessage: worker.errorMessage,
      },
      {
        sessionId: worker.sessionId,
        itemId: worker.itemId ?? undefined,
        botId: worker.botId,
      },
    );

    let itemClose: ItemCloseResult | null = null;
    let worktreeCleanup: WorktreeCleanupResult | null = null;

    if (input.closeItem && worker.itemId) {
      itemClose = await this.closeItem({
        itemId: worker.itemId,
        deleteBranchIfMerged: input.deleteBranchIfMerged,
        forceDeleteBranch: input.forceDeleteBranch,
      });
      worktreeCleanup = itemClose.worktreeCleanups[0] ?? null;
    } else if (
      input.cleanupWorktree &&
      worker.worktreePath &&
      this.deps.worktrees.isManagedWorktreePath(worker.worktreePath)
    ) {
      worktreeCleanup = await this.cleanupWorktree({
        worktreePath: worker.worktreePath,
        sessionId: worker.sessionId,
        deleteBranchIfMerged: input.deleteBranchIfMerged,
        forceDeleteBranch: input.forceDeleteBranch,
      });
    }

    return { worker, itemClose, worktreeCleanup };
  }

  // ---------------------------------------------------------------------------
  // Explicit Manual Session Rollover (`sessions.rollover` — never auto-triggered)
  // ---------------------------------------------------------------------------

  async rolloverSession(input?: {
    sessionId?: string;
    reason?: SessionRolloverReason;
    title?: string;
  }): Promise<SessionRolloverResult> {
    let target: Session | null = null;
    if (input?.sessionId) {
      target = this.deps.store.getSession(input.sessionId);
      if (!target) {
        throw new TinaError('NOT_FOUND', `Session not found: ${input.sessionId}`);
      }
    } else {
      const homeSessions = this.deps.store.listSessions({
        botId: TINA_SYSTEM_BOT_ID,
        kind: 'bot_main',
        includeArchived: false,
      });
      target = homeSessions[0] ?? null;
      if (!target) {
        throw new TinaError(
          'NOT_FOUND',
          'No active Tina Home session found to roll over',
        );
      }
    }

    if (target.status === 'archived') {
      throw new TinaError(
        'CONFLICT',
        `Session ${target.id} is already archived`,
      );
    }

    this.clearSessionQueue(target.id);
    if (this.activeRuns.has(target.id)) {
      await this.stopSession(target.id, 'session_rollover', { cancelKind: 'system' });
    }

    const reason: SessionRolloverReason = input?.reason ?? 'manual';

    // Collect all active Items (`needs_you`, `in_progress`, `waiting`)
    const allItems = this.deps.store.listItems();
    const statusOrder: Record<string, number> = {
      needs_you: 0,
      in_progress: 1,
      waiting: 2,
    };
    const activeItems = allItems
      .filter(
        (it) =>
          it.status === 'needs_you' ||
          it.status === 'in_progress' ||
          it.status === 'waiting',
      )
      .sort((a, b) => (statusOrder[a.status] ?? 9) - (statusOrder[b.status] ?? 9));

    const pendingApprovals = this.deps.store.listApprovals({ status: 'pending' });
    const pendingByItem = new Map<string, number>();
    for (const appr of pendingApprovals) {
      pendingByItem.set(appr.itemId, (pendingByItem.get(appr.itemId) ?? 0) + 1);
    }

    const summaryLines: string[] = [
      `Rolled over from session ${target.id} (reason: ${reason}).`,
    ];
    if (activeItems.length === 0) {
      summaryLines.push('Active items: none. Ready for new tasks.');
    } else {
      summaryLines.push(`Active items (${activeItems.length}):`);
      for (const item of activeItems) {
        const pendingCount = pendingByItem.get(item.id) ?? 0;
        const pendingTag =
          pendingCount > 0
            ? ` [${pendingCount} pending ${pendingCount === 1 ? 'approval' : 'approvals'}]`
            : '';
        const summaryPart = item.summary?.trim() ? ` — ${item.summary.trim()}` : '';
        summaryLines.push(
          `- [${item.status}] ${item.title} (${item.id})${summaryPart}${pendingTag}`,
        );
      }
    }
    const handoffSummary = summaryLines.join('\n');

    const now = new Date().toISOString();
    const nextTitle = input?.title ?? computeNextHomeTitle(target.title);

    const newSession = this.deps.store.createSession({
      botId: target.botId,
      itemId: null,
      projectId: target.projectId,
      kind: target.kind,
      title: nextTitle,
      harnessId: target.harnessId,
      modelId: target.modelId,
      thinkingLevel: target.thinkingLevel,
      worktreePath: target.worktreePath,
      branchName: target.branchName,
      repoPath: target.repoPath ?? null,
      baseRef: target.baseRef ?? null,
      parentSessionId: target.id,
      handoffSummary,
    });

    // Archive old Home session cleanly (JSONL preserved on disk)
    const archivedSession = this.deps.store.updateSession({
      sessionId: target.id,
      status: 'archived',
      archivedAt: now,
      lastActivityAt: now,
    });
    await this.deps.transcripts.append(archivedSession.id, {
      id: makeId('evt'),
      sessionId: archivedSession.id,
      timestamp: now,
      type: 'system_note',
      level: 'info',
      message: `Archived via rollover (${reason}) -> continued in ${newSession.id}`,
    });

    // Initialize clean new Home session JSONL with opening active-items handoff context
    await this.deps.transcripts.append(newSession.id, {
      id: makeId('evt'),
      sessionId: newSession.id,
      timestamp: now,
      type: 'session_header',
      botId: newSession.botId,
      itemId: null,
      parentSessionId: archivedSession.id,
      forkFromTurnId: null,
    });
    await this.deps.transcripts.append(newSession.id, {
      id: makeId('evt'),
      sessionId: newSession.id,
      timestamp: now,
      type: 'rollover_context',
      fromSessionId: archivedSession.id,
      reason,
      summary: handoffSummary,
      activeItems: activeItems.map((it) => ({
        id: it.id,
        title: it.title,
        status: it.status,
        priority: it.priority,
      })),
    });

    this.deps.eventBus.publish(
      {
        type: 'session.archived',
        session: archivedSession,
        itemId: null,
        reason: `rollover_${reason}`,
      },
      { sessionId: archivedSession.id, botId: archivedSession.botId },
    );

    this.deps.eventBus.publish(
      {
        type: 'session.rolled_over',
        archivedSession,
        newSession,
        reason,
        activeItemsIncluded: activeItems.length,
        handoffSummary,
      },
      { sessionId: newSession.id, botId: newSession.botId },
    );

    return {
      archivedSession,
      newSession,
      reason,
      activeItemsIncluded: activeItems.length,
      handoffSummary,
    };
  }
}

function computeNextHomeTitle(previousTitle: string | null): string {
  const base = (previousTitle ?? 'Tina · Main').trim();
  const match = /^(.*?)(?:\s+#(\d+))?$/.exec(base);
  const prefix = match?.[1]?.trim() || 'Tina · Main';
  const currentNum = match?.[2] ? Number.parseInt(match[2], 10) : 1;
  return `${prefix} #${currentNum + 1}`;
}

function inferItemEventAuthorRole(
  kind: ItemEventKind,
  authorBotId: string | null,
): ItemEventAuthorRole {
  switch (kind) {
    case 'owner_comment':
      return 'owner';
    case 'tina_reply':
      return 'tina';
    case 'created':
    case 'status_changed':
      return 'system';
    default:
      if (authorBotId === TINA_SYSTEM_BOT_ID) return 'tina';
      if (authorBotId) return 'bot';
      return 'system';
  }
}

function formatItemStatusLabel(status: ItemStatus): string {
  switch (status) {
    case 'needs_you':
      return '待拍板 (needs_you)';
    case 'in_progress':
      return '进行中 (in_progress)';
    case 'waiting':
      return '等待中 (waiting)';
    case 'done':
      return '已完成 (done)';
    case 'failed':
      return '失败 (failed)';
    case 'cancelled':
      return '已取消 (cancelled)';
  }
}

function buildSilentItemWakePrompt(input: {
  item: Item;
  project: { name: string; rootPath: string; defaultBranch: string } | null;
  recentEvents: ItemEvent[];
  linkedSessions: Session[];
  botNameById: Map<string, string>;
  trigger: 'owner_comment' | 'approval_resolved' | 'specialist_completed';
  ownerComment?: string;
  attachments?: Array<{ path: string; mimeType?: string }>;
  approval?: Approval;
  chosenLabel?: string;
  specialistBotId?: string;
  specialistBotName?: string;
  specialistSessionId?: string;
  specialistWorkerId?: string;
  deliverableSummary?: string;
}): string {
  const lines: string[] = [
    '[SILENT ITEM WAKE — DO NOT SPAM MAIN CHAT]',
    '',
    'You were woken silently by the control plane to handle an update on a specific Item.',
    '',
    '## Item Context',
    `- Item ID: ${input.item.id}`,
    `- Title: ${input.item.title}`,
    `- Status: ${input.item.status} (version: ${input.item.version}, priority: ${input.item.priority})`,
  ];

  if (input.item.summary) {
    lines.push(`- Summary: ${input.item.summary}`);
  }
  if (input.project) {
    lines.push(
      `- Project: ${input.project.name} (${input.project.rootPath}, branch: ${input.project.defaultBranch})`,
    );
  }

  if (input.linkedSessions.length > 0) {
    lines.push('', '## Linked Specialist Work Sessions');
    for (const s of input.linkedSessions) {
      const botName = input.botNameById.get(s.botId) ?? s.botId;
      const wt = s.worktreePath ? `, worktree: ${s.worktreePath}` : '';
      lines.push(`- ${botName} (${s.botId}) -> session \`${s.id}\` [${s.status}${wt}]`);
    }
  }

  if (input.recentEvents.length > 0) {
    lines.push('', '## Recent Item Timeline');
    for (const ev of input.recentEvents) {
      const actor =
        ev.authorBotId && input.botNameById.has(ev.authorBotId)
          ? `${ev.authorRole}:${input.botNameById.get(ev.authorBotId)}`
          : ev.authorRole;
      const sessTag = ev.linkedSessionId ? ` [session:${ev.linkedSessionId}]` : '';
      const snippet =
        ev.content.length > 360 ? `${ev.content.slice(0, 360)}...` : ev.content;
      lines.push(`- [${ev.createdAt}] (${ev.kind} / ${actor}${sessTag}) ${snippet}`);
    }
  }

  lines.push('', '## New Trigger');
  if (input.trigger === 'owner_comment') {
    lines.push('The owner just posted a comment / instruction on this Item:');
    lines.push(input.ownerComment ?? '');
    if (input.attachments && input.attachments.length > 0) {
      lines.push('', '<attached_files>');
      for (const att of input.attachments) {
        lines.push(`- ${att.path}${att.mimeType ? ` (${att.mimeType})` : ''}`);
      }
      lines.push('</attached_files>');
    }
  } else if (input.trigger === 'specialist_completed') {
    lines.push(
      `Specialist Bot "${input.specialistBotName ?? input.specialistBotId ?? 'Specialist'}" just finished a background turn on this Item:`,
      `- Specialist Bot: ${input.specialistBotName ?? input.specialistBotId ?? 'Specialist'} (${input.specialistBotId ?? 'unknown'})`,
      `- Specialist Session ID: ${input.specialistSessionId ?? 'unknown'}`,
      ...(input.specialistWorkerId ? [`- Worker ID: ${input.specialistWorkerId}`] : []),
      `- Item Status: ${input.item.status} (version: ${input.item.version})`,
      '',
      'The control plane has ALREADY persisted the specialist deliverable to this Item timeline (`kind: "deliverable"`).',
      '',
      '### Deliverable Summary',
      input.deliverableSummary ?? '(see specialist session for details)',
    );
  } else {
    lines.push(
      `The owner just resolved a Needs you decision card on this Item:`,
      `- Approval: ${input.approval?.title ?? 'Decision'}`,
      `- Chosen option: ${input.chosenLabel ?? input.approval?.selectedOptionId ?? 'resolved'}`,
    );
    if (input.approval?.userNote?.trim()) {
      lines.push(`- Owner note: ${input.approval.userNote.trim()}`);
    }
  }

  lines.push(
    '',
    '## Silent Execution Instructions',
    ...(input.trigger === 'specialist_completed'
      ? [
          '- Review the specialist deliverable and verify whether the Item acceptance criteria are met.',
          '- If complete, close or update the Item (`items.close` / `items.update`) and reply concisely with an acceptance wrap-up (your final text is automatically persisted as `tina_reply` on this Item unless you explicitly call `items.addEvent` with `kind: "tina_reply"`).',
          '- If follow-up fixes or owner input are needed, dispatch the next step (`sessions.dispatch`) or create a `Needs you` approval card (`approvals.create`).',
          '- NEVER duplicate `dispatched` or `deliverable` events, and NEVER paste long reports into the main chat (`Tina · Main`).',
        ]
      : [
          '- If the owner is asking for status, details, explanation, or next steps, answer concisely in Markdown directly. The control plane will automatically persist your final text as a `tina_reply` on this Item (unless you explicitly call `items.addEvent` with `kind: "tina_reply"`).',
          '- If code changes, specialist work, or reopening a `done` Item are required, call the local control plane RPC (`items.update`, `sessions.dispatch`, `bots.hop`, `items.addEvent`) to advance the work and report back concisely.',
          '- NEVER post duplicate replies into the main chat (`Tina · Main`) for this silent wake.',
        ]),
  );

  return lines.join('\n');
}
