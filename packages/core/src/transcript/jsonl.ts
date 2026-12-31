import type {
  HarnessId,
  IsoTimestamp,
  MemoryInjectionSummary,
  SessionRolloverReason,
  ThinkingLevel,
  TurnDiffSummary,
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
  toolCallId: string;
  toolName: string;
  inputSummary?: string;
  rawInput?: unknown;
}

export interface ToolResultEntry extends TranscriptBaseEntry {
  type: 'tool_result';
  turnId: string;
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

export interface TranscriptToolCallSummary {
  toolCallId: string;
  toolName: string;
  status?: 'running' | 'completed' | 'error';
  inputSummary?: string;
  rawInput?: unknown;
  ok?: boolean;
  outputSummary?: string;
  rawOutput?: unknown;
  durationMs?: number;
}

export interface TranscriptTurnSummary {
  turnId: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  timestamp: IsoTimestamp;
  level?: 'info' | 'warning' | 'error';
  reasoning?: string | null;
  thinkingTokens?: number | null;
  thinkingDurationMs?: number | null;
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
      const rawCalls = toolCallsByTurn.get(entry.turnId);
      const calls = rawCalls?.map((call) => ({
        ...call,
        status:
          call.status && call.status !== 'running'
            ? call.status
            : call.ok === false
              ? ('error' as const)
              : ('completed' as const),
      }));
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
