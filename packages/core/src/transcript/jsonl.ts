import type { HarnessId, IsoTimestamp, ThinkingLevel } from '../domain/types.js';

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
  harnessId: HarnessId;
  modelId: string;
  thinkingLevel: ThinkingLevel;
  aborted?: boolean;
  commitSha?: string | null;
}

export interface ToolCallEntry extends TranscriptBaseEntry {
  type: 'tool_call';
  turnId: string;
  toolCallId: string;
  toolName: string;
  inputSummary?: string;
}

export interface ToolResultEntry extends TranscriptBaseEntry {
  type: 'tool_result';
  turnId: string;
  toolCallId: string;
  ok: boolean;
  outputSummary?: string;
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
  | SystemNoteEntry;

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

export interface TranscriptTurnSummary {
  turnId: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: IsoTimestamp;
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

  for (const entry of entries) {
    if (entry.type === 'turn_user') {
      active.push({
        turnId: entry.turnId,
        role: 'user',
        content: entry.content,
        timestamp: entry.timestamp,
      });
    } else if (entry.type === 'turn_assistant') {
      active.push({
        turnId: entry.turnId,
        role: 'assistant',
        content: entry.content,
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
