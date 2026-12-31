import { spawn, type ChildProcess } from 'node:child_process';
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
} from '@tina/core';
import {
  buildCleanChildEnv,
  scanSingleHarness,
  type HarnessScanOptions,
} from './discovery.js';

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

  await exited;
  clearTimeout(timer);
}

interface CliStreamAdapterConfig {
  id: HarnessId;
  displayName: string;
  scanOptions?: HarnessScanOptions;
  buildArgs: (input: HarnessRunInput, effectivePrompt: string) => string[];
  parseJsonLine: (
    obj: Record<string, unknown>,
    state: StreamParseState,
  ) => HarnessStreamEvent[];
}

interface StreamParseState {
  accumulatedText: string;
  externalSessionId?: string;
  emittedCompleted: boolean;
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
    const desc = await this.probe();
    if (!desc.available || !desc.binaryPath) {
      throw new TinaError(
        'HARNESS_UNAVAILABLE',
        `Harness "${this.id}" is not installed or not executable on this machine`,
      );
    }

    const effectivePrompt = composeEffectivePrompt(input);
    const args = this.cfg.buildArgs(input, effectivePrompt);

    const child = spawn(desc.binaryPath, args, {
      cwd: input.cwd,
      env: buildCleanChildEnv(this.cfg.scanOptions?.env),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });

    let aborted = false;
    let abortReason = 'aborted';

    const abort = async (reason = 'user_stop'): Promise<void> => {
      if (aborted) return;
      aborted = true;
      abortReason = reason;
      await terminateChildProcessTree(child);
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
      () => aborted,
      () => abortReason,
      () => {
        input.signal.removeEventListener('abort', onSignalAbort);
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
    };
    const stderrChunks: string[] = [];

    const push = (ev: HarnessStreamEvent): void => {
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
      stdoutBuffer += chunk;
      let idx = stdoutBuffer.indexOf('\n');
      while (idx !== -1) {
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
      if (stdoutBuffer.trim().length > 0) {
        this.handleStdoutLine(stdoutBuffer.trim(), state, push);
      }

      if (isAborted()) {
        push({ type: 'aborted', reason: getAbortReason() });
      } else if (code !== 0 && !state.emittedCompleted) {
        const errText = stderrChunks.join('').trim() || `Process exited with code ${code}`;
        push({ type: 'error', message: errText, code: String(code ?? 'unknown') });
      } else if (!state.emittedCompleted) {
        state.emittedCompleted = true;
        push({
          type: 'turn_completed',
          finalText: state.accumulatedText,
          ...(state.externalSessionId
            ? { externalSessionId: state.externalSessionId }
            : {}),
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

function parseStreamJsonCommon(
  obj: Record<string, unknown>,
  state: StreamParseState,
): HarnessStreamEvent[] {
  const out: HarnessStreamEvent[] = [];
  const type = typeof obj['type'] === 'string' ? obj['type'] : '';

  const sessionCandidate =
    asString(obj['session_id']) ??
    asString(obj['conversation_id']) ??
    asString(obj['thread_id']);
  if (sessionCandidate) {
    state.externalSessionId = sessionCandidate;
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
        out.push({ type: 'text_delta', text: b['text'] });
      } else if (
        (b['type'] === 'thinking' || b['type'] === 'reasoning') &&
        typeof b['thinking'] === 'string'
      ) {
        out.push({ type: 'reasoning_delta', text: b['thinking'] });
      } else if (b['type'] === 'tool_use') {
        out.push({
          type: 'tool_start',
          toolCallId: asString(b['id']) ?? 'tool',
          toolName: asString(b['name']) ?? 'tool',
          input: b['input'],
        });
      }
    }
    const usage = extractUsage(msg?.['usage'] ?? obj['usage']);
    if (usage) out.push(usage);
    return out;
  }

  if (type === 'content_block_delta') {
    const delta = asRecord(obj['delta']);
    if (delta?.['type'] === 'text_delta' && typeof delta['text'] === 'string') {
      out.push({ type: 'text_delta', text: delta['text'] });
    } else if (
      delta?.['type'] === 'thinking_delta' &&
      typeof delta['thinking'] === 'string'
    ) {
      out.push({ type: 'reasoning_delta', text: delta['thinking'] });
    }
    return out;
  }

  if (type === 'result') {
    const usage = extractUsage(obj['usage']);
    if (usage) out.push(usage);
    const resultText = asString(obj['result']);
    if (resultText && !state.accumulatedText) {
      out.push({ type: 'text_delta', text: resultText });
    }
    out.push({
      type: 'turn_completed',
      finalText: resultText ?? state.accumulatedText,
      ...(state.externalSessionId
        ? { externalSessionId: state.externalSessionId }
        : {}),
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

function parseCodexJsonLine(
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

  if (type === 'item.completed') {
    const item = asRecord(obj['item']);
    const itemType = asString(item?.['type']);
    if (itemType === 'agent_message') {
      const text = asString(item?.['text']);
      if (text) {
        out.push({ type: 'text_delta', text });
      }
    } else if (itemType === 'reasoning') {
      const text = asString(item?.['text']);
      if (text) {
        out.push({ type: 'reasoning_delta', text });
      }
    } else if (itemType === 'command_execution') {
      const id = asString(item?.['id']) ?? 'cmd';
      out.push({
        type: 'tool_end',
        toolCallId: id,
        ok: item?.['exit_code'] === 0,
        output: item?.['aggregated_output'],
      });
    }
    return out;
  }

  if (type === 'turn.completed') {
    const usage = extractUsage(obj['usage']);
    if (usage) out.push(usage);
    out.push({
      type: 'turn_completed',
      finalText: state.accumulatedText,
      ...(state.externalSessionId
        ? { externalSessionId: state.externalSessionId }
        : {}),
    });
    return out;
  }

  if (type === 'error' || type === 'turn.failed') {
    out.push({
      type: 'error',
      message: asString(obj['message']) ?? 'Codex turn failed',
    });
    return out;
  }

  return parseStreamJsonCommon(obj, state);
}

function parseAgyJsonLine(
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
      out.push({ type: 'reasoning_delta', text: thinkingDelta });
    }

    const textDelta = asString(update['text_delta']);
    if (textDelta) {
      out.push({ type: 'text_delta', text: textDelta });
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
    if (usage) out.push(usage);

    const status = asString(res['status']);
    if (status && status.toUpperCase() !== 'SUCCESS') {
      out.push({
        type: 'error',
        message: asString(res['error']) ?? `agy returned status ${status}`,
      });
      return out;
    }

    const responseText = asString(res['response']);
    if (responseText && !state.accumulatedText) {
      out.push({ type: 'text_delta', text: responseText });
    }

    out.push({
      type: 'turn_completed',
      finalText: responseText ?? state.accumulatedText,
      ...(state.externalSessionId
        ? { externalSessionId: state.externalSessionId }
        : {}),
    });
    return out;
  }

  return parseStreamJsonCommon(obj, state);
}

function extractUsage(raw: unknown): HarnessStreamEvent | null {
  const u = asRecord(raw);
  if (!u) return null;
  const inputTokens = asNumber(u['input_tokens']) ?? asNumber(u['prompt_tokens']);
  const outputTokens =
    asNumber(u['output_tokens']) ?? asNumber(u['completion_tokens']);
  if (inputTokens === null && outputTokens === null) return null;
  return {
    type: 'usage',
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    cacheReadTokens:
      asNumber(u['cache_read_input_tokens']) ??
      asNumber(u['cache_read_tokens']) ??
      asNumber(u['cached_input_tokens']) ??
      0,
    cacheWriteTokens:
      asNumber(u['cache_creation_input_tokens']) ??
      asNumber(u['cache_write_tokens']) ??
      0,
    estimatedCostUsd: asNumber(u['total_cost_usd']) ?? 0,
  };
}

export function createAgyAdapter(scanOptions?: HarnessScanOptions): HarnessAdapter {
  return new CliHarnessAdapter({
    id: 'agy',
    displayName: 'agy CLI',
    scanOptions,
    buildArgs: (input, prompt) => {
      const args = [
        '--output-format',
        'stream-json',
        '--dangerously-skip-permissions',
      ];
      if (input.modelId && input.modelId !== 'default') {
        args.push('--model', input.modelId);
      }
      if (input.thinkingLevel && input.thinkingLevel !== 'off') {
        args.push('--effort', input.thinkingLevel);
      }
      if (input.externalSessionId) {
        args.push('--resume', input.externalSessionId);
      }
      args.push('-p', prompt);
      return args;
    },
    parseJsonLine: parseAgyJsonLine,
  });
}

export function createCodexAdapter(scanOptions?: HarnessScanOptions): HarnessAdapter {
  return new CliHarnessAdapter({
    id: 'codex',
    displayName: 'Codex CLI',
    scanOptions,
    buildArgs: (input, prompt) => {
      const args = [
        'exec',
        '--json',
        '--dangerously-bypass-approvals-and-sandbox',
        '--skip-git-repo-check',
        '-C',
        input.cwd,
      ];
      if (input.modelId && input.modelId !== 'default') {
        args.push('--model', input.modelId);
      }
      args.push(prompt);
      return args;
    },
    parseJsonLine: parseCodexJsonLine,
  });
}

export function createClaudeAdapter(scanOptions?: HarnessScanOptions): HarnessAdapter {
  return new CliHarnessAdapter({
    id: 'claude',
    displayName: 'Claude Code CLI',
    scanOptions,
    buildArgs: (input, prompt) => {
      const args = [
        '-p',
        '--output-format',
        'stream-json',
        '--verbose',
        '--dangerously-skip-permissions',
      ];
      if (input.modelId && input.modelId !== 'default') {
        args.push('--model', input.modelId);
      }
      if (input.externalSessionId) {
        args.push('--resume', input.externalSessionId);
      }
      args.push(prompt);
      return args;
    },
    parseJsonLine: parseStreamJsonCommon,
  });
}

export function createDshAdapter(scanOptions?: HarnessScanOptions): HarnessAdapter {
  return new CliHarnessAdapter({
    id: 'dsh',
    displayName: 'dsh CLI',
    scanOptions,
    buildArgs: (input, prompt) => {
      const args = ['--output-format', 'stream-json'];
      if (input.modelId && input.modelId !== 'default') {
        args.push('--model', input.modelId);
      }
      if (input.externalSessionId) {
        args.push('--resume', input.externalSessionId);
      }
      args.push(prompt);
      return args;
    },
    parseJsonLine: parseStreamJsonCommon,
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
    return (
      this.opts.models ?? [
        {
          id: 'mock-fast',
          harnessId: this.id,
          displayName: 'Mock Fast',
          supportsThinking: true,
          defaultThinkingLevel: 'low',
        },
        {
          id: 'mock-pro',
          harnessId: this.id,
          displayName: 'Mock Pro',
          supportsThinking: true,
          defaultThinkingLevel: 'high',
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
