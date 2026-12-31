import type { HarnessId, IsoTimestamp, ThinkingLevel } from '../domain/types.js';
import type { MemoryInjectionBundle } from '../memory/paths.js';
import type { TranscriptTurnSummary } from '../transcript/jsonl.js';

export interface HarnessCapabilities {
  /** Whether the CLI natively resumes an external session ID. */
  nativeResume: boolean;
  /** Whether the model can be changed between turns without losing context. */
  hotModelSwitch: boolean;
  /** Emits incremental token/event streams. */
  streaming: boolean;
  /** Supports configurable reasoning / thinking depth. */
  thinkingLevels: ThinkingLevel[];
  /** Emits structured JSON events (NDJSON / JSON-RPC) rather than raw TTY text. */
  structuredEvents: boolean;
  /** Respects an explicit cwd / Git worktree boundary. */
  worktreeAware: boolean;
}

export interface HarnessModelEffortOption {
  level: string;
  label: string;
  resolvedModelId?: string;
}

export interface HarnessModelDescriptor {
  id: string;
  harnessId: HarnessId;
  /** Logical provider / harness group ID (e.g. 'agy', 'dsh', 'codex', 'claude', or provider key). */
  providerId?: string;
  /** Canonical base model ID shared across effort variants. */
  baseModelId?: string;
  displayName: string;
  /** Optional provider identifier (used by multi-provider harnesses such as dsh). */
  provider?: string;
  contextWindow?: number;
  supportsThinking: boolean;
  defaultThinkingLevel?: ThinkingLevel;
  /** Structured effort levels supported by this model (empty array when fixed/unsupported). */
  efforts?: HarnessModelEffortOption[];
  /** Optional list of reasoning effort levels explicitly supported by this model. */
  supportedThinkingLevels?: string[];
  tags?: string[];
}

export interface HarnessDescriptor {
  id: HarnessId;
  name: string;
  binaryPath: string | null;
  version: string | null;
  available: boolean;
  capabilities: HarnessCapabilities;
  models: HarnessModelDescriptor[];
  scannedAt: IsoTimestamp;
}

export type HarnessStreamEvent =
  | {
      type: 'turn_started';
      externalSessionId?: string;
    }
  | {
      type: 'text_delta';
      text: string;
    }
  | {
      type: 'reasoning_delta';
      text: string;
    }
  | {
      type: 'tool_start';
      toolCallId: string;
      toolName: string;
      input?: unknown;
      inputSummary?: string;
    }
  | {
      type: 'tool_output';
      toolCallId: string;
      chunk: string;
    }
  | {
      type: 'tool_end';
      toolCallId: string;
      toolName?: string;
      ok: boolean;
      output?: unknown;
      outputSummary?: string;
      durationMs?: number;
    }
  | {
      type: 'usage';
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
      thinkingTokens?: number;
      estimatedCostUsd?: number;
    }
  | {
      type: 'turn_completed';
      finalText?: string;
      externalSessionId?: string;
      thinkingTokens?: number;
      thinkingDurationMs?: number;
    }
  | {
      type: 'error';
      message: string;
      code?: string;
      recoverable?: boolean;
    }
  | {
      type: 'aborted';
      reason: string;
    };

/**
 * Lossless cross-engine handoff payload synthesized from the session's
 * append-only JSONL transcript, Git worktree state, and 3-layer memory bundle
 * whenever the user switches between different Harnesses mid-session.
 */
export interface CrossEngineHandoffContext {
  sessionId: string;
  previousHarnessId: HarnessId;
  targetHarnessId: HarnessId;
  worktreePath: string | null;
  branchName: string | null;
  gitStatusSummary: string | null;
  gitDiffStat: string | null;
  recentTurns: TranscriptTurnSummary[];
  memory: MemoryInjectionBundle;
  generatedAt: IsoTimestamp;
}

export interface HarnessRunInput {
  sessionId: string;
  turnId: string;
  botId: string;
  itemId: string | null;
  prompt: string;
  systemPrompt?: string;
  modelId: string;
  thinkingLevel: ThinkingLevel;
  cwd: string;
  /** Present when continuing an existing native harness session. */
  externalSessionId?: string | null;
  /** Present when switching from a different harness in the same Tina session. */
  handoffContext?: CrossEngineHandoffContext | null;
  /** Three-layer Markdown memory injected at session/turn bootstrap. */
  memory?: MemoryInjectionBundle;
  /** AbortSignal wired directly to the control-plane zero-token stop command. */
  signal: AbortSignal;
}

export interface HarnessRunHandle {
  pid?: number;
  events: AsyncIterable<HarnessStreamEvent>;
  abort(reason?: string): Promise<void>;
}

/**
 * Unified abstraction implemented by every local CLI harness adapter
 * (`agy`, `dsh`, `claude`, `codex`, and test/community adapters).
 */
export interface HarnessAdapter {
  readonly id: HarnessId;
  readonly displayName: string;

  /** Inspects local PATH / installation locations and returns harness metadata. */
  probe(): Promise<HarnessDescriptor>;

  /** Returns the available models exposed by this harness. */
  listModels(): Promise<HarnessModelDescriptor[]>;

  /** Returns true if an external session identifier can be resumed natively. */
  supportsNativeResume(externalSessionId: string): boolean;

  /** Spawns or connects to the harness to execute one turn and stream events. */
  run(input: HarnessRunInput): Promise<HarnessRunHandle>;

  /** Optional flag indicating whether this adapter supports native mid-turn steering. */
  readonly supportsMidTurnSteer?: boolean;

  /**
   * Optional native mid-turn steering hook for harnesses supporting bidirectional steer.
   * Returns true if steered in-place; false falls back to atomic interrupt + resume.
   */
  steer?(input: {
    externalSessionId?: string;
    prompt: string;
    attachments?: string[];
  }): Promise<boolean>;

  /** Optional custom formatter for cross-engine handoff prompts. */
  buildHandoffPrompt?(context: CrossEngineHandoffContext): string;
}

/**
 * Default formatter turning a CrossEngineHandoffContext into a compact,
 * high-signal handoff block prepended to the first turn on the new harness.
 */
export function formatCrossEngineHandoffPrompt(
  context: CrossEngineHandoffContext,
): string {
  const sections: string[] = [
    `<tina_handoff from="${context.previousHarnessId}" to="${context.targetHarnessId}" session="${context.sessionId}">`,
    'You are seamlessly continuing an existing Tina ADE session switched from another engine.',
  ];

  if (context.worktreePath || context.branchName || context.gitStatusSummary || context.gitDiffStat) {
    const gitLines: string[] = ['## Workspace State'];
    if (context.worktreePath) gitLines.push(`- Worktree: ${context.worktreePath}`);
    if (context.branchName) gitLines.push(`- Branch: ${context.branchName}`);
    if (context.gitStatusSummary) {
      gitLines.push(`- git status --short:\n\`\`\`\n${context.gitStatusSummary}\n\`\`\``);
    }
    if (context.gitDiffStat) {
      gitLines.push(`- git diff --stat:\n\`\`\`\n${context.gitDiffStat}\n\`\`\``);
    }
    sections.push(gitLines.join('\n'));
  }

  const conversationalTurns = context.recentTurns.filter(
    (turn) => turn.role === 'user' || turn.role === 'assistant',
  );
  if (conversationalTurns.length > 0) {
    const turnLines = conversationalTurns.map(
      (turn) => `- [${turn.turnId}][${turn.role}] ${turn.content}`,
    );
    sections.push(`## Active Conversation History\n${turnLines.join('\n')}`);
  }

  sections.push('</tina_handoff>');
  return sections.join('\n\n');
}
