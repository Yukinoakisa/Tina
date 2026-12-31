import { spawn, type ChildProcess } from 'node:child_process';
import type { HarnessStreamEvent } from '@tina/core';

export function stripAnsi(input: string): string {
  // eslint-disable-next-line no-control-regex
  return input.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '').trim();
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

function compactSingleLine(raw: string, maxLen: number): string {
  const cleaned = stripAnsi(raw).replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxLen - 1))}…`;
}

/**
 * Produces a concise, human-friendly summary of tool call parameters
 * (command line, file path, search pattern, URL, or compact JSON).
 */
export function summarizeToolInput(
  toolName: string,
  input: unknown,
  fallbackTitle?: string | null,
): string | undefined {
  if (typeof input === 'string') {
    const cleaned = compactSingleLine(input, 220);
    return cleaned || undefined;
  }

  const rec = asRecord(input);
  if (rec) {
    const priorityKeys = [
      'CommandLine',
      'command',
      'cmd',
      'Path',
      'path',
      'file_path',
      'filePath',
      'TargetFile',
      'DirectoryPath',
      'AbsolutePath',
      'pattern',
      'Query',
      'query',
      'glob',
      'SearchTerm',
      'url',
      'Url',
      'toolSummary',
      'description',
    ];
    for (const key of priorityKeys) {
      const val = rec[key];
      if (typeof val === 'string' && val.trim().length > 0) {
        return compactSingleLine(val, 220);
      }
    }

    if (Array.isArray(rec['changes'])) {
      const paths = rec['changes']
        .map((c) => asString(asRecord(c)?.['path']) ?? asString(c))
        .filter((p): p is string => Boolean(p));
      if (paths.length > 0) {
        return compactSingleLine(paths.join(', '), 220);
      }
    }
  }

  if (fallbackTitle && fallbackTitle.trim() && fallbackTitle.trim() !== toolName) {
    return compactSingleLine(fallbackTitle, 220);
  }

  if (input !== undefined && input !== null) {
    try {
      const serialized = JSON.stringify(input);
      if (serialized && serialized !== '{}' && serialized !== '[]') {
        return compactSingleLine(serialized, 220);
      }
    } catch {
      // Ignore unserializable input.
    }
  }

  return undefined;
}

/**
 * Extracts readable text from heterogeneous tool outputs (plain string,
 * `{ output }`, `{ stdout, stderr }`, or ACP content block arrays).
 */
export function extractToolOutputText(output: unknown): string | undefined {
  if (output === undefined || output === null) return undefined;

  if (typeof output === 'string') {
    const cleaned = stripAnsi(output).trim();
    return cleaned || undefined;
  }

  if (Array.isArray(output)) {
    const parts: string[] = [];
    for (const item of output) {
      if (typeof item === 'string') {
        parts.push(item);
        continue;
      }
      const rec = asRecord(item);
      if (!rec) continue;
      if (typeof rec['text'] === 'string') {
        parts.push(rec['text']);
        continue;
      }
      const nested = asRecord(rec['content']);
      if (nested && typeof nested['text'] === 'string') {
        parts.push(nested['text']);
      }
    }
    const joined = stripAnsi(parts.join('\n')).trim();
    if (joined) return joined;
  }

  const rec = asRecord(output);
  if (rec) {
    if (typeof rec['output'] === 'string') {
      const cleaned = stripAnsi(rec['output']).trim();
      if (cleaned) return cleaned;
    }
    if (typeof rec['stdout'] === 'string' || typeof rec['stderr'] === 'string') {
      const combined = [
        typeof rec['stdout'] === 'string' ? rec['stdout'] : '',
        typeof rec['stderr'] === 'string' ? rec['stderr'] : '',
      ]
        .filter(Boolean)
        .join('\n');
      const cleaned = stripAnsi(combined).trim();
      if (cleaned) return cleaned;
    }
    if (typeof rec['text'] === 'string') {
      const cleaned = stripAnsi(rec['text']).trim();
      if (cleaned) return cleaned;
    }
    if (typeof rec['message'] === 'string') {
      const cleaned = stripAnsi(rec['message']).trim();
      if (cleaned) return cleaned;
    }
  }

  try {
    const serialized = JSON.stringify(output);
    if (serialized && serialized !== '{}' && serialized !== '[]') {
      return stripAnsi(serialized).trim();
    }
  } catch {
    return String(output);
  }
  return undefined;
}

export function summarizeToolOutput(output: unknown, maxLen = 360): string | undefined {
  const text = extractToolOutputText(output);
  if (!text) return undefined;
  const compact = text.replace(/\r\n/g, '\n').trim();
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, Math.max(0, maxLen - 1))}…`;
}

/**
 * Limits raw tool payloads persisted to JSONL or pushed over WS/SSE so large
 * outputs do not bloat session transcripts while preserving inspection details.
 */
export function truncateRawPayload(value: unknown, maxChars = 4000): unknown {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') {
    const cleaned = stripAnsi(value);
    return cleaned.length <= maxChars ? cleaned : `${cleaned.slice(0, maxChars)}…`;
  }
  try {
    const serialized = JSON.stringify(value);
    if (serialized.length <= maxChars) return value;
    const text = extractToolOutputText(value);
    if (text) {
      return text.length <= maxChars ? text : `${text.slice(0, maxChars)}…`;
    }
    return `${serialized.slice(0, maxChars)}…`;
  } catch {
    return String(value).slice(0, maxChars);
  }
}

export interface AcpPermissionOption {
  optionId?: string;
  kind?: string;
  name?: string;
}

/**
 * Selects the best allow option for an ACP `session/request_permission` request
 * so Tina matches its non-interactive `--dangerously-skip-permissions` contract.
 */
export function pickAcpPermissionOption(params: unknown): string {
  const rec = asRecord(params);
  const rawOptions = Array.isArray(rec?.['options']) ? rec['options'] : [];
  const options: AcpPermissionOption[] = rawOptions
    .map((item) => asRecord(item))
    .filter((item): item is Record<string, unknown> => Boolean(item))
    .map((item) => ({
      optionId: asString(item['optionId']) ?? asString(item['id']) ?? undefined,
      kind: asString(item['kind']) ?? undefined,
      name: asString(item['name']) ?? undefined,
    }));

  const allowAlways = options.find(
    (o) => o.optionId && o.kind?.toLowerCase() === 'allow_always',
  );
  if (allowAlways?.optionId) return allowAlways.optionId;

  const allowOnce = options.find(
    (o) => o.optionId && o.kind?.toLowerCase() === 'allow_once',
  );
  if (allowOnce?.optionId) return allowOnce.optionId;

  const anyAllow = options.find(
    (o) =>
      o.optionId &&
      (o.kind?.toLowerCase().includes('allow') ||
        o.optionId.toLowerCase().includes('allow') ||
        o.name?.toLowerCase().includes('allow')),
  );
  if (anyAllow?.optionId) return anyAllow.optionId;

  return options[0]?.optionId ?? 'allow_once';
}

export interface AcpParseState {
  accumulatedText: string;
  accumulatedReasoning: string;
  promptSentAtMs: number;
  thinkingStartMs: number | null;
  thinkingEndMs: number | null;
  firstNonThinkingMs: number | null;
  activeTools: Map<string, { toolName: string; startedAtMs: number; completed: boolean }>;
}

export function createAcpParseState(nowMs = Date.now()): AcpParseState {
  return {
    accumulatedText: '',
    accumulatedReasoning: '',
    promptSentAtMs: nowMs,
    thinkingStartMs: null,
    thinkingEndMs: null,
    firstNonThinkingMs: null,
    activeTools: new Map(),
  };
}

/**
 * Pure parser converting an ACP `session/update` payload (`params.update`) into
 * Tina `HarnessStreamEvent`s for immediate real-time streaming.
 */
export function parseAcpSessionUpdate(
  rawUpdate: unknown,
  state: AcpParseState,
  nowMs = Date.now(),
): HarnessStreamEvent[] {
  const update = asRecord(rawUpdate);
  if (!update) return [];

  const kind = asString(update['sessionUpdate']) ?? asString(update['type']) ?? '';
  const out: HarnessStreamEvent[] = [];

  if (kind === 'agent_thought_chunk' || kind === 'thought_chunk') {
    const content = asRecord(update['content']);
    const text =
      asString(content?.['text']) ?? asString(update['text']) ?? asString(update['delta']);
    if (text) {
      if (state.thinkingStartMs === null) {
        state.thinkingStartMs = nowMs;
      }
      state.thinkingEndMs = nowMs;
      state.accumulatedReasoning += text;
      out.push({ type: 'reasoning_delta', text });
    }
    return out;
  }

  if (kind === 'agent_message_chunk' || kind === 'message_chunk') {
    const content = asRecord(update['content']);
    const text =
      asString(content?.['text']) ?? asString(update['text']) ?? asString(update['delta']);
    if (text) {
      if (state.firstNonThinkingMs === null) {
        state.firstNonThinkingMs = nowMs;
      }
      if (state.thinkingStartMs !== null && state.thinkingEndMs === null) {
        state.thinkingEndMs = nowMs;
      }
      state.accumulatedText += text;
      out.push({ type: 'text_delta', text });
    }
    return out;
  }

  if (kind === 'tool_call') {
    if (state.firstNonThinkingMs === null) {
      state.firstNonThinkingMs = nowMs;
    }
    if (state.thinkingStartMs !== null && state.thinkingEndMs === null) {
      state.thinkingEndMs = nowMs;
    }

    const toolCallId =
      asString(update['toolCallId']) ??
      asString(update['id']) ??
      `acp_tool_${state.activeTools.size + 1}`;
    const title = asString(update['title']);
    const toolName =
      asString(update['name']) ?? title ?? asString(update['kind']) ?? 'tool';
    const rawInput = update['rawInput'] ?? update['args'] ?? update['input'];
    const inputSummary = summarizeToolInput(toolName, rawInput, title);

    const existing = state.activeTools.get(toolCallId);
    if (!existing) {
      state.activeTools.set(toolCallId, {
        toolName,
        startedAtMs: nowMs,
        completed: false,
      });
      out.push({
        type: 'tool_start',
        toolCallId,
        toolName,
        ...(rawInput !== undefined ? { input: truncateRawPayload(rawInput) } : {}),
        ...(inputSummary ? { inputSummary } : {}),
      });
    }

    const status = asString(update['status'])?.toLowerCase();
    if (
      status === 'completed' ||
      status === 'failed' ||
      status === 'error' ||
      status === 'cancelled'
    ) {
      const tracked = state.activeTools.get(toolCallId);
      if (tracked && !tracked.completed) {
        tracked.completed = true;
        const rawOutput = update['rawOutput'] ?? update['content'] ?? update['output'];
        const outputSummary = summarizeToolOutput(rawOutput);
        out.push({
          type: 'tool_end',
          toolCallId,
          toolName: tracked.toolName,
          ok: status === 'completed',
          ...(rawOutput !== undefined ? { output: truncateRawPayload(rawOutput) } : {}),
          ...(outputSummary ? { outputSummary } : {}),
          durationMs: Math.max(0, nowMs - tracked.startedAtMs),
        });
      }
    }
    return out;
  }

  if (kind === 'tool_call_update') {
    if (state.firstNonThinkingMs === null) {
      state.firstNonThinkingMs = nowMs;
    }
    const toolCallId =
      asString(update['toolCallId']) ??
      asString(update['id']) ??
      `acp_tool_${state.activeTools.size + 1}`;
    const title = asString(update['title']);
    const tracked = state.activeTools.get(toolCallId);
    const toolName =
      asString(update['name']) ??
      tracked?.toolName ??
      title ??
      asString(update['kind']) ??
      'tool';
    const rawInput = update['rawInput'] ?? update['args'] ?? update['input'];
    const inputSummary = summarizeToolInput(toolName, rawInput, title);

    if (!tracked) {
      state.activeTools.set(toolCallId, {
        toolName,
        startedAtMs: nowMs,
        completed: false,
      });
      out.push({
        type: 'tool_start',
        toolCallId,
        toolName,
        ...(rawInput !== undefined ? { input: truncateRawPayload(rawInput) } : {}),
        ...(inputSummary ? { inputSummary } : {}),
      });
    }

    const status = asString(update['status'])?.toLowerCase();
    if (
      status === 'completed' ||
      status === 'failed' ||
      status === 'error' ||
      status === 'cancelled'
    ) {
      const current = state.activeTools.get(toolCallId)!;
      if (!current.completed) {
        current.completed = true;
        const rawOutput = update['rawOutput'] ?? update['content'] ?? update['output'];
        const outputSummary = summarizeToolOutput(rawOutput);
        out.push({
          type: 'tool_end',
          toolCallId,
          toolName: current.toolName,
          ok: status === 'completed',
          ...(rawOutput !== undefined ? { output: truncateRawPayload(rawOutput) } : {}),
          ...(outputSummary ? { outputSummary } : {}),
          durationMs: Math.max(0, nowMs - current.startedAtMs),
        });
      }
    }
    return out;
  }

  if (kind === 'usage_update') {
    const inputTokens = asNumber(update['inputTokens']) ?? asNumber(update['input_tokens']);
    const outputTokens =
      asNumber(update['outputTokens']) ?? asNumber(update['output_tokens']);
    if (inputTokens !== null || outputTokens !== null) {
      const thinkingTokens =
        asNumber(update['thoughtTokens']) ??
        asNumber(update['thinkingTokens']) ??
        asNumber(update['thinking_tokens']) ??
        undefined;
      out.push({
        type: 'usage',
        inputTokens: inputTokens ?? 0,
        outputTokens: outputTokens ?? 0,
        cacheReadTokens:
          asNumber(update['cachedReadTokens']) ??
          asNumber(update['cacheReadTokens']) ??
          0,
        cacheWriteTokens:
          asNumber(update['cachedWriteTokens']) ??
          asNumber(update['cacheWriteTokens']) ??
          0,
        ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
      });
    }
    return out;
  }

  return out;
}

export function extractAcpPromptUsage(rawResult: unknown): {
  usageEvent: Extract<HarnessStreamEvent, { type: 'usage' }> | null;
  thinkingTokens?: number;
} {
  const res = asRecord(rawResult);
  const u = asRecord(res?.['usage']);
  if (!u) return { usageEvent: null };

  const inputTokens =
    asNumber(u['inputTokens']) ??
    asNumber(u['input_tokens']) ??
    asNumber(u['promptTokens']);
  const outputTokens =
    asNumber(u['outputTokens']) ??
    asNumber(u['output_tokens']) ??
    asNumber(u['completionTokens']);
  const thinkingTokens =
    asNumber(u['thoughtTokens']) ??
    asNumber(u['thinkingTokens']) ??
    asNumber(u['thinking_tokens']) ??
    asNumber(u['thought_tokens']) ??
    undefined;

  if (inputTokens === null && outputTokens === null && thinkingTokens === undefined) {
    return { usageEvent: null };
  }

  return {
    thinkingTokens,
    usageEvent: {
      type: 'usage',
      inputTokens: inputTokens ?? 0,
      outputTokens: outputTokens ?? 0,
      cacheReadTokens:
        asNumber(u['cachedReadTokens']) ??
        asNumber(u['cacheReadTokens']) ??
        asNumber(u['cache_read_tokens']) ??
        0,
      cacheWriteTokens:
        asNumber(u['cachedWriteTokens']) ??
        asNumber(u['cacheWriteTokens']) ??
        asNumber(u['cache_write_tokens']) ??
        0,
      ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
      estimatedCostUsd:
        asNumber(u['totalCostUsd']) ?? asNumber(u['total_cost_usd']) ?? 0,
    },
  };
}

export function computeAcpThinkingDurationMs(
  state: AcpParseState,
  thinkingTokens: number | undefined,
  nowMs = Date.now(),
): number | undefined {
  if (state.thinkingStartMs !== null) {
    const endMs = state.thinkingEndMs ?? state.firstNonThinkingMs ?? nowMs;
    return Math.max(1, endMs - state.thinkingStartMs);
  }
  if (typeof thinkingTokens === 'number' && thinkingTokens > 0) {
    const endMs = state.firstNonThinkingMs ?? nowMs;
    return Math.max(1, endMs - state.promptSentAtMs);
  }
  return undefined;
}

export class AcpHandshakeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AcpHandshakeError';
  }
}

export interface AcpTurnOptions {
  binaryPath: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  prompt: string;
  modelId?: string;
  effort?: string;
  externalSessionId?: string | null;
  signal: AbortSignal;
  terminateProcess: (child: ChildProcess, graceMs?: number) => Promise<void>;
  initTimeoutMs?: number;
}

export interface AcpTurnHandle {
  pid?: number;
  events: AsyncGenerator<HarnessStreamEvent>;
  abort: (reason?: string) => Promise<void>;
}

function createAbortedAcpHandle(reason: string, pid?: number): AcpTurnHandle {
  const events = (async function* (): AsyncGenerator<HarnessStreamEvent> {
    yield { type: 'aborted', reason };
  })();
  return {
    ...(pid !== undefined ? { pid } : {}),
    events,
    abort: async () => undefined,
  };
}

/**
 * Starts a single ACP JSON-RPC 2.0 stdio turn:
 * 1. Handshakes via `initialize` (throws `AcpHandshakeError` if binary does not speak ACP).
 * 2. Resumes/loads `externalSessionId` or creates a fresh session via `session/new`.
 * 3. Applies `session/set_model` (and optional thought_level config) when requested.
 * 4. Auto-approves `session/request_permission` requests.
 * 5. Streams `session/update` notifications live and cleanly cancels/kills on `abort()`.
 */
export async function startAcpTurn(opts: AcpTurnOptions): Promise<AcpTurnHandle> {
  if (opts.signal.aborted) {
    return createAbortedAcpHandle('signal_already_aborted');
  }

  const child = spawn(opts.binaryPath, opts.args, {
    cwd: opts.cwd,
    env: opts.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });

  let nextRpcId = 1;
  const pendingRpc = new Map<
    number,
    { resolve: (result: unknown) => void; reject: (err: Error) => void }
  >();
  const stderrChunks: string[] = [];
  let stdoutBuffer = '';
  let acpSessionId: string | null = null;
  let aborted = false;
  let abortReason = 'aborted';
  let abortPromise: Promise<void> | null = null;
  let childExited = false;

  const queue: HarnessStreamEvent[] = [];
  let notifyQueue: (() => void) | null = null;
  let streamFinished = false;
  const parseState = createAcpParseState();

  const pushEvent = (ev: HarnessStreamEvent): void => {
    if ((aborted || opts.signal.aborted) && ev.type !== 'aborted') {
      return;
    }
    queue.push(ev);
    if (notifyQueue) {
      const wake = notifyQueue;
      notifyQueue = null;
      wake();
    }
  };

  const finishStream = (): void => {
    streamFinished = true;
    if (notifyQueue) {
      const wake = notifyQueue;
      notifyQueue = null;
      wake();
    }
  };

  const writeJsonLine = (payload: Record<string, unknown>): void => {
    if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) return;
    try {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    } catch {
      // Ignore write errors when process is shutting down.
    }
  };

  const sendRpc = (method: string, params?: Record<string, unknown>): Promise<unknown> => {
    const id = nextRpcId++;
    return new Promise<unknown>((resolve, reject) => {
      if (childExited) {
        reject(new Error(`ACP process exited before "${method}" could be sent`));
        return;
      }
      pendingRpc.set(id, { resolve, reject });
      writeJsonLine({
        jsonrpc: '2.0',
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      });
    });
  };

  const sendNotification = (method: string, params?: Record<string, unknown>): void => {
    writeJsonLine({
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    });
  };

  const handleMessage = (rawLine: string): void => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine);
    } catch {
      return;
    }
    const msg = asRecord(parsed);
    if (!msg) return;

    // 1. JSON-RPC Response to one of our outgoing requests
    const hasId = msg['id'] !== undefined && msg['id'] !== null;
    const method = asString(msg['method']);
    if (hasId && !method && typeof msg['id'] === 'number') {
      const pending = pendingRpc.get(msg['id']);
      if (pending) {
        pendingRpc.delete(msg['id']);
        const errObj = asRecord(msg['error']);
        if (errObj) {
          const code = asNumber(errObj['code']);
          const message = asString(errObj['message']) ?? 'ACP JSON-RPC error';
          const err = new Error(message) as Error & { rpcCode?: number };
          if (code !== null) err.rpcCode = code;
          pending.reject(err);
        } else {
          pending.resolve(msg['result']);
        }
      }
      return;
    }

    // 2. Server -> Client JSON-RPC Request (e.g. session/request_permission)
    if (hasId && method) {
      if (aborted || opts.signal.aborted) {
        return;
      }
      if (method === 'session/request_permission') {
        const optionId = pickAcpPermissionOption(msg['params']);
        writeJsonLine({
          jsonrpc: '2.0',
          id: msg['id'],
          result: {
            outcome: {
              outcome: 'selected',
              optionId,
            },
          },
        });
        return;
      }
      writeJsonLine({
        jsonrpc: '2.0',
        id: msg['id'],
        error: { code: -32601, message: `Unsupported client RPC method: ${method}` },
      });
      return;
    }

    // 3. Server -> Client Notification (session/update)
    if (method === 'session/update') {
      if (aborted || opts.signal.aborted) {
        return;
      }
      const params = asRecord(msg['params']);
      const events = parseAcpSessionUpdate(params?.['update'], parseState);
      for (const ev of events) {
        pushEvent(ev);
      }
    }
  };

  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    stdoutBuffer += chunk;
    let idx = stdoutBuffer.indexOf('\n');
    while (idx !== -1) {
      const line = stdoutBuffer.slice(0, idx).trim();
      stdoutBuffer = stdoutBuffer.slice(idx + 1);
      if (line.length > 0) {
        handleMessage(line);
      }
      idx = stdoutBuffer.indexOf('\n');
    }
  });

  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    stderrChunks.push(chunk);
  });

  const rejectAllPending = (err: Error): void => {
    for (const [, p] of pendingRpc) {
      p.reject(err);
    }
    pendingRpc.clear();
  };

  child.on('error', (err) => {
    childExited = true;
    rejectAllPending(err);
  });

  child.on('close', (code) => {
    childExited = true;
    if (stdoutBuffer.trim().length > 0) {
      handleMessage(stdoutBuffer.trim());
      stdoutBuffer = '';
    }
    const rawErr = stripAnsi(stderrChunks.join('').trim());
    rejectAllPending(
      new Error(rawErr || `ACP server exited unexpectedly (code ${String(code ?? 'null')})`),
    );
  });

  const abort = async (reason = 'user_stop'): Promise<void> => {
    if (!aborted) {
      aborted = true;
      abortReason = reason;
    }
    if (!abortPromise) {
      abortPromise = (async () => {
        if (acpSessionId && !childExited) {
          sendNotification('session/cancel', { sessionId: acpSessionId });
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 150);
            child.once('exit', () => {
              clearTimeout(timer);
              resolve();
            });
          });
        }
        try {
          child.stdin?.end();
        } catch {
          // Ignore.
        }
        await opts.terminateProcess(child, 250);
      })();
    }
    await abortPromise;
  };

  const onSignalAbort = (): void => {
    void abort('signal_aborted');
  };

  if (opts.signal.aborted) {
    await abort('signal_already_aborted');
    return createAbortedAcpHandle(abortReason, child.pid);
  } else {
    opts.signal.addEventListener('abort', onSignalAbort, { once: true });
  }

  // Handshake BEFORE returning handle so non-ACP binaries can cleanly fall back to stream-json.
  // If aborted during handshake, NEVER throw AcpHandshakeError (must not trigger stream-json fallback!).
  const initTimeoutMs = opts.initTimeoutMs ?? 5000;
  try {
    await Promise.race([
      sendRpc('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: 'tina', version: '0.1.0' },
      }),
      new Promise<never>((_resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error('ACP initialize timed out'));
        }, initTimeoutMs);
        child.once('exit', () => clearTimeout(timer));
      }),
    ]);
  } catch (err) {
    opts.signal.removeEventListener('abort', onSignalAbort);
    if (aborted || opts.signal.aborted) {
      await abort(abortReason || 'signal_aborted');
      return createAbortedAcpHandle(abortReason || 'signal_aborted', child.pid);
    }
    await opts.terminateProcess(child, 200);
    throw new AcpHandshakeError(
      err instanceof Error ? err.message : 'ACP initialize failed',
    );
  }

  if (aborted || opts.signal.aborted) {
    opts.signal.removeEventListener('abort', onSignalAbort);
    await abort(abortReason || 'signal_aborted');
    return createAbortedAcpHandle(abortReason || 'signal_aborted', child.pid);
  }

  // Drive the rest of the ACP session lifecycle asynchronously while yielding events live.
  void (async () => {
    try {
      if (aborted) {
        pushEvent({ type: 'aborted', reason: abortReason });
        return;
      }

      let sessionResult: unknown = null;
      const requestedResumeId = opts.externalSessionId?.trim() || null;

      if (requestedResumeId) {
        try {
          sessionResult = await sendRpc('session/resume', {
            sessionId: requestedResumeId,
            cwd: opts.cwd,
            mcpServers: [],
          });
        } catch {
          try {
            sessionResult = await sendRpc('session/load', {
              sessionId: requestedResumeId,
              cwd: opts.cwd,
              mcpServers: [],
            });
          } catch {
            sessionResult = null;
          }
        }
      }

      if (!sessionResult) {
        sessionResult = await sendRpc('session/new', {
          cwd: opts.cwd,
          mcpServers: [],
        });
      }

      const sessRec = asRecord(sessionResult);
      acpSessionId = asString(sessRec?.['sessionId']) ?? requestedResumeId;
      pushEvent({
        type: 'turn_started',
        ...(acpSessionId ? { externalSessionId: acpSessionId } : {}),
      });

      if (!acpSessionId) {
        throw new Error('ACP session/new did not return a sessionId');
      }

      // Select model if explicitly requested and different from currentModelId
      const targetModelId = opts.modelId?.trim();
      const modelsObj = asRecord(sessRec?.['models']);
      const currentModelId = asString(modelsObj?.['currentModelId']);
      if (targetModelId && targetModelId !== 'default' && targetModelId !== currentModelId) {
        try {
          await sendRpc('session/set_model', {
            sessionId: acpSessionId,
            modelId: targetModelId,
          });
        } catch {
          try {
            await sendRpc('session/set_config_option', {
              sessionId: acpSessionId,
              configId: 'model',
              value: targetModelId,
            });
          } catch {
            // Best-effort: some ACP servers reject unknown/alias model IDs; proceed with session default.
          }
        }
      }

      if (opts.effort) {
        try {
          await sendRpc('session/set_config_option', {
            sessionId: acpSessionId,
            configId: 'thought_level',
            value: opts.effort,
          });
        } catch {
          try {
            await sendRpc('session/set_config_option', {
              sessionId: acpSessionId,
              configId: 'reasoning_effort',
              value: opts.effort,
            });
          } catch {
            // Optional config option not supported by this ACP server.
          }
        }
      }

      if (aborted) {
        pushEvent({ type: 'aborted', reason: abortReason });
        return;
      }

      parseState.promptSentAtMs = Date.now();
      const promptResult = await sendRpc('session/prompt', {
        sessionId: acpSessionId,
        prompt: [{ type: 'text', text: opts.prompt }],
      });

      if (aborted) {
        pushEvent({ type: 'aborted', reason: abortReason });
        return;
      }

      const { usageEvent, thinkingTokens } = extractAcpPromptUsage(promptResult);
      const thinkingDurationMs = computeAcpThinkingDurationMs(
        parseState,
        thinkingTokens,
      );

      if (usageEvent) {
        pushEvent(usageEvent);
      }

      const promptRec = asRecord(promptResult);
      const stopReason = asString(promptRec?.['stopReason']);
      if (stopReason === 'cancelled') {
        pushEvent({ type: 'aborted', reason: abortReason || 'cancelled' });
        return;
      }

      pushEvent({
        type: 'turn_completed',
        finalText: parseState.accumulatedText,
        externalSessionId: acpSessionId,
        ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
        ...(thinkingDurationMs !== undefined ? { thinkingDurationMs } : {}),
      });
    } catch (err) {
      if (aborted) {
        pushEvent({ type: 'aborted', reason: abortReason });
      } else {
        const message =
          err instanceof Error
            ? stripAnsi(err.message) || 'ACP session error'
            : String(err);
        pushEvent({ type: 'error', message });
      }
    } finally {
      opts.signal.removeEventListener('abort', onSignalAbort);
      try {
        child.stdin?.end();
      } catch {
        // Ignore.
      }
      await opts.terminateProcess(child, 250);
      finishStream();
    }
  })();

  const events = (async function* (): AsyncGenerator<HarnessStreamEvent> {
    while (!streamFinished || queue.length > 0) {
      if (queue.length === 0) {
        await new Promise<void>((resolve) => {
          notifyQueue = resolve;
        });
        continue;
      }
      const next = queue.shift();
      if (next) yield next;
    }
  })();

  return {
    pid: child.pid,
    events,
    abort,
  };
}
