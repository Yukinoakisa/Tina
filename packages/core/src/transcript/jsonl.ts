import type {
  HarnessId,
  IsoTimestamp,
  MemoryInjectionSummary,
  SessionRolloverReason,
  ThinkingLevel,
  ToolCallRecord,
  TurnDiffSummary,
  TurnStep,
  TurnThinkingStep,
  TurnToolsStep,
} from '../domain/types.js';

export interface TranscriptBaseEntry {
  id: string;
  sessionId: string;
  timestamp: IsoTimestamp;
}

export interface SessionHeaderEntry extends TranscriptBaseEntry {
  type: 'session_header';
  botId: string;
  itemId: string | null;
  parentSessionId: string | null;
  forkFromTurnId: string | null;
}

export interface TurnUserEntry extends TranscriptBaseEntry {
  type: 'turn_user';
  turnId: string;
  content: string;
  sourceSessionId?: string | null;
  attachments?: Array<{ path: string; mimeType?: string }>;
}

export interface TurnAssistantEntry extends TranscriptBaseEntry {
  type: 'turn_assistant';
  turnId: string;
  content: string;
  reasoning?: string | null;
  thinkingTokens?: number | null;
  thinkingDurationMs?: number | null;
  steps?: TurnStep[];
  harnessId: HarnessId;
  modelId: string;
  thinkingLevel: ThinkingLevel;
  aborted?: boolean;
  interrupted?: boolean;
  commitSha?: string | null;
  diffSummary?: TurnDiffSummary | null;
  memoryInjected?: MemoryInjectionSummary | null;
}

export interface ToolCallEntry extends TranscriptBaseEntry {
  type: 'tool_call';
  turnId: string;
  stepId?: string;
  toolCallId: string;
  toolName: string;
  inputSummary?: string;
  rawInput?: unknown;
}

export interface ToolResultEntry extends TranscriptBaseEntry {
  type: 'tool_result';
  turnId: string;
  stepId?: string;
  toolCallId: string;
  toolName?: string;
  ok: boolean;
  outputSummary?: string;
  rawOutput?: unknown;
  durationMs?: number;
}

export interface ModelSwitchEntry extends TranscriptBaseEntry {
  type: 'model_switch';
  fromHarnessId: HarnessId | null;
  fromModelId: string | null;
  toHarnessId: HarnessId;
  toModelId: string;
  thinkingLevel: ThinkingLevel;
}

export interface HandoffEntry extends TranscriptBaseEntry {
  type: 'handoff';
  fromHarnessId: HarnessId;
  toHarnessId: HarnessId;
  summary: string;
}

/**
 * Append-only rewind marker.
 * History is never mutated in place: rewinding appends a marker pointing
 * back to `targetTurnId`, and readers reconstruct the active turn timeline.
 */
export interface RewindMarkerEntry extends TranscriptBaseEntry {
  type: 'rewind_marker';
  targetTurnId: string;
  reason?: string;
}

/**
 * Append-only fork marker recording that a child session branched off from
 * `fromTurnId`.
 */
export interface ForkMarkerEntry extends TranscriptBaseEntry {
  type: 'fork_marker';
  fromTurnId: string;
  childSessionId: string;
}

export interface ApprovalCardEntry extends TranscriptBaseEntry {
  type: 'approval_card';
  approvalId: string;
  title: string;
  status: string;
  selectedOptionId?: string | null;
}

export interface SystemNoteEntry extends TranscriptBaseEntry {
  type: 'system_note';
  level: 'info' | 'warning' | 'error';
  message: string;
}

export interface RolloverContextEntry extends TranscriptBaseEntry {
  type: 'rollover_context';
  fromSessionId: string;
  reason: SessionRolloverReason;
  summary: string;
  activeItems: Array<{
    id: string;
    title: string;
    status: string;
    priority: string;
  }>;
}

export type TranscriptEntry =
  | SessionHeaderEntry
  | TurnUserEntry
  | TurnAssistantEntry
  | ToolCallEntry
  | ToolResultEntry
  | ModelSwitchEntry
  | HandoffEntry
  | RewindMarkerEntry
  | ForkMarkerEntry
  | ApprovalCardEntry
  | SystemNoteEntry
  | RolloverContextEntry;

export interface RewindOperation {
  sessionId: string;
  targetTurnId: string;
  reason?: string;
}

export interface ForkOperation {
  sourceSessionId: string;
  fromTurnId: string;
  newSessionId: string;
  title?: string;
}

export type TranscriptToolCallSummary = ToolCallRecord;

export interface TranscriptTurnSummary {
  turnId: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  timestamp: IsoTimestamp;
  level?: 'info' | 'warning' | 'error';
  reasoning?: string | null;
  thinkingTokens?: number | null;
  thinkingDurationMs?: number | null;
  steps?: TurnStep[];
  harnessId?: HarnessId;
  modelId?: string;
  thinkingLevel?: ThinkingLevel;
  aborted?: boolean;
  interrupted?: boolean;
  commitSha?: string | null;
  diffSummary?: TurnDiffSummary | null;
  memoryInjected?: MemoryInjectionSummary | null;
  sourceSessionId?: string | null;
  attachments?: Array<{ path: string; mimeType?: string }>;
  toolCalls?: TranscriptToolCallSummary[];
}

/**
 * Synthesizes an ordered `[thinking?, tools?]` step array for legacy JSONL turns
 * persisted before chronological `steps` were recorded.
 */
export function synthesizeLegacyTurnSteps(input: {
  reasoning?: string | null;
  thinkingTokens?: number | null;
  thinkingDurationMs?: number | null;
  toolCalls?: readonly ToolCallRecord[];
  timestamp?: IsoTimestamp;
  aborted?: boolean;
  interrupted?: boolean;
}): TurnStep[] {
  const steps: TurnStep[] = [];
  const ts = input.timestamp ?? new Date(0).toISOString();
  const hasReasoningText = Boolean(input.reasoning && input.reasoning.trim().length > 0);
  const hasThinkingTokens =
    typeof input.thinkingTokens === 'number' && input.thinkingTokens > 0;

  const wasCancelled = Boolean(input.interrupted || input.aborted);

  if (hasReasoningText || hasThinkingTokens) {
    const step: TurnThinkingStep = {
      id: `step_${steps.length + 1}`,
      kind: 'thinking',
      content: input.reasoning ?? '',
      ...(hasThinkingTokens ? { thinkingTokens: input.thinkingTokens! } : {}),
      startedAt: ts,
      endedAt: ts,
      ...(typeof input.thinkingDurationMs === 'number' && input.thinkingDurationMs > 0
        ? { durationMs: input.thinkingDurationMs }
        : {}),
      status: wasCancelled ? 'interrupted' : 'completed',
    };
    steps.push(step);
  }

  if (input.toolCalls && input.toolCalls.length > 0) {
    const normalizedCalls: ToolCallRecord[] = input.toolCalls.map((tc) => ({
      ...tc,
      status:
        tc.status && tc.status !== 'running'
          ? tc.status
          : wasCancelled
            ? 'interrupted'
            : tc.ok === false
              ? 'error'
              : 'completed',
    }));
    const hasFailure = normalizedCalls.some(
      (tc) => tc.status === 'error' || tc.ok === false,
    );
    const hasInterrupted =
      wasCancelled || normalizedCalls.some((tc) => tc.status === 'interrupted');
    const totalMs = normalizedCalls.reduce((acc, tc) => acc + (tc.durationMs ?? 0), 0);
    const step: TurnToolsStep = {
      id: `step_${steps.length + 1}`,
      kind: 'tools',
      toolCalls: normalizedCalls,
      startedAt: ts,
      endedAt: ts,
      ...(totalMs > 0 ? { durationMs: totalMs } : {}),
      status: hasInterrupted
        ? 'interrupted'
        : hasFailure
          ? 'failed'
          : 'completed',
    };
    steps.push(step);
  }

  return steps;
}

function normalizePersistedSteps(
  rawSteps: readonly TurnStep[],
  toolCallsById: Map<string, ToolCallRecord>,
  wasInterrupted: boolean,
  wasAborted: boolean,
): TurnStep[] {
  return rawSteps.map((step): TurnStep => {
    if (step.kind === 'thinking') {
      const normalizedStatus =
        step.status === 'running'
          ? wasInterrupted || wasAborted
            ? 'interrupted'
            : 'completed'
          : step.status;
      return {
        ...step,
        status: normalizedStatus,
      };
    }

    const normalizedCalls: ToolCallRecord[] = step.toolCalls.map((tc) => {
      const fallback = toolCallsById.get(tc.toolCallId);
      const merged: ToolCallRecord = {
        ...(fallback ?? {}),
        ...tc,
        ...(tc.rawInput !== undefined
          ? { rawInput: tc.rawInput }
          : fallback?.rawInput !== undefined
            ? { rawInput: fallback.rawInput }
            : {}),
        ...(tc.rawOutput !== undefined
          ? { rawOutput: tc.rawOutput }
          : fallback?.rawOutput !== undefined
            ? { rawOutput: fallback.rawOutput }
            : {}),
      };
      const callStatus =
        merged.status && merged.status !== 'running'
          ? merged.status
          : wasInterrupted || wasAborted
            ? 'interrupted'
            : merged.ok === false
              ? 'error'
              : 'completed';
      return {
        ...merged,
        status: callStatus,
      };
    });

    const hasFailure = normalizedCalls.some(
      (tc) => tc.status === 'error' || tc.ok === false,
    );
    const hasInterrupted = normalizedCalls.some((tc) => tc.status === 'interrupted');
    const stepStatus = hasInterrupted
      ? 'interrupted'
      : step.status === 'running'
        ? wasInterrupted || wasAborted
          ? 'interrupted'
          : hasFailure
            ? 'failed'
            : 'completed'
        : step.status;

    return {
      ...step,
      toolCalls: normalizedCalls,
      status: stepStatus,
    };
  });
}

export function serializeTranscriptEntry(entry: TranscriptEntry): string {
  return `${JSON.stringify(entry)}\n`;
}

export function parseTranscriptJsonl(raw: string): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    entries.push(JSON.parse(trimmed) as TranscriptEntry);
  }
  return entries;
}

/**
 * Reconstructs the active turn timeline from an append-only JSONL stream by
 * honoring `rewind_marker` records without deleting historical entries.
 */
export function reconstructActiveTurns(
  entries: readonly TranscriptEntry[],
): TranscriptTurnSummary[] {
  const active: TranscriptTurnSummary[] = [];
  const toolCallsByTurn = new Map<string, TranscriptToolCallSummary[]>();

  for (const entry of entries) {
    if (entry.type === 'tool_call') {
      const list = toolCallsByTurn.get(entry.turnId) ?? [];
      const existing = list.find((item) => item.toolCallId === entry.toolCallId);
      if (existing) {
        existing.toolName = entry.toolName || existing.toolName;
        if (entry.inputSummary !== undefined) existing.inputSummary = entry.inputSummary;
        if (entry.rawInput !== undefined) existing.rawInput = entry.rawInput;
      } else {
        list.push({
          toolCallId: entry.toolCallId,
          toolName: entry.toolName,
          status: 'running',
          ...(entry.inputSummary !== undefined ? { inputSummary: entry.inputSummary } : {}),
          ...(entry.rawInput !== undefined ? { rawInput: entry.rawInput } : {}),
        });
      }
      toolCallsByTurn.set(entry.turnId, list);
    } else if (entry.type === 'tool_result') {
      const list = toolCallsByTurn.get(entry.turnId) ?? [];
      const match = list.find((item) => item.toolCallId === entry.toolCallId);
      if (match) {
        match.ok = entry.ok;
        match.status = entry.ok ? 'completed' : 'error';
        if (entry.toolName && (!match.toolName || match.toolName === 'tool')) {
          match.toolName = entry.toolName;
        }
        if (entry.outputSummary !== undefined) {
          match.outputSummary = entry.outputSummary;
        }
        if (entry.rawOutput !== undefined) {
          match.rawOutput = entry.rawOutput;
        }
        if (entry.durationMs !== undefined) {
          match.durationMs = entry.durationMs;
        }
      } else {
        list.push({
          toolCallId: entry.toolCallId,
          toolName: entry.toolName ?? 'tool',
          status: entry.ok ? 'completed' : 'error',
          ok: entry.ok,
          ...(entry.outputSummary !== undefined ? { outputSummary: entry.outputSummary } : {}),
          ...(entry.rawOutput !== undefined ? { rawOutput: entry.rawOutput } : {}),
          ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
        });
        toolCallsByTurn.set(entry.turnId, list);
      }
    } else if (entry.type === 'turn_user') {
      active.push({
        turnId: entry.turnId,
        role: 'user',
        content: entry.content,
        timestamp: entry.timestamp,
        ...(entry.sourceSessionId !== undefined
          ? { sourceSessionId: entry.sourceSessionId }
          : {}),
        ...(entry.attachments && entry.attachments.length > 0
          ? { attachments: entry.attachments }
          : {}),
      });
    } else if (entry.type === 'turn_assistant') {
      const wasCancelled = Boolean(entry.interrupted || entry.aborted);
      const rawCalls = toolCallsByTurn.get(entry.turnId);
      const calls = rawCalls?.map((call) => ({
        ...call,
        status:
          call.status && call.status !== 'running'
            ? call.status
            : wasCancelled
              ? ('interrupted' as const)
              : call.ok === false
                ? ('error' as const)
                : ('completed' as const),
      }));
      const toolCallsById = new Map<string, ToolCallRecord>(
        (calls ?? []).map((call) => [call.toolCallId, call]),
      );
      const steps: TurnStep[] =
        Array.isArray(entry.steps) && entry.steps.length > 0
          ? normalizePersistedSteps(
              entry.steps,
              toolCallsById,
              Boolean(entry.interrupted),
              Boolean(entry.aborted),
            )
          : synthesizeLegacyTurnSteps({
              reasoning: entry.reasoning,
              thinkingTokens: entry.thinkingTokens,
              thinkingDurationMs: entry.thinkingDurationMs,
              toolCalls: calls,
              timestamp: entry.timestamp,
              aborted: entry.aborted,
              interrupted: entry.interrupted,
            });
      active.push({
        turnId: entry.turnId,
        role: 'assistant',
        content: entry.content,
        timestamp: entry.timestamp,
        ...(entry.reasoning !== undefined ? { reasoning: entry.reasoning } : {}),
        ...(entry.thinkingTokens !== undefined
          ? { thinkingTokens: entry.thinkingTokens }
          : {}),
        ...(entry.thinkingDurationMs !== undefined
          ? { thinkingDurationMs: entry.thinkingDurationMs }
          : {}),
        ...(steps.length > 0 ? { steps } : {}),
        harnessId: entry.harnessId,
        modelId: entry.modelId,
        thinkingLevel: entry.thinkingLevel,
        ...(entry.aborted !== undefined ? { aborted: entry.aborted } : {}),
        ...(entry.interrupted !== undefined ? { interrupted: entry.interrupted } : {}),
        ...(entry.commitSha !== undefined ? { commitSha: entry.commitSha } : {}),
        ...(entry.diffSummary !== undefined ? { diffSummary: entry.diffSummary } : {}),
        ...(entry.memoryInjected !== undefined
          ? { memoryInjected: entry.memoryInjected }
          : {}),
        ...(calls && calls.length > 0 ? { toolCalls: calls } : {}),
      });
    } else if (entry.type === 'system_note' && entry.level === 'error') {
      active.push({
        turnId: entry.id,
        role: 'system',
        level: entry.level,
        content: entry.message,
        timestamp: entry.timestamp,
      });
    } else if (entry.type === 'rewind_marker') {
      let cutIndex = -1;
      for (let i = active.length - 1; i >= 0; i -= 1) {
        if (active[i]?.turnId === entry.targetTurnId) {
          cutIndex = i;
          break;
        }
      }
      if (cutIndex >= 0) {
        active.splice(cutIndex + 1);
      }
    }
  }

  return active;
}
