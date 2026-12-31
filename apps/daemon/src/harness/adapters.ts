import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  formatCrossEngineHandoffPrompt,
  TinaError,
  type CrossEngineHandoffContext,
  type HarnessAdapter,
  type HarnessDescriptor,
  type HarnessId,
  type HarnessModelDescriptor,
  type HarnessRunHandle,
  type HarnessRunInput,
  type HarnessStreamEvent,
  type ThinkingLevel,
} from '@tina/core';
import {
  AcpHandshakeError,
  computeAcpThinkingDurationMs,
  createAcpParseState,
  extractAcpPromptUsage,
  parseAcpSessionUpdate,
  pickAcpPermissionOption,
  startAcpTurn,
  stripAnsi,
  summarizeToolInput,
  summarizeToolOutput,
  truncateRawPayload,
} from './acp-client.js';
import {
  AGY_EFFORT_SUFFIX_RE,
  buildCleanChildEnv,
  buildEffortOptions,
  pickDefaultThinkingLevel,
  scanSingleHarness,
  type HarnessScanOptions,
} from './discovery.js';

export {
  AcpHandshakeError,
  computeAcpThinkingDurationMs,
  createAcpParseState,
  extractAcpPromptUsage,
  parseAcpSessionUpdate,
  pickAcpPermissionOption,
  startAcpTurn,
  summarizeToolInput,
  summarizeToolOutput,
  truncateRawPayload,
};

function createAbortedRunHandle(reason: string): HarnessRunHandle {
  const events = (async function* (): AsyncGenerator<HarnessStreamEvent> {
    yield { type: 'aborted', reason };
  })();
  return {
    events,
    abort: async () => undefined,
  };
}

function composeEffectivePrompt(input: HarnessRunInput): string {
  const parts: string[] = [];
  if (input.systemPrompt?.trim()) {
    parts.push(`<system_instructions>\n${input.systemPrompt.trim()}\n</system_instructions>`);
  }
  if (input.handoffContext) {
    parts.push(formatCrossEngineHandoffPrompt(input.handoffContext));
  }
  parts.push(input.prompt);
  return parts.join('\n\n');
}

/**
 * Kills a child process and its detached process group cleanly (SIGTERM -> SIGKILL).
 */
export async function terminateChildProcessTree(
  child: ChildProcess,
  graceMs = 400,
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  const pid = child.pid;
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
    child.once('close', () => resolve());
  });

  const sendSignal = (sig: NodeJS.Signals): void => {
    if (pid && process.platform !== 'win32') {
      try {
        process.kill(-pid, sig);
        return;
      } catch {
        // Fallback to killing the direct pid if process group is already gone.
      }
    }
    try {
      child.kill(sig);
    } catch {
      // Process already exited.
    }
  };

  sendSignal('SIGTERM');

  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      sendSignal('SIGKILL');
    }
  }, graceMs);
  timer.unref?.();

  await exited;
  clearTimeout(timer);

  // Best-effort sweep of any surviving grandchildren in the detached process group.
  if (pid && process.platform !== 'win32') {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // Process group already empty.
    }
  }
}

interface PreparedCliInvocation {
  args: string[];
  cleanup?: () => Promise<void>;
}

interface CliStreamAdapterConfig {
  id: HarnessId;
  displayName: string;
  scanOptions?: HarnessScanOptions;
  buildArgs?: (
    input: HarnessRunInput,
    effectivePrompt: string,
    descriptor: HarnessDescriptor,
  ) => string[];
  prepareInvocation?: (
    input: HarnessRunInput,
    effectivePrompt: string,
    descriptor: HarnessDescriptor,
  ) => Promise<PreparedCliInvocation>;
  parseJsonLine: (
    obj: Record<string, unknown>,
    state: StreamParseState,
  ) => HarnessStreamEvent[];
}

export interface StreamParseState {
  accumulatedText: string;
  externalSessionId?: string;
  emittedCompleted: boolean;
  emittedError: boolean;
  lastErrorMessage?: string;
  hasReasoning?: boolean;
  turnStartedAtMs?: number;
  thinkingStartMs?: number;
  thinkingEndMs?: number;
  firstNonThinkingMs?: number;
  thinkingTokens?: number;
  toolStartTimes?: Map<string, { toolName: string; startedAtMs: number }>;
}

function recordToolStart(
  state: StreamParseState,
  toolCallId: string,
  toolName: string,
  nowMs = Date.now(),
): void {
  if (!state.toolStartTimes) {
    state.toolStartTimes = new Map();
  }
  if (!state.toolStartTimes.has(toolCallId)) {
    state.toolStartTimes.set(toolCallId, { toolName, startedAtMs: nowMs });
  }
  if (state.firstNonThinkingMs === undefined) {
    state.firstNonThinkingMs = nowMs;
  }
  if (state.thinkingStartMs !== undefined && state.thinkingEndMs === undefined) {
    state.thinkingEndMs = nowMs;
  }
}

function consumeToolEndMeta(
  state: StreamParseState,
  toolCallId: string,
  explicitDurationMs?: number | null,
  nowMs = Date.now(),
): { toolName?: string; durationMs?: number } {
  const tracked = state.toolStartTimes?.get(toolCallId);
  if (tracked) {
    state.toolStartTimes?.delete(toolCallId);
  }
  const durationMs =
    typeof explicitDurationMs === 'number' && Number.isFinite(explicitDurationMs)
      ? Math.max(0, Math.round(explicitDurationMs))
      : tracked
        ? Math.max(0, nowMs - tracked.startedAtMs)
        : undefined;
  return {
    ...(tracked?.toolName ? { toolName: tracked.toolName } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

function noteReasoningChunk(state: StreamParseState, nowMs = Date.now()): void {
  if (state.thinkingStartMs === undefined) {
    state.thinkingStartMs = nowMs;
  }
  state.thinkingEndMs = nowMs;
  state.hasReasoning = true;
}

function computeStreamThinkingDurationMs(
  state: StreamParseState,
  nowMs = Date.now(),
): number | undefined {
  if (state.thinkingStartMs !== undefined) {
    const endMs = state.thinkingEndMs ?? state.firstNonThinkingMs ?? nowMs;
    return Math.max(1, endMs - state.thinkingStartMs);
  }
  if (typeof state.thinkingTokens === 'number' && state.thinkingTokens > 0) {
    const startMs = state.turnStartedAtMs ?? nowMs;
    const endMs = state.firstNonThinkingMs ?? nowMs;
    return Math.max(1, endMs - startMs);
  }
  return undefined;
}

class CliHarnessAdapter implements HarnessAdapter {
  readonly id: HarnessId;
  readonly displayName: string;

  constructor(private readonly cfg: CliStreamAdapterConfig) {
    this.id = cfg.id;
    this.displayName = cfg.displayName;
  }

  async probe(): Promise<HarnessDescriptor> {
    return scanSingleHarness(this.id, this.cfg.scanOptions);
  }

  async listModels(): Promise<HarnessModelDescriptor[]> {
    const desc = await this.probe();
    return desc.models;
  }

  supportsNativeResume(externalSessionId: string): boolean {
    return externalSessionId.trim().length > 0;
  }

  buildHandoffPrompt(context: CrossEngineHandoffContext): string {
    return formatCrossEngineHandoffPrompt(context);
  }

  async run(input: HarnessRunInput): Promise<HarnessRunHandle> {
    if (input.signal.aborted) {
      return createAbortedRunHandle('signal_already_aborted');
    }

    const desc = await this.probe();
    if (input.signal.aborted) {
      return createAbortedRunHandle('signal_aborted');
    }
    if (!desc.available || !desc.binaryPath) {
      throw new TinaError(
        'HARNESS_UNAVAILABLE',
        `Harness "${this.id}" is not installed or not executable on this machine`,
      );
    }

    const effectivePrompt = composeEffectivePrompt(input);
    const prepared: PreparedCliInvocation = this.cfg.prepareInvocation
      ? await this.cfg.prepareInvocation(input, effectivePrompt, desc)
      : {
          args: this.cfg.buildArgs
            ? this.cfg.buildArgs(input, effectivePrompt, desc)
            : [effectivePrompt],
        };

    let cleanedUp = false;
    const runCleanup = (): void => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (prepared.cleanup) {
        void prepared.cleanup().catch(() => undefined);
      }
    };

    if (input.signal.aborted) {
      runCleanup();
      return createAbortedRunHandle('signal_aborted');
    }

    let child: ChildProcess;
    try {
      child = spawn(desc.binaryPath, prepared.args, {
        cwd: input.cwd,
        env: buildCleanChildEnv(this.cfg.scanOptions?.env),
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
    } catch (err) {
      runCleanup();
      throw err;
    }

    let aborted = false;
    let abortReason = 'aborted';
    let abortPromise: Promise<void> | null = null;

    const abort = async (reason = 'user_stop'): Promise<void> => {
      if (!aborted) {
        aborted = true;
        abortReason = reason;
      }
      if (!abortPromise) {
        abortPromise = terminateChildProcessTree(child);
      }
      await abortPromise;
    };

    const onSignalAbort = (): void => {
      void abort('signal_aborted');
    };

    if (input.signal.aborted) {
      await abort('signal_already_aborted');
    } else {
      input.signal.addEventListener('abort', onSignalAbort, { once: true });
    }

    const events = this.streamChildEvents(
      child,
      () => aborted || input.signal.aborted,
      () => abortReason,
      () => {
        input.signal.removeEventListener('abort', onSignalAbort);
        runCleanup();
      },
    );

    return {
      pid: child.pid,
      events,
      abort,
    };
  }

  private async *streamChildEvents(
    child: ChildProcess,
    isAborted: () => boolean,
    getAbortReason: () => string,
    onCleanup: () => void,
  ): AsyncGenerator<HarnessStreamEvent> {
    const queue: HarnessStreamEvent[] = [];
    let notify: (() => void) | null = null;
    let finished = false;
    const state: StreamParseState = {
      accumulatedText: '',
      emittedCompleted: false,
      emittedError: false,
      turnStartedAtMs: Date.now(),
      toolStartTimes: new Map(),
    };
    const stderrChunks: string[] = [];

    const push = (ev: HarnessStreamEvent): void => {
      if (isAborted() && ev.type !== 'aborted') {
        return;
      }
      queue.push(ev);
      if (notify) {
        const wake = notify;
        notify = null;
        wake();
      }
    };

    const finish = (): void => {
      finished = true;
      if (notify) {
        const wake = notify;
        notify = null;
        wake();
      }
    };

    push({ type: 'turn_started' });

    let stdoutBuffer = '';
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (isAborted()) return;
      stdoutBuffer += chunk;
      let idx = stdoutBuffer.indexOf('\n');
      while (idx !== -1) {
        if (isAborted()) break;
        const line = stdoutBuffer.slice(0, idx).trim();
        stdoutBuffer = stdoutBuffer.slice(idx + 1);
        if (line.length > 0) {
          this.handleStdoutLine(line, state, push);
        }
        idx = stdoutBuffer.indexOf('\n');
      }
    });

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderrChunks.push(chunk);
    });

    child.on('error', (err) => {
      if (!isAborted()) {
        push({ type: 'error', message: err.message });
      }
      finish();
    });

    child.on('close', (code) => {
      if (!isAborted() && stdoutBuffer.trim().length > 0) {
        this.handleStdoutLine(stdoutBuffer.trim(), state, push);
      }

      if (isAborted()) {
        push({ type: 'aborted', reason: getAbortReason() });
      } else if (code !== 0 && !state.emittedCompleted && !state.emittedError) {
        const rawErr = stderrChunks.join('').trim() || state.accumulatedText.trim();
        const cleanErr = stripAnsi(rawErr) || `Process exited with code ${code}`;
        state.emittedError = true;
        push({ type: 'error', message: cleanErr, code: String(code ?? 'unknown') });
      } else if (!state.emittedCompleted && !state.emittedError) {
        state.emittedCompleted = true;
        const thinkingDurationMs = computeStreamThinkingDurationMs(state);
        push({
          type: 'turn_completed',
          finalText: state.accumulatedText,
          ...(state.externalSessionId
            ? { externalSessionId: state.externalSessionId }
            : {}),
          ...(state.thinkingTokens !== undefined
            ? { thinkingTokens: state.thinkingTokens }
            : {}),
          ...(thinkingDurationMs !== undefined ? { thinkingDurationMs } : {}),
        });
      }
      finish();
    });

    try {
      while (!finished || queue.length > 0) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => {
            notify = resolve;
          });
          continue;
        }
        const next = queue.shift();
        if (next) yield next;
      }
    } finally {
      onCleanup();
    }
  }

  private handleStdoutLine(
    line: string,
    state: StreamParseState,
    push: (ev: HarnessStreamEvent) => void,
  ): void {
    try {
      const parsed = JSON.parse(line) as unknown;
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        const mapped = this.cfg.parseJsonLine(
          parsed as Record<string, unknown>,
          state,
        );
        for (const ev of mapped) {
          if (ev.type === 'text_delta') {
            state.accumulatedText += ev.text;
          } else if (ev.type === 'turn_completed') {
            state.emittedCompleted = true;
          } else if (ev.type === 'error') {
            state.emittedError = true;
            state.lastErrorMessage = ev.message;
          }
          push(ev);
        }
        return;
      }
    } catch {
      // Non-JSON plain text fallback line
    }

    state.accumulatedText += line;
    push({ type: 'text_delta', text: line });
  }
}

export function parseClaudeJsonLine(
  obj: Record<string, unknown>,
  state: StreamParseState,
): HarnessStreamEvent[] {
  return parseStreamJsonCommon(obj, state);
}

function parseStreamJsonCommon(
  obj: Record<string, unknown>,
  state: StreamParseState,
): HarnessStreamEvent[] {
  const out: HarnessStreamEvent[] = [];
  const type = typeof obj['type'] === 'string' ? obj['type'] : '';

  const sessionCandidate =
    asString(obj['session_id']) ??
    asString(obj['sessionId']) ??
    asString(obj['conversation_id']) ??
    asString(obj['thread_id']);
  if (sessionCandidate) {
    state.externalSessionId = sessionCandidate;
  }

  if (type === 'stream_event') {
    const inner = asRecord(obj['event']);
    return inner ? parseStreamJsonCommon(inner, state) : out;
  }

  // Handle agy / claude style stream-json envelopes
  if (type === 'system' && sessionCandidate) {
    out.push({ type: 'turn_started', externalSessionId: sessionCandidate });
    return out;
  }

  if (type === 'assistant') {
    const msg = asRecord(obj['message']);
    const content = Array.isArray(msg?.['content']) ? msg['content'] : [];
    for (const block of content) {
      const b = asRecord(block);
      if (!b) continue;
      if (b['type'] === 'text' && typeof b['text'] === 'string' && b['text']) {
        if (state.firstNonThinkingMs === undefined) state.firstNonThinkingMs = Date.now();
        out.push({ type: 'text_delta', text: b['text'] });
      } else if (b['type'] === 'thinking' || b['type'] === 'reasoning') {
        const thought = asString(b['thinking']) ?? asString(b['text']);
        if (thought) {
          noteReasoningChunk(state);
          out.push({ type: 'reasoning_delta', text: thought });
        }
      } else if (b['type'] === 'tool_use') {
        const toolCallId = asString(b['id']) ?? 'tool';
        const toolName = asString(b['name']) ?? 'tool';
        const rawInput = b['input'];
        const inputSummary = summarizeToolInput(toolName, rawInput);
        recordToolStart(state, toolCallId, toolName);
        out.push({
          type: 'tool_start',
          toolCallId,
          toolName,
          ...(rawInput !== undefined ? { input: truncateRawPayload(rawInput) } : {}),
          ...(inputSummary ? { inputSummary } : {}),
        });
      }
    }
    const usage = extractUsage(msg?.['usage'] ?? obj['usage']);
    if (usage) {
      if (usage.type === 'usage' && usage.thinkingTokens !== undefined) {
        state.thinkingTokens = (state.thinkingTokens ?? 0) + usage.thinkingTokens;
      }
      out.push(usage);
    }
    return out;
  }

  if (type === 'user') {
    const msg = asRecord(obj['message']);
    const content = Array.isArray(msg?.['content']) ? msg['content'] : [];
    for (const block of content) {
      const b = asRecord(block);
      if (!b || b['type'] !== 'tool_result') continue;
      const toolCallId = asString(b['tool_use_id']) ?? asString(b['id']) ?? 'tool';
      const rawOutput = b['content'];
      const outputSummary = summarizeToolOutput(rawOutput);
      const endMeta = consumeToolEndMeta(state, toolCallId, asNumber(b['duration_ms']));
      out.push({
        type: 'tool_end',
        toolCallId,
        ...endMeta,
        ok: b['is_error'] !== true,
        ...(rawOutput !== undefined ? { output: truncateRawPayload(rawOutput) } : {}),
        ...(outputSummary ? { outputSummary } : {}),
      });
    }
    return out;
  }

  if (type === 'content_block_start') {
    const cb = asRecord(obj['content_block']);
    if (cb?.['type'] === 'tool_use') {
      const toolCallId = asString(cb['id']) ?? 'tool';
      const toolName = asString(cb['name']) ?? 'tool';
      const rawInput = cb['input'];
      const inputSummary = summarizeToolInput(toolName, rawInput);
      recordToolStart(state, toolCallId, toolName);
      out.push({
        type: 'tool_start',
        toolCallId,
        toolName,
        ...(rawInput !== undefined ? { input: truncateRawPayload(rawInput) } : {}),
        ...(inputSummary ? { inputSummary } : {}),
      });
    }
    return out;
  }

  if (type === 'content_block_delta') {
    const delta = asRecord(obj['delta']);
    if (delta?.['type'] === 'text_delta' && typeof delta['text'] === 'string') {
      if (state.firstNonThinkingMs === undefined) state.firstNonThinkingMs = Date.now();
      out.push({ type: 'text_delta', text: delta['text'] });
    } else if (
      delta?.['type'] === 'thinking_delta' &&
      typeof delta['thinking'] === 'string'
    ) {
      noteReasoningChunk(state);
      out.push({ type: 'reasoning_delta', text: delta['thinking'] });
    }
    return out;
  }

  if (type === 'result') {
    const usage = extractUsage(obj['usage']);
    if (usage) {
      if (usage.type === 'usage' && usage.thinkingTokens !== undefined) {
        state.thinkingTokens = (state.thinkingTokens ?? 0) + usage.thinkingTokens;
      }
      out.push(usage);
    }
    if (obj['is_error'] === true || asString(obj['subtype']) === 'error') {
      const errMsg =
        asString(obj['result']) ??
        asString(obj['error']) ??
        asString(obj['message']) ??
        'Harness returned an error';
      out.push({ type: 'error', message: errMsg });
      return out;
    }
    const resultText = asString(obj['result']);
    if (resultText && !state.accumulatedText) {
      out.push({ type: 'text_delta', text: resultText });
    }
    const thinkingDurationMs = computeStreamThinkingDurationMs(state);
    out.push({
      type: 'turn_completed',
      finalText: resultText ?? state.accumulatedText,
      ...(state.externalSessionId
        ? { externalSessionId: state.externalSessionId }
        : {}),
      ...(state.thinkingTokens !== undefined
        ? { thinkingTokens: state.thinkingTokens }
        : {}),
      ...(thinkingDurationMs !== undefined ? { thinkingDurationMs } : {}),
    });
    return out;
  }

  if (type === 'error') {
    const errObj = asRecord(obj['error']);
    out.push({
      type: 'error',
      message:
        asString(errObj?.['message']) ??
        asString(obj['message']) ??
        'Harness error',
    });
    return out;
  }

  // Generic text/delta fallback
  const directDelta = asString(obj['delta']) ?? asString(obj['text']);
  if (directDelta) {
    out.push({ type: 'text_delta', text: directDelta });
  }

  return out;
}

export function parseCodexJsonLine(
  obj: Record<string, unknown>,
  state: StreamParseState,
): HarnessStreamEvent[] {
  const out: HarnessStreamEvent[] = [];
  const type = asString(obj['type']) ?? '';

  if (type === 'thread.started') {
    const threadId = asString(obj['thread_id']);
    if (threadId) {
      state.externalSessionId = threadId;
      out.push({ type: 'turn_started', externalSessionId: threadId });
    }
    return out;
  }

  if (type === 'turn.started') {
    return out;
  }

  if (type === 'item.started') {
    const item = asRecord(obj['item']);
    const itemType = asString(item?.['type']);
    if (itemType === 'command_execution') {
      const toolCallId = asString(item?.['id']) ?? 'cmd';
      const rawInput = item?.['command'];
      const inputSummary = summarizeToolInput('command_execution', rawInput);
      recordToolStart(state, toolCallId, 'command_execution');
      out.push({
        type: 'tool_start',
        toolCallId,
        toolName: 'command_execution',
        ...(rawInput !== undefined ? { input: truncateRawPayload(rawInput) } : {}),
        ...(inputSummary ? { inputSummary } : {}),
      });
    } else if (itemType === 'mcp_tool_call') {
      const toolCallId = asString(item?.['id']) ?? 'mcp_tool';
      const server = asString(item?.['server']);
      const tool = asString(item?.['tool']) ?? asString(item?.['name']) ?? 'mcp_tool_call';
      const toolName = server ? `${server}/${tool}` : tool;
      const rawInput = item?.['arguments'] ?? item?.['input'];
      const inputSummary = summarizeToolInput(toolName, rawInput);
      recordToolStart(state, toolCallId, toolName);
      out.push({
        type: 'tool_start',
        toolCallId,
        toolName,
        ...(rawInput !== undefined ? { input: truncateRawPayload(rawInput) } : {}),
        ...(inputSummary ? { inputSummary } : {}),
      });
    } else if (itemType === 'file_change') {
      const toolCallId = asString(item?.['id']) ?? 'file_change';
      const rawInput = item?.['changes'] ?? item?.['path'];
      const inputSummary = summarizeToolInput('file_change', item ?? rawInput);
      recordToolStart(state, toolCallId, 'file_change');
      out.push({
        type: 'tool_start',
        toolCallId,
        toolName: 'file_change',
        ...(rawInput !== undefined ? { input: truncateRawPayload(rawInput) } : {}),
        ...(inputSummary ? { inputSummary } : {}),
      });
    }
    return out;
  }

  if (type === 'item.completed') {
    const item = asRecord(obj['item']);
    const itemType = asString(item?.['type']);
    if (itemType === 'agent_message') {
      const text = asString(item?.['text']);
      if (text) {
        if (state.firstNonThinkingMs === undefined) state.firstNonThinkingMs = Date.now();
        out.push({ type: 'text_delta', text });
      }
    } else if (itemType === 'reasoning') {
      const text = asString(item?.['text']);
      if (text) {
        const prefix = state.hasReasoning ? '\n\n' : '';
        noteReasoningChunk(state);
        out.push({ type: 'reasoning_delta', text: `${prefix}${text}` });
      }
    } else if (itemType === 'command_execution') {
      const id = asString(item?.['id']) ?? 'cmd';
      const rawOutput = item?.['aggregated_output'] ?? item?.['output'];
      const outputSummary = summarizeToolOutput(rawOutput);
      const endMeta = consumeToolEndMeta(state, id, asNumber(item?.['duration_ms']));
      out.push({
        type: 'tool_end',
        toolCallId: id,
        toolName: endMeta.toolName ?? 'command_execution',
        ok: item?.['exit_code'] === 0 && asString(item?.['status']) !== 'failed',
        ...(rawOutput !== undefined ? { output: truncateRawPayload(rawOutput) } : {}),
        ...(outputSummary ? { outputSummary } : {}),
        ...(endMeta.durationMs !== undefined ? { durationMs: endMeta.durationMs } : {}),
      });
    } else if (itemType === 'mcp_tool_call') {
      const id = asString(item?.['id']) ?? 'mcp_tool';
      const server = asString(item?.['server']);
      const tool = asString(item?.['tool']) ?? asString(item?.['name']) ?? 'mcp_tool_call';
      const fallbackName = server ? `${server}/${tool}` : tool;
      const rawOutput = item?.['result'] ?? item?.['output'] ?? item?.['error'];
      const outputSummary = summarizeToolOutput(rawOutput);
      const endMeta = consumeToolEndMeta(state, id, asNumber(item?.['duration_ms']));
      const failed = asString(item?.['status']) === 'failed' || Boolean(item?.['error']);
      out.push({
        type: 'tool_end',
        toolCallId: id,
        toolName: endMeta.toolName ?? fallbackName,
        ok: !failed,
        ...(rawOutput !== undefined ? { output: truncateRawPayload(rawOutput) } : {}),
        ...(outputSummary ? { outputSummary } : {}),
        ...(endMeta.durationMs !== undefined ? { durationMs: endMeta.durationMs } : {}),
      });
    } else if (itemType === 'file_change') {
      const id = asString(item?.['id']) ?? 'file_change';
      const rawChanges = item?.['changes'] ?? item?.['path'];
      if (!state.toolStartTimes?.has(id)) {
        const inputSummary = summarizeToolInput('file_change', item ?? rawChanges);
        recordToolStart(state, id, 'file_change');
        out.push({
          type: 'tool_start',
          toolCallId: id,
          toolName: 'file_change',
          ...(rawChanges !== undefined ? { input: truncateRawPayload(rawChanges) } : {}),
          ...(inputSummary ? { inputSummary } : {}),
        });
      }
      const rawOutput = item?.['changes'] ?? item?.['status'];
      const outputSummary = summarizeToolInput('file_change', item ?? rawOutput) ?? summarizeToolOutput(rawOutput);
      const endMeta = consumeToolEndMeta(state, id, asNumber(item?.['duration_ms']));
      out.push({
        type: 'tool_end',
        toolCallId: id,
        toolName: endMeta.toolName ?? 'file_change',
        ok: asString(item?.['status']) !== 'failed',
        ...(rawOutput !== undefined ? { output: truncateRawPayload(rawOutput) } : {}),
        ...(outputSummary ? { outputSummary } : {}),
        ...(endMeta.durationMs !== undefined ? { durationMs: endMeta.durationMs } : {}),
      });
    } else if (itemType === 'error') {
      const severity = asString(item?.['severity'])?.toLowerCase();
      if (severity !== 'warning') {
        const msg = asString(item?.['message']) ?? 'Codex item error';
        if (!state.emittedError || state.lastErrorMessage !== msg) {
          out.push({ type: 'error', message: msg });
        }
      }
    }
    return out;
  }

  if (type === 'turn.completed') {
    const usage = extractUsage(obj['usage']);
    if (usage) {
      if (usage.type === 'usage' && usage.thinkingTokens !== undefined) {
        state.thinkingTokens = (state.thinkingTokens ?? 0) + usage.thinkingTokens;
      }
      out.push(usage);
    }
    const thinkingDurationMs = computeStreamThinkingDurationMs(state);
    out.push({
      type: 'turn_completed',
      finalText: state.accumulatedText,
      ...(state.externalSessionId
        ? { externalSessionId: state.externalSessionId }
        : {}),
      ...(state.thinkingTokens !== undefined
        ? { thinkingTokens: state.thinkingTokens }
        : {}),
      ...(thinkingDurationMs !== undefined ? { thinkingDurationMs } : {}),
    });
    return out;
  }

  if (type === 'error' || type === 'turn.failed') {
    const errObj = asRecord(obj['error']);
    const message =
      asString(errObj?.['message']) ??
      asString(obj['message']) ??
      'Codex turn failed';
    if (!state.emittedError || state.lastErrorMessage !== message) {
      out.push({
        type: 'error',
        message,
        ...(asString(errObj?.['code']) ? { code: asString(errObj?.['code'])! } : {}),
      });
    }
    return out;
  }

  return parseStreamJsonCommon(obj, state);
}

export function parseAgyJsonLine(
  obj: Record<string, unknown>,
  state: StreamParseState,
): HarnessStreamEvent[] {
  const out: HarnessStreamEvent[] = [];
  const eventKind = asString(obj['event']);

  if (eventKind === 'init') {
    const convId = asString(obj['conversation_id']);
    if (convId) {
      state.externalSessionId = convId;
      out.push({ type: 'turn_started', externalSessionId: convId });
    }
    return out;
  }

  if (eventKind === 'step_update') {
    const update = asRecord(obj['step_update']);
    if (!update) return out;

    const convId = asString(update['conversation_id']);
    if (convId && !state.externalSessionId) {
      state.externalSessionId = convId;
      out.push({ type: 'turn_started', externalSessionId: convId });
    }

    const thinkingDelta =
      asString(update['thinking_delta']) ?? asString(update['reasoning_delta']);
    if (thinkingDelta) {
      noteReasoningChunk(state);
      out.push({ type: 'reasoning_delta', text: thinkingDelta });
    }

    const textDelta = asString(update['text_delta']);
    if (textDelta) {
      if (state.firstNonThinkingMs === undefined) state.firstNonThinkingMs = Date.now();
      out.push({ type: 'text_delta', text: textDelta });
    }

    const toolInfo = asRecord(update['tool_info']);
    const toolName =
      asString(update['tool_name']) ??
      asString(toolInfo?.['name']) ??
      asString(toolInfo?.['tool_name']) ??
      asString(toolInfo?.['title']);
    if (toolName) {
      const toolCallId =
        asString(update['tool_call_id']) ??
        asString(toolInfo?.['call_id']) ??
        asString(toolInfo?.['id']) ??
        `step_${String(update['step_index'] ?? '0')}`;
      const stepState = (
        asString(update['state']) ?? asString(toolInfo?.['status'])
      )?.toUpperCase();
      const rawInput =
        toolInfo?.['parameters'] ??
        toolInfo?.['input'] ??
        update['tool_input'] ??
        update['input'];
      const rawOutput =
        toolInfo?.['output'] ??
        toolInfo?.['result'] ??
        update['tool_output'] ??
        update['output'];

      if (stepState === 'DONE' || stepState === 'COMPLETED' || stepState === 'ERROR' || stepState === 'FAILED') {
        if (!state.toolStartTimes?.has(toolCallId) && rawInput !== undefined) {
          const inputSummary = summarizeToolInput(toolName, rawInput, asString(toolInfo?.['title']));
          recordToolStart(state, toolCallId, toolName);
          out.push({
            type: 'tool_start',
            toolCallId,
            toolName,
            input: truncateRawPayload(rawInput),
            ...(inputSummary ? { inputSummary } : {}),
          });
        }
        const ok = stepState === 'DONE' || stepState === 'COMPLETED';
        const outputSummary = summarizeToolOutput(rawOutput);
        const endMeta = consumeToolEndMeta(
          state,
          toolCallId,
          asNumber(toolInfo?.['duration_ms']) ?? asNumber(update['duration_ms']),
        );
        out.push({
          type: 'tool_end',
          toolCallId,
          toolName: endMeta.toolName ?? toolName,
          ok,
          ...(rawOutput !== undefined ? { output: truncateRawPayload(rawOutput) } : {}),
          ...(outputSummary ? { outputSummary } : {}),
          ...(endMeta.durationMs !== undefined ? { durationMs: endMeta.durationMs } : {}),
        });
      } else {
        const inputSummary = summarizeToolInput(toolName, rawInput, asString(toolInfo?.['title']));
        recordToolStart(state, toolCallId, toolName);
        out.push({
          type: 'tool_start',
          toolCallId,
          toolName,
          ...(rawInput !== undefined ? { input: truncateRawPayload(rawInput) } : {}),
          ...(inputSummary ? { inputSummary } : {}),
        });
      }
    }

    return out;
  }

  if (eventKind === 'result') {
    const res = asRecord(obj['result']);
    if (!res) return out;

    const convId = asString(res['conversation_id']);
    if (convId) {
      state.externalSessionId = convId;
    }

    const usage = extractUsage(res['usage']);
    if (usage) {
      if (usage.type === 'usage' && usage.thinkingTokens !== undefined) {
        state.thinkingTokens = (state.thinkingTokens ?? 0) + usage.thinkingTokens;
      }
      out.push(usage);
    }

    const status = asString(res['status']);
    if (status && status.toUpperCase() !== 'SUCCESS') {
      const errMsg = asString(res['error']) ?? `agy returned status ${status}`;
      if (!state.emittedError || state.lastErrorMessage !== errMsg) {
        out.push({
          type: 'error',
          message: errMsg,
        });
      }
      return out;
    }

    const responseText = asString(res['response']);
    if (responseText && !state.accumulatedText) {
      out.push({ type: 'text_delta', text: responseText });
    }

    const thinkingDurationMs = computeStreamThinkingDurationMs(state);
    out.push({
      type: 'turn_completed',
      finalText: responseText ?? state.accumulatedText,
      ...(state.externalSessionId
        ? { externalSessionId: state.externalSessionId }
        : {}),
      ...(state.thinkingTokens !== undefined
        ? { thinkingTokens: state.thinkingTokens }
        : {}),
      ...(thinkingDurationMs !== undefined ? { thinkingDurationMs } : {}),
    });
    return out;
  }

  return parseStreamJsonCommon(obj, state);
}

export function parseDshJsonLine(
  obj: Record<string, unknown>,
  state: StreamParseState,
): HarnessStreamEvent[] {
  const out: HarnessStreamEvent[] = [];
  const type = asString(obj['type']) ?? '';

  const sessionCandidate = asString(obj['sessionId']) ?? asString(obj['session_id']);
  if (sessionCandidate) {
    state.externalSessionId = sessionCandidate;
  }

  if (type === 'session') {
    if (sessionCandidate) {
      out.push({ type: 'turn_started', externalSessionId: sessionCandidate });
    }
    return out;
  }

  if (type === 'status') {
    const phase = asString(obj['phase']);
    if (phase === 'step_end') {
      const usage = extractUsage(obj['usage']);
      if (usage) out.push(usage);
    } else if (phase === 'turn_end') {
      const reason = asRecord(obj['reason']);
      if (asString(reason?.['kind']) === 'error') {
        const errObj = asRecord(reason?.['error']);
        const msg =
          asString(errObj?.['message']) ??
          asString(reason?.['message']) ??
          'dsh turn failed';
        if (!state.emittedError || state.lastErrorMessage !== msg) {
          out.push({
            type: 'error',
            message: msg,
            ...(asString(errObj?.['code']) ? { code: asString(errObj?.['code'])! } : {}),
          });
        }
      }
    }
    return out;
  }

  if (type === 'text') {
    const text = asString(obj['text']) ?? asString(obj['delta']);
    if (text) {
      if (state.firstNonThinkingMs === undefined) state.firstNonThinkingMs = Date.now();
      out.push({ type: 'text_delta', text });
    }
    return out;
  }

  if (type === 'thinking' || type === 'reasoning') {
    const text =
      asString(obj['text']) ?? asString(obj['thinking']) ?? asString(obj['delta']);
    if (text) {
      const prefix = state.hasReasoning ? '\n\n' : '';
      noteReasoningChunk(state);
      out.push({ type: 'reasoning_delta', text: `${prefix}${text}` });
    }
    return out;
  }

  if (type === 'tool_call' || type === 'tool_start' || type === 'tool_use') {
    const toolCallId =
      asString(obj['callId']) ??
      asString(obj['toolCallId']) ??
      asString(obj['id']) ??
      'tool';
    const toolName =
      asString(obj['tool']) ??
      asString(obj['toolName']) ??
      asString(obj['name']) ??
      'tool';
    const rawInput = obj['input'] ?? obj['arguments'] ?? obj['parameters'];
    const inputSummary = summarizeToolInput(toolName, rawInput);
    recordToolStart(state, toolCallId, toolName);
    out.push({
      type: 'tool_start',
      toolCallId,
      toolName,
      ...(rawInput !== undefined ? { input: truncateRawPayload(rawInput) } : {}),
      ...(inputSummary ? { inputSummary } : {}),
    });
    return out;
  }

  if (type === 'tool_result' || type === 'tool_end') {
    const toolCallId =
      asString(obj['callId']) ??
      asString(obj['toolCallId']) ??
      asString(obj['id']) ??
      'tool';
    const status = asString(obj['status'])?.toLowerCase();
    const ok = status
      ? status === 'completed' || status === 'success' || status === 'ok'
      : obj['ok'] !== false && obj['isError'] !== true && obj['is_error'] !== true;
    const rawOutput = obj['result'] ?? obj['output'] ?? obj['error'];
    const outputSummary = summarizeToolOutput(rawOutput);
    const endMeta = consumeToolEndMeta(
      state,
      toolCallId,
      asNumber(obj['durationMs']) ?? asNumber(obj['duration_ms']),
    );
    out.push({
      type: 'tool_end',
      toolCallId,
      ...endMeta,
      ok,
      ...(rawOutput !== undefined ? { output: truncateRawPayload(rawOutput) } : {}),
      ...(outputSummary ? { outputSummary } : {}),
    });
    return out;
  }

  if (type === 'final') {
    const reason = asRecord(obj['reason']);
    if (asString(reason?.['kind']) === 'error') {
      const errObj = asRecord(reason?.['error']);
      const msg =
        asString(errObj?.['message']) ??
        asString(reason?.['message']) ??
        'dsh turn failed';
      if (!state.emittedError || state.lastErrorMessage !== msg) {
        out.push({
          type: 'error',
          message: msg,
          ...(asString(errObj?.['code']) ? { code: asString(errObj?.['code'])! } : {}),
        });
      }
      return out;
    }

    const finalText = asString(obj['text']);
    if (finalText && !state.accumulatedText) {
      out.push({ type: 'text_delta', text: finalText });
    }
    const thinkingDurationMs = computeStreamThinkingDurationMs(state);
    out.push({
      type: 'turn_completed',
      finalText: finalText ?? state.accumulatedText,
      ...(state.externalSessionId
        ? { externalSessionId: state.externalSessionId }
        : {}),
      ...(state.thinkingTokens !== undefined
        ? { thinkingTokens: state.thinkingTokens }
        : {}),
      ...(thinkingDurationMs !== undefined ? { thinkingDurationMs } : {}),
    });
    return out;
  }

  if (type === 'error') {
    const errObj = asRecord(obj['error']);
    const msg =
      asString(errObj?.['message']) ?? asString(obj['message']) ?? 'dsh error';
    if (!state.emittedError || state.lastErrorMessage !== msg) {
      out.push({
        type: 'error',
        message: msg,
        ...(asString(errObj?.['code']) ? { code: asString(errObj?.['code'])! } : {}),
      });
    }
    return out;
  }

  return parseStreamJsonCommon(obj, state);
}

function extractUsage(raw: unknown): HarnessStreamEvent | null {
  const u = asRecord(raw);
  if (!u) return null;
  const inputTokens =
    asNumber(u['input_tokens']) ??
    asNumber(u['prompt_tokens']) ??
    asNumber(u['inputTokens']) ??
    asNumber(u['promptTokens']);
  const outputTokens =
    asNumber(u['output_tokens']) ??
    asNumber(u['completion_tokens']) ??
    asNumber(u['outputTokens']) ??
    asNumber(u['completionTokens']);
  const thinkingTokens =
    asNumber(u['thinking_tokens']) ??
    asNumber(u['thought_tokens']) ??
    asNumber(u['thinkingTokens']) ??
    asNumber(u['thoughtTokens']) ??
    undefined;
  if (inputTokens === null && outputTokens === null && thinkingTokens === undefined) {
    return null;
  }
  return {
    type: 'usage',
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    cacheReadTokens:
      asNumber(u['cache_read_input_tokens']) ??
      asNumber(u['cache_read_tokens']) ??
      asNumber(u['cached_input_tokens']) ??
      asNumber(u['cachedReadTokens']) ??
      asNumber(u['cacheReadTokens']) ??
      asNumber(u['cacheReadInputTokens']) ??
      0,
    cacheWriteTokens:
      asNumber(u['cache_creation_input_tokens']) ??
      asNumber(u['cache_write_input_tokens']) ??
      asNumber(u['cache_write_tokens']) ??
      asNumber(u['cachedWriteTokens']) ??
      asNumber(u['cacheWriteTokens']) ??
      0,
    ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
    estimatedCostUsd:
      asNumber(u['total_cost_usd']) ?? asNumber(u['totalCostUsd']) ?? 0,
  };
}

/**
 * Resolves the effective `--model` and optional `--effort` arguments for `agy`.
 * - If the model ID already carries an embedded effort suffix (e.g. `alpha-model-high`),
 *   sends `--model <id>` directly without `--effort`.
 * - If the model ID matches an aggregated base model with `efforts[].resolvedModelId`,
 *   maps the requested thinking level to its concrete `resolvedModelId` and omits `--effort`.
 * - Fixed-effort models (`supportsThinking === false` or `efforts.length === 0`) never receive `--effort`.
 */
export function resolveAgyInvocationModel(
  modelId: string | null | undefined,
  thinkingLevel: ThinkingLevel | undefined,
  knownModels: readonly HarnessModelDescriptor[] = [],
): { modelId?: string; effort?: string } {
  const normalized = modelId?.trim() ?? '';
  if (!normalized || normalized === 'default') {
    return {
      ...(thinkingLevel && thinkingLevel !== 'off' ? { effort: thinkingLevel } : {}),
    };
  }

  if (AGY_EFFORT_SUFFIX_RE.test(normalized)) {
    return { modelId: normalized };
  }

  const matched = knownModels.find(
    (m) =>
      m.id === normalized ||
      m.baseModelId === normalized ||
      m.efforts?.some((e) => e.resolvedModelId === normalized),
  );

  if (matched) {
    const efforts = matched.efforts;
    if (Array.isArray(efforts) && efforts.length > 0) {
      const requested = thinkingLevel && thinkingLevel !== 'off' ? thinkingLevel : undefined;
      const chosen =
        (requested ? efforts.find((e) => e.level === requested) : undefined) ??
        efforts.find((e) => e.level === 'medium') ??
        efforts[0]!;
      if (chosen.resolvedModelId) {
        return { modelId: chosen.resolvedModelId };
      }
      return {
        modelId: matched.baseModelId ?? matched.id,
        ...(requested ? { effort: chosen.level } : {}),
      };
    }

    if (
      matched.supportsThinking === false ||
      (Array.isArray(efforts) && efforts.length === 0) ||
      matched.tags?.includes('effort-embedded') ||
      matched.tags?.includes('fixed-effort')
    ) {
      return { modelId: normalized };
    }
  }

  return {
    modelId: normalized,
    ...(thinkingLevel && thinkingLevel !== 'off' ? { effort: thinkingLevel } : {}),
  };
}

/**
 * Determines whether `--effort` should be forwarded to `agy`.
 */
export function shouldPassAgyEffort(
  modelId: string | null | undefined,
  thinkingLevel: ThinkingLevel | undefined,
  knownModels: readonly HarnessModelDescriptor[] = [],
): boolean {
  return Boolean(resolveAgyInvocationModel(modelId, thinkingLevel, knownModels).effort);
}

export function buildAgyArgs(
  input: Pick<HarnessRunInput, 'modelId' | 'thinkingLevel' | 'externalSessionId'>,
  prompt: string,
  knownModels: readonly HarnessModelDescriptor[] = [],
): string[] {
  const args = [
    '--output-format',
    'stream-json',
    '--dangerously-skip-permissions',
  ];
  const resolved = resolveAgyInvocationModel(
    input.modelId,
    input.thinkingLevel,
    knownModels,
  );
  if (resolved.modelId && resolved.modelId !== 'default') {
    args.push('--model', resolved.modelId);
  }
  if (resolved.effort) {
    args.push('--effort', resolved.effort);
  }
  if (input.externalSessionId) {
    args.push('--resume', input.externalSessionId);
  }
  args.push('-p', prompt);
  return args;
}

export function buildCodexArgs(
  input: Pick<HarnessRunInput, 'modelId' | 'thinkingLevel' | 'externalSessionId' | 'cwd'>,
  prompt: string,
  knownModels: readonly HarnessModelDescriptor[] = [],
): string[] {
  const isResume = Boolean(input.externalSessionId?.trim());
  const args = isResume
    ? [
        'exec',
        'resume',
        '--json',
        '--dangerously-bypass-approvals-and-sandbox',
        '--skip-git-repo-check',
      ]
    : [
        'exec',
        '--json',
        '--dangerously-bypass-approvals-and-sandbox',
        '--skip-git-repo-check',
        '-C',
        input.cwd,
      ];

  const modelId = input.modelId?.trim();
  if (modelId && modelId !== 'default') {
    args.push('--model', modelId);
  }
  const matched = modelId
    ? knownModels.find((m) => m.id === modelId || m.baseModelId === modelId)
    : undefined;
  const disablesThinking =
    matched?.supportsThinking === false ||
    (Array.isArray(matched?.efforts) && matched.efforts.length === 0);
  if (input.thinkingLevel && input.thinkingLevel !== 'off' && !disablesThinking) {
    args.push('-c', `model_reasoning_effort=${input.thinkingLevel}`);
  }
  if (isResume && input.externalSessionId) {
    args.push(input.externalSessionId.trim());
  }
  args.push('--', prompt);
  return args;
}

export function buildClaudeArgs(
  input: Pick<HarnessRunInput, 'modelId' | 'thinkingLevel' | 'externalSessionId'>,
  prompt: string,
  knownModels: readonly HarnessModelDescriptor[] = [],
): string[] {
  const args = [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--dangerously-skip-permissions',
  ];
  const modelId = input.modelId?.trim();
  if (modelId && modelId !== 'default') {
    args.push('--model', modelId);
  }
  const matched = modelId
    ? knownModels.find((m) => m.id === modelId || m.baseModelId === modelId)
    : undefined;
  const disablesThinking =
    matched?.supportsThinking === false ||
    (Array.isArray(matched?.efforts) && matched.efforts.length === 0);
  if (input.thinkingLevel && input.thinkingLevel !== 'off' && !disablesThinking) {
    args.push('--effort', input.thinkingLevel);
  }
  if (input.externalSessionId) {
    args.push('--resume', input.externalSessionId);
  }
  args.push('--', prompt);
  return args;
}

export interface DshModelSelection {
  provider: string;
  model: string;
  reasoningEffort?: string;
}

function resolveDshReasoningEffort(
  requested: ThinkingLevel | undefined,
  modelDesc: HarnessModelDescriptor | undefined,
): string | undefined {
  if (!requested || requested === 'off') return undefined;
  if (modelDesc?.supportsThinking === false) return undefined;

  const explicitEfforts = Array.isArray(modelDesc?.efforts)
    ? modelDesc.efforts.map((e) => e.level)
    : modelDesc?.supportedThinkingLevels;

  if (Array.isArray(explicitEfforts)) {
    if (explicitEfforts.length === 0) {
      return undefined;
    }
    if (explicitEfforts.includes(requested)) {
      return requested;
    }

    const fallbacks: Record<Exclude<ThinkingLevel, 'off'>, string[]> = {
      minimal: ['low', 'medium', 'high', 'xhigh', 'max'],
      low: ['minimal', 'medium', 'high', 'xhigh', 'max'],
      medium: ['high', 'low', 'xhigh', 'max', 'minimal'],
      high: ['xhigh', 'max', 'medium', 'low', 'minimal'],
      xhigh: ['high', 'max', 'medium', 'low', 'minimal'],
      max: ['xhigh', 'high', 'medium', 'low', 'minimal'],
    };
    for (const candidate of fallbacks[requested] ?? []) {
      if (explicitEfforts.includes(candidate)) {
        return candidate;
      }
    }
    return explicitEfforts[0];
  }

  return requested;
}

/**
 * Resolves a dsh `agent-default-model` overlay from either `provider/model`
 * or a bare model ID discovered via `dsh --profile headless --dump-config`.
 * Returns `null` when provider information is unavailable so dsh falls back to
 * its configured profile default without failing plugin schema validation.
 */
export function resolveDshModelSelection(
  input: Pick<HarnessRunInput, 'modelId' | 'thinkingLevel'>,
  knownModels: readonly HarnessModelDescriptor[] = [],
): DshModelSelection | null {
  const rawModel = input.modelId?.trim() ?? '';
  if (!rawModel || rawModel === 'default') {
    return null;
  }

  let provider: string | undefined;
  let model = rawModel;
  const slashIdx = rawModel.indexOf('/');
  if (slashIdx > 0 && slashIdx < rawModel.length - 1) {
    provider = rawModel.slice(0, slashIdx).trim();
    model = rawModel.slice(slashIdx + 1).trim();
  }

  const matched =
    knownModels.find((m) => m.id === model && (!provider || m.provider === provider)) ??
    knownModels.find((m) => m.id === rawModel);

  const resolvedProvider =
    provider ?? matched?.provider ?? knownModels.find((m) => m.provider)?.provider;
  if (!resolvedProvider || !model) {
    return null;
  }

  const reasoningEffort = resolveDshReasoningEffort(input.thinkingLevel, matched);
  return {
    provider: resolvedProvider,
    model,
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };
}

export function buildDshPatchYaml(selection: DshModelSelection): string {
  const lines = [
    '- id: agent-default-model',
    '  config:',
    `    provider: ${JSON.stringify(selection.provider)}`,
    `    model: ${JSON.stringify(selection.model)}`,
  ];
  if (selection.reasoningEffort) {
    lines.push(`    reasoningEffort: ${JSON.stringify(selection.reasoningEffort)}`);
  }
  return `${lines.join('\n')}\n`;
}

export function buildDshArgs(
  input: Pick<HarnessRunInput, 'externalSessionId'>,
  prompt: string,
  options?: { patchPath?: string },
): string[] {
  const args = ['--profile', 'headless'];
  if (options?.patchPath) {
    args.push('--patch', options.patchPath);
  }
  args.push('--json', '--approval-policy', 'never');
  if (input.externalSessionId) {
    args.push('--session-id', input.externalSessionId);
  }
  args.push('--', prompt);
  return args;
}

class AgyHarnessAdapter implements HarnessAdapter {
  readonly id: HarnessId = 'agy';
  readonly displayName = 'Antigravity';
  private readonly streamJsonFallback: CliHarnessAdapter;

  constructor(private readonly scanOptions?: HarnessScanOptions) {
    this.streamJsonFallback = new CliHarnessAdapter({
      id: 'agy',
      displayName: 'Antigravity',
      scanOptions,
      buildArgs: (input, prompt, desc) => buildAgyArgs(input, prompt, desc.models),
      parseJsonLine: parseAgyJsonLine,
    });
  }

  async probe(): Promise<HarnessDescriptor> {
    return this.streamJsonFallback.probe();
  }

  async listModels(): Promise<HarnessModelDescriptor[]> {
    return this.streamJsonFallback.listModels();
  }

  supportsNativeResume(externalSessionId: string): boolean {
    return this.streamJsonFallback.supportsNativeResume(externalSessionId);
  }

  buildHandoffPrompt(context: CrossEngineHandoffContext): string {
    return this.streamJsonFallback.buildHandoffPrompt(context);
  }

  async run(input: HarnessRunInput): Promise<HarnessRunHandle> {
    if (input.signal.aborted) {
      return createAbortedRunHandle('signal_already_aborted');
    }

    const protocolOverride = (
      this.scanOptions?.env?.['TINA_AGY_PROTOCOL'] ??
      process.env['TINA_AGY_PROTOCOL'] ??
      ''
    )
      .trim()
      .toLowerCase();

    if (protocolOverride === 'stream-json') {
      return this.streamJsonFallback.run(input);
    }

    const desc = await this.probe();
    if (input.signal.aborted) {
      return createAbortedRunHandle('signal_aborted');
    }
    if (!desc.available || !desc.binaryPath) {
      throw new TinaError(
        'HARNESS_UNAVAILABLE',
        'Harness "agy" is not installed or not executable on this machine',
      );
    }

    const effectivePrompt = composeEffectivePrompt(input);
    const resolved = resolveAgyInvocationModel(
      input.modelId,
      input.thinkingLevel,
      desc.models,
    );

    try {
      return await startAcpTurn({
        binaryPath: desc.binaryPath,
        args: ['acp', '--dangerously-skip-permissions'],
        cwd: input.cwd,
        env: buildCleanChildEnv(this.scanOptions?.env),
        prompt: effectivePrompt,
        modelId: resolved.modelId,
        effort: resolved.effort,
        externalSessionId: input.externalSessionId,
        signal: input.signal,
        terminateProcess: terminateChildProcessTree,
      });
    } catch (err) {
      if (input.signal.aborted) {
        return createAbortedRunHandle('signal_aborted');
      }
      if (err instanceof AcpHandshakeError) {
        return this.streamJsonFallback.run(input);
      }
      throw err;
    }
  }
}

export function createAgyAdapter(scanOptions?: HarnessScanOptions): HarnessAdapter {
  return new AgyHarnessAdapter(scanOptions);
}

export function createCodexAdapter(scanOptions?: HarnessScanOptions): HarnessAdapter {
  return new CliHarnessAdapter({
    id: 'codex',
    displayName: 'Codex',
    scanOptions,
    buildArgs: (input, prompt, desc) => buildCodexArgs(input, prompt, desc.models),
    parseJsonLine: parseCodexJsonLine,
  });
}

export function createClaudeAdapter(scanOptions?: HarnessScanOptions): HarnessAdapter {
  return new CliHarnessAdapter({
    id: 'claude',
    displayName: 'Claude',
    scanOptions,
    buildArgs: (input, prompt, desc) => buildClaudeArgs(input, prompt, desc.models),
    parseJsonLine: parseClaudeJsonLine,
  });
}

export function createDshAdapter(scanOptions?: HarnessScanOptions): HarnessAdapter {
  return new CliHarnessAdapter({
    id: 'dsh',
    displayName: 'DeepSeek Harness',
    scanOptions,
    prepareInvocation: async (input, prompt, desc) => {
      const selection = resolveDshModelSelection(input, desc.models);
      if (!selection) {
        return { args: buildDshArgs(input, prompt) };
      }
      const patchPath = path.join(
        os.tmpdir(),
        `tina-dsh-patch-${crypto.randomUUID()}.yml`,
      );
      await fs.writeFile(patchPath, buildDshPatchYaml(selection), 'utf8');
      return {
        args: buildDshArgs(input, prompt, { patchPath }),
        cleanup: async () => {
          await fs.rm(patchPath, { force: true });
        },
      };
    },
    parseJsonLine: parseDshJsonLine,
  });
}

export function createDefaultHarnessAdapters(
  scanOptions?: HarnessScanOptions,
): Map<HarnessId, HarnessAdapter> {
  const map = new Map<HarnessId, HarnessAdapter>();
  const adapters = [
    createAgyAdapter(scanOptions),
    createDshAdapter(scanOptions),
    createClaudeAdapter(scanOptions),
    createCodexAdapter(scanOptions),
    new MockHarnessAdapter({ id: 'mock', displayName: 'Local Simulator (mock)' }),
  ];
  for (const adapter of adapters) {
    map.set(adapter.id, adapter);
  }
  return map;
}

// -----------------------------------------------------------------------------
// MockHarnessAdapter for deterministic unit & integration testing
// -----------------------------------------------------------------------------

export interface MockHarnessAdapterOptions {
  id?: HarnessId;
  displayName?: string;
  models?: HarnessModelDescriptor[];
  /** Optional custom responder for in-process deterministic testing. */
  responder?: (input: HarnessRunInput) => {
    chunks?: string[];
    reasoning?: string;
    inputTokens?: number;
    outputTokens?: number;
    estimatedCostUsd?: number;
    delayMs?: number;
  };
  /**
   * When true, spawns a real Node.js child subprocess that prints periodic lines
   * until terminated via `abort()`, allowing real OS PID cleanup verification.
   */
  spawnRealSubprocess?: boolean;
  subprocessHoldMs?: number;
}

export class MockHarnessAdapter implements HarnessAdapter {
  readonly id: HarnessId;
  readonly displayName: string;
  readonly recordedInputs: HarnessRunInput[] = [];
  private readonly opts: MockHarnessAdapterOptions;

  constructor(opts: MockHarnessAdapterOptions = {}) {
    this.opts = opts;
    this.id = opts.id ?? 'mock';
    this.displayName = opts.displayName ?? `Mock Harness (${this.id})`;
  }

  async probe(): Promise<HarnessDescriptor> {
    return {
      id: this.id,
      name: this.displayName,
      binaryPath: '/mock/bin/mock-harness',
      version: '1.0.0-mock',
      available: true,
      capabilities: {
        nativeResume: true,
        hotModelSwitch: true,
        streaming: true,
        thinkingLevels: ['off', 'low', 'medium', 'high'],
        structuredEvents: true,
        worktreeAware: true,
      },
      models: await this.listModels(),
      scannedAt: new Date().toISOString(),
    };
  }

  async listModels(): Promise<HarnessModelDescriptor[]> {
    const defaultEfforts = buildEffortOptions(['low', 'medium', 'high']);
    return (
      this.opts.models ?? [
        {
          id: 'mock-fast',
          baseModelId: 'mock-fast',
          harnessId: this.id,
          providerId: String(this.id),
          displayName: 'Mock Fast',
          supportsThinking: true,
          defaultThinkingLevel: pickDefaultThinkingLevel(defaultEfforts, 'low') ?? 'low',
          efforts: defaultEfforts,
          supportedThinkingLevels: defaultEfforts.map((e) => e.level),
        },
        {
          id: 'mock-pro',
          baseModelId: 'mock-pro',
          harnessId: this.id,
          providerId: String(this.id),
          displayName: 'Mock Pro',
          supportsThinking: true,
          defaultThinkingLevel: pickDefaultThinkingLevel(defaultEfforts, 'high') ?? 'high',
          efforts: defaultEfforts,
          supportedThinkingLevels: defaultEfforts.map((e) => e.level),
        },
      ]
    );
  }

  supportsNativeResume(externalSessionId: string): boolean {
    return externalSessionId.length > 0;
  }

  buildHandoffPrompt(context: CrossEngineHandoffContext): string {
    return formatCrossEngineHandoffPrompt(context);
  }

  async run(input: HarnessRunInput): Promise<HarnessRunHandle> {
    this.recordedInputs.push(input);

    if (this.opts.spawnRealSubprocess) {
      return this.runRealSubprocess(input);
    }

    const reply = this.opts.responder?.(input) ?? {
      chunks: [`[${this.id}:${input.modelId}] `, `Ack: ${input.prompt}`],
      reasoning: `Thinking (${input.thinkingLevel})`,
      inputTokens: 120,
      outputTokens: 48,
      estimatedCostUsd: 0.002,
      delayMs: 5,
    };

    let aborted = false;
    let abortReason = 'aborted';

    const abort = async (reason = 'user_stop'): Promise<void> => {
      aborted = true;
      abortReason = reason;
    };

    const onSignal = (): void => {
      aborted = true;
      abortReason = 'signal_aborted';
    };
    input.signal.addEventListener('abort', onSignal, { once: true });

    const events = (async function* (): AsyncGenerator<HarnessStreamEvent> {
      try {
        yield {
          type: 'turn_started',
          externalSessionId: input.externalSessionId ?? `ext_${input.sessionId}`,
        };

        if (reply.reasoning) {
          yield { type: 'reasoning_delta', text: reply.reasoning };
        }

        const chunks = reply.chunks ?? ['ok'];
        let full = '';
        for (const chunk of chunks) {
          if (reply.delayMs && reply.delayMs > 0) {
            await sleepWithAbort(reply.delayMs, () => aborted || input.signal.aborted);
          }
          if (aborted || input.signal.aborted) {
            yield { type: 'aborted', reason: abortReason };
            return;
          }
          full += chunk;
          yield { type: 'text_delta', text: chunk };
        }

        yield {
          type: 'usage',
          inputTokens: reply.inputTokens ?? 100,
          outputTokens: reply.outputTokens ?? 40,
          estimatedCostUsd: reply.estimatedCostUsd ?? 0.001,
        };
        yield {
          type: 'turn_completed',
          finalText: full,
          externalSessionId: input.externalSessionId ?? `ext_${input.sessionId}`,
        };
      } finally {
        input.signal.removeEventListener('abort', onSignal);
      }
    })();

    return {
      events,
      abort,
    };
  }

  private async runRealSubprocess(input: HarnessRunInput): Promise<HarnessRunHandle> {
    const holdMs = this.opts.subprocessHoldMs ?? 30_000;
    const script = [
      `process.stdout.write("chunk-1\\n");`,
      `const iv = setInterval(() => process.stdout.write("tick\\n"), 200);`,
      `setTimeout(() => { clearInterval(iv); process.stdout.write("done\\n"); process.exit(0); }, ${holdMs});`,
    ].join(' ');

    const child = spawn(process.execPath, ['-e', script], {
      cwd: input.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });

    let aborted = false;
    let abortReason = 'aborted';

    const abort = async (reason = 'user_stop'): Promise<void> => {
      if (aborted) return;
      aborted = true;
      abortReason = reason;
      await terminateChildProcessTree(child, 250);
    };

    const onSignal = (): void => {
      void abort('signal_aborted');
    };
    input.signal.addEventListener('abort', onSignal, { once: true });

    const events = (async function* (): AsyncGenerator<HarnessStreamEvent> {
      const queue: HarnessStreamEvent[] = [];
      let notify: (() => void) | null = null;
      let done = false;
      let collected = '';

      const push = (ev: HarnessStreamEvent): void => {
        queue.push(ev);
        if (notify) {
          const wake = notify;
          notify = null;
          wake();
        }
      };

      push({ type: 'turn_started', externalSessionId: `proc_${child.pid ?? 0}` });

      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        collected += chunk;
        push({ type: 'text_delta', text: chunk });
      });

      child.on('close', () => {
        if (aborted || input.signal.aborted) {
          push({ type: 'aborted', reason: abortReason });
        } else {
          push({
            type: 'usage',
            inputTokens: 50,
            outputTokens: 20,
            estimatedCostUsd: 0.0005,
          });
          push({ type: 'turn_completed', finalText: collected });
        }
        done = true;
        if (notify) {
          const wake = notify;
          notify = null;
          wake();
        }
      });

      try {
        while (!done || queue.length > 0) {
          if (queue.length === 0) {
            await new Promise<void>((resolve) => {
              notify = resolve;
            });
            continue;
          }
          const ev = queue.shift();
          if (ev) yield ev;
        }
      } finally {
        input.signal.removeEventListener('abort', onSignal);
      }
    })();

    return {
      pid: child.pid,
      events,
      abort,
    };
  }
}

function sleepWithAbort(ms: number, shouldAbort: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    const step = 10;
    let elapsed = 0;
    const timer = setInterval(() => {
      elapsed += step;
      if (shouldAbort() || elapsed >= ms) {
        clearInterval(timer);
        resolve();
      }
    }, step);
  });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
