import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  TINA_SYSTEM_BOT_ID,
  type DaemonEventEnvelope,
  type HarnessAdapter,
  type HarnessDescriptor,
  type HarnessId,
  type HarnessModelDescriptor,
  type HarnessRunHandle,
  type HarnessRunInput,
  type HarnessStreamEvent,
  type QueuedMessage,
} from '@tina/core';
import { loadDaemonConfig } from '../src/config.js';
import { createAgyAdapter, MockHarnessAdapter } from '../src/harness/adapters.js';
import { TinaDaemon } from '../src/server.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tina-queue-int-'));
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

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 6000,
  stepMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe('Session FIFO queue, stop protection, atomic interrupt-now, and native steer hook', () => {
  it('enqueues 2 messages while turn 1 runs and auto-consumes all 3 strictly in FIFO order', async () => {
    const dir = await makeTempDir();
    const cfg = loadDaemonConfig({ TINA_HOME: dir, TINA_HTTP_PORT: '0' });

    const executionOrder: string[] = [];
    let releaseFirstTurn: (() => void) | null = null;
    let firstTurnStarted = false;

    const adapter: HarnessAdapter = {
      id: 'mock',
      displayName: 'Gateable Mock',
      probe: async (): Promise<HarnessDescriptor> => ({
        id: 'mock',
        name: 'Gateable Mock',
        binaryPath: '/mock/bin',
        version: '1.0.0',
        available: true,
        capabilities: {
          nativeResume: true,
          hotModelSwitch: true,
          streaming: true,
          thinkingLevels: ['medium'],
          structuredEvents: true,
          worktreeAware: true,
        },
        models: await adapter.listModels(),
        scannedAt: new Date().toISOString(),
      }),
      listModels: async (): Promise<HarnessModelDescriptor[]> => [
        {
          id: 'mock-fast',
          harnessId: 'mock',
          displayName: 'Mock Fast',
          supportsThinking: false,
        },
      ],
      supportsNativeResume: () => true,
      run: async (input: HarnessRunInput): Promise<HarnessRunHandle> => {
        executionOrder.push(input.prompt);
        const isFirst = input.prompt === 'First turn';
        const events = (async function* (): AsyncGenerator<HarnessStreamEvent> {
          yield { type: 'turn_started', externalSessionId: 'ext_fifo_1' };
          yield { type: 'text_delta', text: `Reply:${input.prompt}` };
          if (isFirst) {
            firstTurnStarted = true;
            await new Promise<void>((resolve) => {
              releaseFirstTurn = resolve;
            });
          } else {
            await new Promise((r) => setTimeout(r, 20));
          }
          yield { type: 'turn_completed', finalText: `Reply:${input.prompt}` };
        })();
        return {
          events,
          abort: async () => {
            releaseFirstTurn?.();
          },
        };
      },
    };

    const daemon = new TinaDaemon(cfg, {
      harnesses: new Map<HarnessId, HarnessAdapter>([['mock', adapter]]),
    });

    try {
      const session = daemon.services.store.createSession({
        botId: TINA_SYSTEM_BOT_ID,
        kind: 'bot_main',
        title: 'FIFO Queue Test',
        harnessId: 'mock',
        modelId: 'mock-fast',
      });

      const queueSnapshots: number[] = [];
      const completedTurns: string[] = [];
      const unsub = daemon.services.eventBus.subscribe((env) => {
        if (env.event.type === 'session.queue_updated' && env.event.sessionId === session.id) {
          queueSnapshots.push(env.event.queue.length);
        }
        if (env.event.type === 'session.turn_completed' && env.event.sessionId === session.id) {
          completedTurns.push(env.event.turnId);
        }
      });

      // Kick off Turn 1 (blocks on gate)
      const firstPromise = daemon.router.dispatch({
        jsonrpc: '2.0',
        id: 'send-1',
        method: 'sessions.send',
        params: { sessionId: session.id, prompt: 'First turn' },
      });

      await waitUntil(() => firstTurnStarted);

      // Enqueue #2 via sessions.send and #3 via turns.send alias -> must return immediately!
      const q2Start = Date.now();
      const q2Res = await daemon.router.dispatch({
        jsonrpc: '2.0',
        id: 'send-2',
        method: 'sessions.send',
        params: { sessionId: session.id, prompt: 'Second queued' },
      });
      expect(Date.now() - q2Start).toBeLessThan(500);
      expect('result' in q2Res).toBe(true);
      if ('result' in q2Res) {
        expect(q2Res.result.queued).toBe(true);
        expect(q2Res.result.queueLength).toBe(1);
        expect(q2Res.result.queueItem?.content).toBe('Second queued');
      }

      const q3Res = await daemon.router.dispatch({
        jsonrpc: '2.0',
        id: 'send-3',
        method: 'turns.send',
        params: { sessionId: session.id, prompt: 'Third queued' },
      });
      expect('result' in q3Res).toBe(true);
      if ('result' in q3Res) {
        expect(q3Res.result.queued).toBe(true);
        expect(q3Res.result.queueLength).toBe(2);
        expect(q3Res.result.queueItem?.content).toBe('Third queued');
      }

      // List queue via turns.queueList
      const listRes = await daemon.router.dispatch({
        jsonrpc: '2.0',
        id: 'q-list',
        method: 'turns.queueList',
        params: { sessionId: session.id },
      });
      expect('result' in listRes).toBe(true);
      if ('result' in listRes) {
        expect(listRes.result.queue.map((q: QueuedMessage) => q.content)).toEqual([
          'Second queued',
          'Third queued',
        ]);
      }

      // Release Turn 1 -> Turn 2 and Turn 3 must auto-run strictly in FIFO order
      releaseFirstTurn?.();
      const firstResult = await firstPromise;
      expect('result' in firstResult).toBe(true);

      await waitUntil(() => completedTurns.length === 3);
      unsub();

      expect(executionOrder).toEqual(['First turn', 'Second queued', 'Third queued']);
      expect(queueSnapshots).toEqual([1, 2, 1, 0]);

      const activeTurns = await daemon.services.transcripts.readActiveTurns(session.id);
      const assistantReplies = activeTurns
        .filter((t) => t.role === 'assistant')
        .map((t) => t.content);
      expect(assistantReplies).toEqual([
        'Reply:First turn',
        'Reply:Second queued',
        'Reply:Third queued',
      ]);
    } finally {
      await daemon.stop();
    }
  });

  it('does NOT auto-consume remaining queued messages after manual stop (sessions.stop / turns.cancel), preserving queue intact', async () => {
    const dir = await makeTempDir();
    const cfg = loadDaemonConfig({ TINA_HOME: dir, TINA_HTTP_PORT: '0' });

    const ranPrompts: string[] = [];
    const mockAdapter = new MockHarnessAdapter({
      id: 'mock',
      responder: (input) => {
        ranPrompts.push(input.prompt);
        return {
          chunks: ['part-1 ', 'part-2 ', 'part-3 ', 'part-4'],
          delayMs: 120,
        };
      },
    });

    const daemon = new TinaDaemon(cfg, {
      harnesses: new Map<HarnessId, HarnessAdapter>([['mock', mockAdapter]]),
    });

    try {
      const session = daemon.services.store.createSession({
        botId: TINA_SYSTEM_BOT_ID,
        kind: 'bot_main',
        title: 'Stop Protection Test',
        harnessId: 'mock',
        modelId: 'mock-fast',
      });

      let sawFirstDelta = false;
      const unsub = daemon.services.eventBus.subscribe((env) => {
        if (env.event.type === 'session.delta' && env.event.sessionId === session.id) {
          sawFirstDelta = true;
        }
      });

      const firstPromise = daemon.services.controlPlane.sendMessage({
        sessionId: session.id,
        prompt: 'Long running turn',
      });

      await waitUntil(() => sawFirstDelta);

      const q1 = await daemon.services.controlPlane.sendMessage({
        sessionId: session.id,
        prompt: 'Queued A',
      });
      const q2 = await daemon.services.controlPlane.sendMessage({
        sessionId: session.id,
        prompt: 'Queued B',
      });
      expect(q1.queued).toBe(true);
      expect(q2.queued).toBe(true);

      // User clicks Stop (via turns.cancel alias)
      const stopRes = await daemon.router.dispatch({
        jsonrpc: '2.0',
        id: 'cancel-1',
        method: 'turns.cancel',
        params: { sessionId: session.id, reason: 'user_stop' },
      });
      expect('result' in stopRes).toBe(true);

      const firstOut = await firstPromise;
      expect(firstOut.turn?.aborted).toBe(true);
      expect(firstOut.turn?.interrupted).toBeUndefined();

      // Wait to prove queued items are NEVER auto-consumed after manual stop
      await new Promise((r) => setTimeout(r, 260));
      unsub();

      expect(ranPrompts).toEqual(['Long running turn']);
      const remaining = daemon.services.controlPlane.listQueuedMessages(session.id).queue;
      expect(remaining.map((q) => q.content)).toEqual(['Queued A', 'Queued B']);

      // User can still manually click "立即插队" on a preserved item while idle
      const interruptIdle = await daemon.services.controlPlane.interruptNowQueuedMessage(
        session.id,
        q2.queueItem!.queueId,
      );
      expect(interruptIdle.interrupted).toBe(false);
      await waitUntil(() => ranPrompts.length === 3);
      expect(ranPrompts).toEqual(['Long running turn', 'Queued B', 'Queued A']);
    } finally {
      await daemon.stop();
    }
  });

  it('atomically interrupts an active ACP turn via queueInterruptNow, preserves partial text + reasoning + completed tool results in JSONL (interrupted: true), resumes externalSessionId, and never triggers stream-json fallback', async () => {
    const dir = await makeTempDir();
    const binDir = path.join(dir, 'bin');
    await fs.mkdir(binDir, { recursive: true });
    const spawnLogPath = path.join(dir, 'agy-queue-spawns.log');
    const resumeLogPath = path.join(dir, 'agy-resume.log');
    const turn1PidPath = path.join(dir, 'turn1.pid');
    const fakeAgyScript = path.join(dir, 'fake-agy-interrupt.mjs');

    await fs.writeFile(
      fakeAgyScript,
      `
import fs from 'node:fs';
import readline from 'node:readline';

const args = process.argv.slice(2);
if (args[0] === '--version') {
  process.stdout.write('agy 1.0.0-test\\n');
  process.exit(0);
}
if (args[0] === 'models') {
  process.stdout.write('alpha-pro-high\\tAlpha Pro (High)\\n');
  process.exit(0);
}
if (args.includes('--help')) {
  process.stdout.write('Usage: agy [acp|--output-format stream-json]\\n');
  process.exit(0);
}

fs.appendFileSync(${JSON.stringify(spawnLogPath)}, JSON.stringify(args) + '\\n');
if (args[0] !== 'acp') {
  // MUST NEVER BE CALLED ON INTERRUPT!
  process.stdout.write(JSON.stringify({ type: 'result', result: 'FORBIDDEN_FALLBACK' }) + '\\n');
  process.exit(0);
}

const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let activeSessionId = 'acp_interrupt_sess_42';
let iv = null;

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
    return;
  }
  if (msg.method === 'session/resume') {
    activeSessionId = msg.params?.sessionId || activeSessionId;
    fs.appendFileSync(${JSON.stringify(resumeLogPath)}, activeSessionId + '\\n');
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: activeSessionId } });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: activeSessionId } });
    return;
  }
  if (msg.method === 'session/set_model' || msg.method === 'session/set_config_option') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/prompt') {
    const promptText = msg.params?.prompt?.[0]?.text || '';
    if (promptText.includes('Slow original task')) {
      fs.writeFileSync(${JSON.stringify(turn1PidPath)}, String(process.pid));
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: activeSessionId,
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: 'Inspecting workspace before answering.' },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: activeSessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc_read_1',
            name: 'read_file',
            status: 'in_progress',
            rawInput: { path: 'README.md' },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: activeSessionId,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc_read_1',
            name: 'read_file',
            status: 'completed',
            rawOutput: { content: '# Tina ADE' },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: activeSessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Partial answer before interrupt.' },
          },
        },
      });
      // Keep running so interruptNow has to cancel us cleanly
      iv = setInterval(() => {}, 500);
      return;
    }

    // Turn 2: urgent interrupted-now message
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Handled urgent interrupt immediately!' },
        },
      },
    });
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { stopReason: 'end_turn' },
    });
    return;
  }
  if (msg.method === 'session/cancel') {
    // Emit a late trailing chunk after cancel to confirm daemon discards it
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'LATE_AFTER_CANCEL_MUST_DROP' },
        },
      },
    });
    if (iv) clearInterval(iv);
    setTimeout(() => process.exit(0), 20);
  }
});
`,
      'utf8',
    );

    const agyBin = path.join(binDir, 'agy');
    await fs.writeFile(
      agyBin,
      `#!/bin/sh\nexec "${process.execPath}" "${fakeAgyScript}" "$@"\n`,
      { mode: 0o755 },
    );

    const agyAdapter = createAgyAdapter({
      searchPaths: [binDir],
      env: { ...process.env, PATH: `${binDir}:${process.env['PATH'] ?? ''}` },
    });

    const cfg = loadDaemonConfig({ TINA_HOME: dir, TINA_HTTP_PORT: '0' });
    const daemon = new TinaDaemon(cfg, {
      harnesses: new Map<HarnessId, HarnessAdapter>([['agy', agyAdapter]]),
    });

    try {
      const session = daemon.services.store.createSession({
        botId: TINA_SYSTEM_BOT_ID,
        kind: 'bot_main',
        title: 'ACP Interrupt Now Test',
        harnessId: 'agy',
        modelId: 'default',
      });

      let sawPartialText = false;
      let sawTurn2Completed = false;
      const observedDeltas: string[] = [];

      const unsub = daemon.services.eventBus.subscribe((env: DaemonEventEnvelope) => {
        if (env.event.type === 'session.delta' && env.event.sessionId === session.id) {
          observedDeltas.push(env.event.text);
          if (env.event.text.includes('Partial answer before interrupt.')) {
            sawPartialText = true;
          }
        }
        if (env.event.type === 'session.turn_completed' && env.event.sessionId === session.id) {
          sawTurn2Completed = true;
        }
      });

      const turn1Promise = daemon.services.controlPlane.sendMessage({
        sessionId: session.id,
        prompt: 'Slow original task',
      });

      // Wait until reasoning, tool completion, and partial text have all arrived
      await waitUntil(() => sawPartialText);
      const turn1Pid = Number.parseInt(
        (await fs.readFile(turn1PidPath, 'utf8')).trim(),
        10,
      );

      // Queue urgent message while Turn 1 is still streaming
      const queuedRes = await daemon.services.controlPlane.sendMessage({
        sessionId: session.id,
        prompt: 'Urgent pivot right now',
      });
      expect(queuedRes.queued).toBe(true);
      const queueId = queuedRes.queueItem!.queueId;

      // Trigger atomic interrupt-now via turns.queueInterruptNow RPC
      const intRes = await daemon.router.dispatch({
        jsonrpc: '2.0',
        id: 'int-now',
        method: 'turns.queueInterruptNow',
        params: { sessionId: session.id, queueId },
      });
      expect('result' in intRes).toBe(true);
      if ('result' in intRes) {
        expect(intRes.result.interrupted).toBe(true);
        expect(intRes.result.queue).toEqual([]);
      }

      const turn1Res = await turn1Promise;
      expect(turn1Res.turn?.aborted).toBe(true);
      expect(turn1Res.turn?.interrupted).toBe(true);

      await waitUntil(() => sawTurn2Completed);
      unsub();

      // 1. Turn 1 process is completely dead
      expect(isProcessAlive(turn1Pid)).toBe(false);

      // 2. Strictly 2 ACP spawns (Turn 1 + Turn 2), ZERO stream-json fallback!
      const spawns = (await fs.readFile(spawnLogPath, 'utf8'))
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string[]);
      expect(spawns).toHaveLength(2);
      expect(spawns[0]![0]).toBe('acp');
      expect(spawns[1]![0]).toBe('acp');

      // 3. Turn 2 resumed Turn 1's externalSessionId natively
      const resumedIds = (await fs.readFile(resumeLogPath, 'utf8'))
        .trim()
        .split('\n')
        .filter(Boolean);
      expect(resumedIds).toEqual(['acp_interrupt_sess_42']);

      // 4. Late chunk after cancel was never surfaced
      expect(observedDeltas.join('')).not.toContain('LATE_AFTER_CANCEL_MUST_DROP');

      // 5. JSONL transcript preserves Turn 1 partial text, reasoning, completed tool call (marked interrupted: true),
      //    followed seamlessly by Turn 2 user + assistant turns!
      const activeTurns = await daemon.services.transcripts.readActiveTurns(session.id);
      expect(activeTurns.map((t) => t.role)).toEqual([
        'user',
        'assistant',
        'user',
        'assistant',
      ]);

      const turn1Assistant = activeTurns[1]!;
      expect(turn1Assistant.aborted).toBe(true);
      expect(turn1Assistant.interrupted).toBe(true);
      expect(turn1Assistant.content).toBe('Partial answer before interrupt.');
      expect(turn1Assistant.reasoning).toContain('Inspecting workspace before answering.');
      expect(turn1Assistant.thinkingDurationMs).toBeGreaterThan(0);
      expect(turn1Assistant.toolCalls).toHaveLength(1);
      expect(turn1Assistant.toolCalls?.[0]?.toolName).toBe('read_file');
      expect(turn1Assistant.toolCalls?.[0]?.ok).toBe(true);
      expect(turn1Assistant.toolCalls?.[0]?.outputSummary).toContain('Tina ADE');

      const turn2User = activeTurns[2]!;
      const turn2Assistant = activeTurns[3]!;
      expect(turn2User.content).toBe('Urgent pivot right now');
      expect(turn2Assistant.content).toBe('Handled urgent interrupt immediately!');
      expect(turn2Assistant.aborted).toBe(false);
    } finally {
      await daemon.stop();
    }
  });

  it('supports queueRemove and clears pending queue + broadcasts empty queue on sessions.delete', async () => {
    const dir = await makeTempDir();
    const cfg = loadDaemonConfig({ TINA_HOME: dir, TINA_HTTP_PORT: '0' });

    const mockAdapter = new MockHarnessAdapter({
      id: 'mock',
      responder: () => ({
        chunks: ['a', 'b', 'c', 'd'],
        delayMs: 150,
      }),
    });

    const daemon = new TinaDaemon(cfg, {
      harnesses: new Map<HarnessId, HarnessAdapter>([['mock', mockAdapter]]),
    });

    try {
      const session = daemon.services.store.createSession({
        botId: TINA_SYSTEM_BOT_ID,
        kind: 'bot_main',
        title: 'Queue Remove & Delete Test',
        harnessId: 'mock',
        modelId: 'mock-fast',
      });

      const queueBroadcasts: QueuedMessage[][] = [];
      let sawDelta = false;
      const unsub = daemon.services.eventBus.subscribe((env) => {
        if (env.event.type === 'session.delta' && env.event.sessionId === session.id) {
          sawDelta = true;
        }
        if (env.event.type === 'session.queue_updated' && env.event.sessionId === session.id) {
          queueBroadcasts.push(env.event.queue);
        }
      });

      const firstPromise = daemon.services.controlPlane.sendMessage({
        sessionId: session.id,
        prompt: 'Active run',
      });
      await waitUntil(() => sawDelta);

      const q1 = await daemon.services.controlPlane.sendMessage({
        sessionId: session.id,
        prompt: 'Drop me',
      });
      const q2 = await daemon.services.controlPlane.sendMessage({
        sessionId: session.id,
        prompt: 'Keep until delete',
      });

      // Remove q1 via turns.queueRemove
      const removeRes = await daemon.router.dispatch({
        jsonrpc: '2.0',
        id: 'rem-1',
        method: 'turns.queueRemove',
        params: { sessionId: session.id, queueId: q1.queueItem!.queueId },
      });
      expect('result' in removeRes).toBe(true);
      if ('result' in removeRes) {
        expect(removeRes.result.removed).toBe(true);
        expect(removeRes.result.queue.map((q: QueuedMessage) => q.content)).toEqual([
          'Keep until delete',
        ]);
      }
      expect(q2.queueItem?.content).toBe('Keep until delete');

      // Delete session -> clears queue, stops active run, broadcasts empty queue
      const delRes = await daemon.router.dispatch({
        jsonrpc: '2.0',
        id: 'del-1',
        method: 'sessions.delete',
        params: { sessionId: session.id },
      });
      expect('result' in delRes).toBe(true);
      await firstPromise;
      unsub();

      // Queue broadcasts: [1 item], [2 items], [1 item after remove], [0 items after delete]
      expect(queueBroadcasts.map((q) => q.length)).toEqual([1, 2, 1, 0]);
    } finally {
      await daemon.stop();
    }
  });

  it('invokes reserved native HarnessAdapter.steer() hook when supportsMidTurnSteer is true', async () => {
    const dir = await makeTempDir();
    const cfg = loadDaemonConfig({ TINA_HOME: dir, TINA_HTTP_PORT: '0' });

    const steerCalls: Array<{ externalSessionId?: string; prompt: string; attachments?: string[] }> =
      [];
    let releaseRun: (() => void) | null = null;
    let started = false;

    const steerableAdapter: HarnessAdapter = {
      id: 'mock',
      displayName: 'Steerable Mock',
      supportsMidTurnSteer: true,
      steer: async (input) => {
        steerCalls.push(input);
        return true;
      },
      probe: async () => ({
        id: 'mock',
        name: 'Steerable Mock',
        binaryPath: '/mock/bin',
        version: '1.0.0',
        available: true,
        capabilities: {
          nativeResume: true,
          hotModelSwitch: true,
          streaming: true,
          thinkingLevels: ['medium'],
          structuredEvents: true,
          worktreeAware: true,
        },
        models: [
          {
            id: 'mock-steer',
            harnessId: 'mock',
            displayName: 'Mock Steer',
            supportsThinking: false,
          },
        ],
        scannedAt: new Date().toISOString(),
      }),
      listModels: async () => [
        {
          id: 'mock-steer',
          harnessId: 'mock',
          displayName: 'Mock Steer',
          supportsThinking: false,
        },
      ],
      supportsNativeResume: () => true,
      run: async () => {
        const events = (async function* (): AsyncGenerator<HarnessStreamEvent> {
          yield { type: 'turn_started', externalSessionId: 'ext_steer_99' };
          started = true;
          await new Promise<void>((resolve) => {
            releaseRun = resolve;
          });
          yield { type: 'turn_completed', finalText: 'Steered completion' };
        })();
        return {
          events,
          abort: async () => {
            releaseRun?.();
          },
        };
      },
    };

    const daemon = new TinaDaemon(cfg, {
      harnesses: new Map<HarnessId, HarnessAdapter>([['mock', steerableAdapter]]),
    });

    try {
      const session = daemon.services.store.createSession({
        botId: TINA_SYSTEM_BOT_ID,
        kind: 'bot_main',
        title: 'Native Steer Hook Test',
        harnessId: 'mock',
        modelId: 'mock-steer',
      });

      const firstPromise = daemon.services.controlPlane.sendMessage({
        sessionId: session.id,
        prompt: 'Original steerable turn',
      });
      await waitUntil(() => started);

      const specPath = path.join(dir, 'spec.md');
      await fs.writeFile(specPath, '# Spec\n', 'utf8');

      const steerRes = await daemon.services.controlPlane.sendMessage({
        sessionId: session.id,
        prompt: 'Steer direction now',
        attachments: [{ path: specPath }],
        deliveryMode: 'interrupt',
      });
      expect(steerRes.steered).toBe(true);
      expect(steerCalls).toEqual([
        {
          externalSessionId: 'ext_steer_99',
          prompt: 'Steer direction now',
          attachments: [specPath],
        },
      ]);

      releaseRun?.();
      await firstPromise;
    } finally {
      await daemon.stop();
    }
  });
});
