import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  TINA_SYSTEM_BOT_ID,
  type DaemonEvent,
  type HarnessAdapter,
  type HarnessDescriptor,
  type HarnessId,
  type HarnessModelDescriptor,
  type HarnessRunHandle,
  type HarnessRunInput,
  type HarnessStreamEvent,
} from '@tina/core';
import { loadDaemonConfig } from '../src/config.js';
import {
  createAcpParseState,
  parseAcpSessionUpdate,
  parseClaudeJsonLine,
  parseCodexJsonLine,
  parseDshJsonLine,
  type StreamParseState,
} from '../src/harness/adapters.js';
import { TinaDaemon } from '../src/server.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tina-step-timeline-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

function createScriptedAdapter(
  eventFactory: (input: HarnessRunInput) => AsyncGenerator<HarnessStreamEvent>,
): HarnessAdapter {
  const models: HarnessModelDescriptor[] = [
    {
      id: 'mock-pro',
      harnessId: 'mock',
      displayName: 'Mock Pro',
      supportsThinking: true,
    },
  ];
  return {
    id: 'mock',
    displayName: 'Scripted Mock',
    probe: async (): Promise<HarnessDescriptor> => ({
      id: 'mock',
      name: 'Scripted Mock',
      binaryPath: '/mock/bin',
      version: '1.0.0',
      available: true,
      capabilities: {
        nativeResume: true,
        hotModelSwitch: true,
        streaming: true,
        thinkingLevels: ['medium', 'high'],
        structuredEvents: true,
        worktreeAware: true,
      },
      models,
      scannedAt: new Date().toISOString(),
    }),
    listModels: async () => models,
    supportsNativeResume: () => true,
    run: async (input: HarnessRunInput): Promise<HarnessRunHandle> => ({
      events: eventFactory(input),
      abort: async () => undefined,
    }),
  };
}

describe('Chronological TurnStep timeline state machine, persistence, mirroring, and interruption', () => {
  it('splits thinking -> tool -> thinking -> tool into 4 distinct steps with matching live stepIds, JSONL persistence, and Item sync', async () => {
    const dir = await makeTempDir();
    const cfg = loadDaemonConfig({ TINA_HOME: dir, TINA_HTTP_PORT: '0' });

    const adapter = createScriptedAdapter(async function* () {
      yield { type: 'turn_started', externalSessionId: 'ext_steps_1' };
      // Step 1: thinking (two consecutive chunks)
      yield { type: 'reasoning_delta', text: 'First, list ' };
      await new Promise((r) => setTimeout(r, 15));
      yield { type: 'reasoning_delta', text: 'the workspace files.' };
      // Step 2: tool 1
      yield {
        type: 'tool_start',
        toolCallId: 'tc_1',
        toolName: 'run_command',
        input: { CommandLine: 'ls -la' },
        inputSummary: 'ls -la',
      };
      await new Promise((r) => setTimeout(r, 15));
      yield {
        type: 'tool_end',
        toolCallId: 'tc_1',
        toolName: 'run_command',
        ok: true,
        output: { stdout: 'README.md\npackage.json' },
        outputSummary: 'README.md\npackage.json',
        durationMs: 110,
      };
      // Step 3: thinking again (must become a NEW step, NOT append to step 1!)
      yield { type: 'reasoning_delta', text: '\n\nNow read README.md ' };
      await new Promise((r) => setTimeout(r, 15));
      yield { type: 'reasoning_delta', text: 'to confirm project metadata.' };
      // Step 4: tool 2
      yield {
        type: 'tool_start',
        toolCallId: 'tc_2',
        toolName: 'read_file',
        input: { Path: 'README.md' },
        inputSummary: 'README.md',
      };
      await new Promise((r) => setTimeout(r, 15));
      yield {
        type: 'tool_end',
        toolCallId: 'tc_2',
        toolName: 'read_file',
        ok: true,
        output: '# Tina ADE',
        outputSummary: '# Tina ADE',
        durationMs: 90,
      };
      yield { type: 'text_delta', text: 'Workspace verified cleanly.' };
      yield { type: 'turn_completed', finalText: 'Workspace verified cleanly.' };
    });

    const daemon = new TinaDaemon(cfg, {
      harnesses: new Map<HarnessId, HarnessAdapter>([['mock', adapter]]),
    });

    try {
      const item = daemon.services.store.createItem({ title: 'Audit workspace' });
      const session = daemon.services.store.createSession({
        botId: TINA_SYSTEM_BOT_ID,
        kind: 'bot_main',
        title: 'Main',
        harnessId: 'mock',
        modelId: 'mock-pro',
      });

      const published: DaemonEvent[] = [];
      daemon.services.eventBus.subscribe((env) => {
        if (
          env.event.type === 'session.reasoning' ||
          env.event.type === 'session.tool_call' ||
          env.event.type === 'session.tool_result' ||
          env.event.type === 'session.turn_completed'
        ) {
          published.push(env.event);
        }
      });

      const res = await daemon.services.controlPlane.sendMessage({
        sessionId: session.id,
        prompt: 'Inspect workspace',
        linkedItemId: item.id,
      });

      // 1. Live event sequence & stepId progression
      const stepSequence = published
        .filter((e) => e.type !== 'session.turn_completed')
        .map((e) => `${e.type}:${'stepId' in e ? e.stepId : 'none'}`);
      expect(stepSequence).toEqual([
        'session.reasoning:step_1',
        'session.reasoning:step_1',
        'session.tool_call:step_2',
        'session.tool_result:step_2',
        'session.reasoning:step_3',
        'session.reasoning:step_3',
        'session.tool_call:step_4',
        'session.tool_result:step_4',
      ]);

      // Leading \n\n on step_3 should be stripped when opening the fresh thinking step
      const step3FirstChunk = published.find(
        (e) => e.type === 'session.reasoning' && e.stepId === 'step_3',
      );
      expect(step3FirstChunk?.type === 'session.reasoning' && step3FirstChunk.text).toBe(
        'Now read README.md ',
      );

      // 2. session.turn_completed carries authoritative 4-step snapshot
      const completedEv = published.find((e) => e.type === 'session.turn_completed');
      expect(completedEv?.type === 'session.turn_completed' && completedEv.steps).toHaveLength(4);

      // 3. Reloading from JSONL restores the exact 4 steps in chronological order
      const history = await daemon.services.transcripts.readActiveTurns(session.id);
      const assistant = history.find((t) => t.role === 'assistant');
      expect(assistant?.steps?.map((s) => `${s.id}:${s.kind}:${s.status}`)).toEqual([
        'step_1:thinking:completed',
        'step_2:tools:completed',
        'step_3:thinking:completed',
        'step_4:tools:completed',
      ]);
      expect(assistant?.steps?.[0]?.kind === 'thinking' && assistant.steps[0].content).toBe(
        'First, list the workspace files.',
      );
      expect(assistant?.steps?.[2]?.kind === 'thinking' && assistant.steps[2].content).toBe(
        'Now read README.md to confirm project metadata.',
      );
      expect(
        assistant?.steps?.[1]?.kind === 'tools' && assistant.steps[1].toolCalls[0],
      ).toMatchObject({
        toolCallId: 'tc_1',
        toolName: 'run_command',
        inputSummary: 'ls -la',
        rawInput: { CommandLine: 'ls -la' },
        outputSummary: 'README.md\npackage.json',
      });
      expect(
        assistant?.steps?.[3]?.kind === 'tools' && assistant.steps[3].toolCalls[0],
      ).toMatchObject({
        toolCallId: 'tc_2',
        toolName: 'read_file',
        inputSummary: 'README.md',
        outputSummary: '# Tina ADE',
      });

      // 4. Mirrored Item session JSONL ALSO preserves the identical 4 steps
      expect(res.syncedSessionId).toBeTruthy();
      const itemHistory = await daemon.services.transcripts.readActiveTurns(res.syncedSessionId!);
      const itemAssistant = itemHistory.find((t) => t.role === 'assistant');
      expect(itemAssistant?.steps?.map((s) => `${s.id}:${s.kind}`)).toEqual([
        'step_1:thinking',
        'step_2:tools',
        'step_3:thinking',
        'step_4:tools',
      ]);
    } finally {
      await daemon.stop();
    }
  });

  it('groups parallel/consecutive tool calls into one tools step, marks failed status, and supports token-only thinking', async () => {
    const dir = await makeTempDir();
    const cfg = loadDaemonConfig({ TINA_HOME: dir, TINA_HTTP_PORT: '0' });

    const adapter = createScriptedAdapter(async function* (input) {
      yield { type: 'turn_started' };
      if (input.prompt === 'token-only') {
        yield {
          type: 'usage',
          inputTokens: 100,
          outputTokens: 30,
          thinkingTokens: 193,
        };
        yield { type: 'text_delta', text: 'Done.' };
        yield { type: 'turn_completed', finalText: 'Done.', thinkingTokens: 193, thinkingDurationMs: 700 };
        return;
      }
      // Parallel tools in one step (no thinking between them)
      yield { type: 'tool_start', toolCallId: 'p1', toolName: 'read_file', inputSummary: 'a.ts' };
      yield { type: 'tool_start', toolCallId: 'p2', toolName: 'run_command', inputSummary: 'false' };
      yield { type: 'tool_end', toolCallId: 'p1', toolName: 'read_file', ok: true, durationMs: 40 };
      yield { type: 'tool_end', toolCallId: 'p2', toolName: 'run_command', ok: false, outputSummary: 'exit 1', durationMs: 60 };
      yield { type: 'reasoning_delta', text: 'One tool failed, summarizing.' };
      yield { type: 'text_delta', text: 'Partial check complete.' };
      yield { type: 'turn_completed', finalText: 'Partial check complete.' };
    });

    const daemon = new TinaDaemon(cfg, {
      harnesses: new Map<HarnessId, HarnessAdapter>([['mock', adapter]]),
    });

    try {
      const session = daemon.services.store.createSession({
        botId: TINA_SYSTEM_BOT_ID,
        kind: 'bot_main',
        title: 'Parallel & Token Test',
        harnessId: 'mock',
        modelId: 'mock-pro',
      });

      const parallelRes = await daemon.services.controlPlane.sendMessage({
        sessionId: session.id,
        prompt: 'parallel',
      });
      expect(parallelRes.turn?.steps).toHaveLength(2);
      expect(parallelRes.turn?.steps?.[0]).toMatchObject({
        id: 'step_1',
        kind: 'tools',
        status: 'failed',
      });
      expect(
        parallelRes.turn?.steps?.[0]?.kind === 'tools' &&
          parallelRes.turn.steps[0].toolCalls.map((t) => t.toolCallId),
      ).toEqual(['p1', 'p2']);
      expect(parallelRes.turn?.steps?.[1]).toMatchObject({
        id: 'step_2',
        kind: 'thinking',
        content: 'One tool failed, summarizing.',
        status: 'completed',
      });

      const tokenRes = await daemon.services.controlPlane.sendMessage({
        sessionId: session.id,
        prompt: 'token-only',
      });
      expect(tokenRes.turn?.steps).toHaveLength(1);
      expect(tokenRes.turn?.steps?.[0]).toMatchObject({
        id: 'step_1',
        kind: 'thinking',
        content: '',
        thinkingTokens: 193,
        durationMs: 700,
        status: 'completed',
      });
    } finally {
      await daemon.stop();
    }
  });

  it('preserves completed steps and marks the in-flight step interrupted when cut off by interrupt-now', async () => {
    const dir = await makeTempDir();
    const cfg = loadDaemonConfig({ TINA_HOME: dir, TINA_HTTP_PORT: '0' });

    let releaseHang: (() => void) | null = null;
    let enteredStep3 = false;

    const adapter = createScriptedAdapter(async function* (input) {
      yield { type: 'turn_started', externalSessionId: 'ext_int_1' };
      if (input.prompt === 'Long multi-step run') {
        yield { type: 'reasoning_delta', text: 'Round 1 analysis.' };
        yield { type: 'tool_start', toolCallId: 'tc_int_1', toolName: 'run_command', inputSummary: 'git status' };
        yield { type: 'tool_end', toolCallId: 'tc_int_1', toolName: 'run_command', ok: true, durationMs: 50 };
        yield { type: 'reasoning_delta', text: 'Round 2 still thinking...' };
        enteredStep3 = true;
        await new Promise<void>((resolve) => {
          releaseHang = resolve;
          input.signal.addEventListener('abort', () => resolve(), { once: true });
        });
        yield { type: 'aborted', reason: 'queue_interrupt' };
        return;
      }
      yield { type: 'text_delta', text: 'Interrupted turn handled!' };
      yield { type: 'turn_completed', finalText: 'Interrupted turn handled!' };
    });

    const daemon = new TinaDaemon(cfg, {
      harnesses: new Map<HarnessId, HarnessAdapter>([['mock', adapter]]),
    });

    try {
      const session = daemon.services.store.createSession({
        botId: TINA_SYSTEM_BOT_ID,
        kind: 'bot_main',
        title: 'Interrupt Steps Test',
        harnessId: 'mock',
        modelId: 'mock-pro',
      });

      const abortedEvents: Array<Extract<DaemonEvent, { type: 'session.aborted' }>> = [];
      daemon.services.eventBus.subscribe((env) => {
        if (env.event.type === 'session.aborted') {
          abortedEvents.push(env.event);
        }
      });

      const firstRun = daemon.services.controlPlane.sendMessage({
        sessionId: session.id,
        prompt: 'Long multi-step run',
      });

      const deadline = Date.now() + 3000;
      while (!enteredStep3 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(enteredStep3).toBe(true);

      const queued = await daemon.services.controlPlane.sendMessage({
        sessionId: session.id,
        prompt: 'Urgent pivot',
        deliveryMode: 'queue',
      });
      expect(queued.queued).toBe(true);

      await daemon.services.controlPlane.interruptNowQueuedMessage(
        session.id,
        queued.queueItem!.queueId,
      );
      releaseHang?.();
      await firstRun;

      // Wait briefly for the urgent turn to finish too
      await new Promise((r) => setTimeout(r, 80));

      expect(abortedEvents).toHaveLength(1);
      expect(abortedEvents[0]?.interrupted).toBe(true);
      expect(abortedEvents[0]?.steps?.map((s) => `${s.id}:${s.kind}:${s.status}`)).toEqual([
        'step_1:thinking:completed',
        'step_2:tools:completed',
        'step_3:thinking:interrupted',
      ]);

      const history = await daemon.services.transcripts.readActiveTurns(session.id);
      const interruptedAssistant = history.find((t) => t.role === 'assistant' && t.interrupted);
      expect(interruptedAssistant).toBeDefined();
      expect(interruptedAssistant?.steps?.map((s) => `${s.id}:${s.kind}:${s.status}`)).toEqual([
        'step_1:thinking:completed',
        'step_2:tools:completed',
        'step_3:thinking:interrupted',
      ]);
    } finally {
      await daemon.stop();
    }
  });

  it('emits interleaved thinking -> tool -> thinking -> tool events in strict chronological order across ACP, dsh, codex, and claude parsers', () => {
    // 1. ACP
    const acpState = createAcpParseState(1000);
    const acpEvents = [
      ...parseAcpSessionUpdate(
        { sessionUpdate: 'agent_thought_chunk', content: { text: 'T1' } },
        acpState,
        1100,
      ),
      ...parseAcpSessionUpdate(
        { sessionUpdate: 'tool_call', toolCallId: 'a1', name: 'run_command', rawInput: { cmd: 'ls' } },
        acpState,
        1200,
      ),
      ...parseAcpSessionUpdate(
        { sessionUpdate: 'tool_call_update', toolCallId: 'a1', status: 'completed', rawOutput: 'ok' },
        acpState,
        1300,
      ),
      ...parseAcpSessionUpdate(
        { sessionUpdate: 'agent_thought_chunk', content: { text: 'T2' } },
        acpState,
        1400,
      ),
      ...parseAcpSessionUpdate(
        { sessionUpdate: 'tool_call', toolCallId: 'a2', name: 'read_file', rawInput: { path: 'README.md' } },
        acpState,
        1500,
      ),
    ];
    expect(acpEvents.map((e) => e.type)).toEqual([
      'reasoning_delta',
      'tool_start',
      'tool_end',
      'reasoning_delta',
      'tool_start',
    ]);

    // 2. dsh
    const dshState: StreamParseState = { accumulatedText: '', emittedCompleted: false, emittedError: false };
    const dshEvents = [
      ...parseDshJsonLine({ type: 'thinking', text: 'T1' }, dshState),
      ...parseDshJsonLine({ type: 'tool_call', callId: 'd1', tool: 'bash', input: { command: 'ls' } }, dshState),
      ...parseDshJsonLine({ type: 'tool_result', callId: 'd1', status: 'completed', result: 'ok' }, dshState),
      ...parseDshJsonLine({ type: 'thinking', text: 'T2' }, dshState),
      ...parseDshJsonLine({ type: 'tool_call', callId: 'd2', tool: 'read', input: { path: 'a.ts' } }, dshState),
    ];
    expect(dshEvents.map((e) => e.type)).toEqual([
      'reasoning_delta',
      'tool_start',
      'tool_end',
      'reasoning_delta',
      'tool_start',
    ]);

    // 3. codex
    const codexState: StreamParseState = { accumulatedText: '', emittedCompleted: false, emittedError: false };
    const codexEvents = [
      ...parseCodexJsonLine({ type: 'item.completed', item: { type: 'reasoning', text: 'T1' } }, codexState),
      ...parseCodexJsonLine({ type: 'item.started', item: { id: 'c1', type: 'command_execution', command: 'ls' } }, codexState),
      ...parseCodexJsonLine({ type: 'item.completed', item: { id: 'c1', type: 'command_execution', exit_code: 0, aggregated_output: 'ok' } }, codexState),
      ...parseCodexJsonLine({ type: 'item.completed', item: { type: 'reasoning', text: 'T2' } }, codexState),
      ...parseCodexJsonLine({ type: 'item.started', item: { id: 'c2', type: 'command_execution', command: 'cat README.md' } }, codexState),
    ];
    expect(codexEvents.map((e) => e.type)).toEqual([
      'reasoning_delta',
      'tool_start',
      'tool_end',
      'reasoning_delta',
      'tool_start',
    ]);

    // 4. claude
    const claudeState: StreamParseState = { accumulatedText: '', emittedCompleted: false, emittedError: false };
    const claudeEvents = [
      ...parseClaudeJsonLine(
        {
          type: 'assistant',
          message: {
            content: [
              { type: 'thinking', thinking: 'T1' },
              { type: 'tool_use', id: 'u1', name: 'Bash', input: { command: 'ls' } },
            ],
          },
        },
        claudeState,
      ),
      ...parseClaudeJsonLine(
        {
          type: 'user',
          message: {
            content: [{ type: 'tool_result', tool_use_id: 'u1', content: 'ok' }],
          },
        },
        claudeState,
      ),
      ...parseClaudeJsonLine(
        {
          type: 'assistant',
          message: {
            content: [
              { type: 'thinking', thinking: 'T2' },
              { type: 'tool_use', id: 'u2', name: 'Read', input: { file_path: 'README.md' } },
            ],
          },
        },
        claudeState,
      ),
    ];
    expect(claudeEvents.map((e) => e.type)).toEqual([
      'reasoning_delta',
      'tool_start',
      'tool_end',
      'reasoning_delta',
      'tool_start',
    ]);
  });
});
