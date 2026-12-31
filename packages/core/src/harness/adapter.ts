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

export interface HarnessModelDescriptor {
  id: string;
  harnessId: HarnessId;
  displayName: string;
  contextWindow?: number;
  supportsThinking: boolean;
  defaultThinkingLevel?: ThinkingLevel;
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
    }
  | {
      type: 'tool_output';
      toolCallId: string;
      chunk: string;
    }
  | {
      type: 'tool_end';
      toolCallId: string;
      ok: boolean;
      output?: unknown;
    }
  | {
      type: 'usage';
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
      estimatedCostUsd?: number;
    }
  | {
      type: 'turn_completed';
      finalText?: string;
      externalSessionId?: string;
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
 * (`agy`, `dsh`, `claude`, `codex`, and community plugins).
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

  /** Optional custom formatter for cross-engine handoff prompts. */
  buildHandoffPrompt?(context: CrossEngineHandoffContext): string;
}
