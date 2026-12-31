import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_BOT_HOP_MAX_DEPTH,
  DEFAULT_BOT_HOP_TOKEN_BUDGET,
  JsonRpcErrorCode,
  TINA_SYSTEM_BOT_ID,
  type DaemonEventEnvelope,
  type HarnessAdapter,
  type HarnessId,
} from '@tina/core';
import { loadDaemonConfig } from '../src/config.js';
import {
  createAgyAdapter,
  createClaudeAdapter,
  MockHarnessAdapter,
} from '../src/harness/adapters.js';
import { TinaDaemon } from '../src/server.js';
import { TinaStore } from '../src/storage/sqlite-store.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tina-stop-guardrails-'));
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
  timeoutMs = 5000,
  stepMs = 25,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe('Auto-generated bot slugs, global guardrails, and atomic stop cancellation', () => {
  it('auto-generates safe unique ASCII slugs for Chinese, special-char, and duplicate bot names when slug is omitted', async () => {
    const dir = await makeTempDir();
    const store = new TinaStore({
      dbPath: ':memory:',
      dataDir: dir,
      transcriptsDir: path.join(dir, 'transcripts'),
    });

    try {
      const zh1 = store.createBot({ name: '代码审查员', description: '检查代码质量' });
      const zh2 = store.createBot({ name: '代码审查员', description: '第二位审查员' });
      expect(zh1.slug).toMatch(/^bot-[a-f0-9]{6}$/);
      expect(zh2.slug).toMatch(/^bot-[a-f0-9]{6}$/);
      expect(zh1.slug).not.toBe(zh2.slug);

      const mixed = store.createBot({ name: '前端 / UI 专家!' });
      expect(mixed.slug).toMatch(/^[a-z0-9][a-z0-9-]*$/);

      const en1 = store.createBot({ name: 'Code Reviewer' });
      const en2 = store.createBot({ name: 'Code Reviewer' });
      expect(en1.slug).toBe('code-reviewer');
      expect(en2.slug).toBe('code-reviewer-2');
    } finally {
      store.close();
    }
  });

  it('persists unified global guardrails in SQLite settings and enforces them across all bots in ControlPlane.hopBot', async () => {
    const dir = await makeTempDir();
    const cfg = loadDaemonConfig({ TINA_HOME: dir, TINA_HTTP_PORT: '0' });
    const harnesses = new Map<HarnessId, HarnessAdapter>([
      [
        'mock',
        new MockHarnessAdapter({
          id: 'mock',
          responder: () => ({
            chunks: ['ok'],
            inputTokens: 300,
            outputTokens: 200,
          }),
        }),
      ],
    ]);

    const daemon = new TinaDaemon(cfg, { harnesses });
    try {
      // 1. Default global settings
      const initialRes = await daemon.router.dispatch({
        jsonrpc: '2.0',
        id: 'set-1',
        method: 'settings.get',
      });
      expect('result' in initialRes).toBe(true);
      if ('result' in initialRes) {
        expect(initialRes.result.settings.guardrails).toEqual({
          maxHops: DEFAULT_BOT_HOP_MAX_DEPTH,
          tokenBudget: DEFAULT_BOT_HOP_TOKEN_BUDGET,
        });
      }

      // 2. Update unified global guardrails to maxHops=2, tokenBudget=10000
      const updateRes = await daemon.router.dispatch({
        jsonrpc: '2.0',
        id: 'set-2',
        method: 'settings.update',
        params: {
          guardrails: {
            maxHops: 2,
            tokenBudget: 10000,
          },
        },
      });
      expect('result' in updateRes).toBe(true);
      if ('result' in updateRes) {
        expect(updateRes.result.settings.guardrails).toEqual({
          maxHops: 2,
          tokenBudget: 10000,
        });
      }

      // 3. Create bots with high per-bot defaults -> unified global guardrail (maxHops=2) still governs!
      const botA = daemon.services.store.createBot({
        name: '架构师',
        defaultHarnessId: 'mock',
        maxHops: 10,
        tokenBudget: 200000,
      });
      const botB = daemon.services.store.createBot({
        name: '工程师',
        defaultHarnessId: 'mock',
      });
      const item = daemon.services.store.createItem({ title: 'Global guardrail test' });
      const { session: fromSession } = daemon.services.store.upsertPrimarySession(
        botA.id,
        item.id,
      );

      const hop1 = await daemon.services.controlPlane.hopBot({
        itemId: item.id,
        fromBotId: botA.id,
        toBotId: botB.id,
        fromSessionId: fromSession.id,
        reason: 'Hop 1',
        prompt: 'step 1',
      });
      expect(hop1.tripped).toBe(false);

      const hop2 = await daemon.services.controlPlane.hopBot({
        itemId: item.id,
        fromBotId: botA.id,
        toBotId: botB.id,
        fromSessionId: fromSession.id,
        reason: 'Hop 2',
        prompt: 'step 2',
      });
      expect(hop2.tripped).toBe(false);

      // Hop #3 trips global maxHops=2 even though botA.maxHops was 10
      const hop3 = await daemon.services.controlPlane.hopBot({
        itemId: item.id,
        fromBotId: botA.id,
        toBotId: botB.id,
        fromSessionId: fromSession.id,
        reason: 'Hop 3 should trip global limit',
        prompt: 'step 3',
      });
      expect(hop3.tripped).toBe(true);
      expect(hop3.approval?.prompt).toContain('(3/2 hops');

      // 4. Lower global tokenBudget and verify it trips immediately on a fresh item
      daemon.services.store.updateGlobalSettings({
        guardrails: { maxHops: 8, tokenBudget: 1200 },
      });
      const budgetItem = daemon.services.store.createItem({ title: 'Global budget check' });
      const { session: budgetSession } = daemon.services.store.upsertPrimarySession(
        botA.id,
        budgetItem.id,
      );
      const budgetTrip = await daemon.services.controlPlane.hopBot({
        itemId: budgetItem.id,
        fromBotId: botA.id,
        toBotId: botB.id,
        fromSessionId: budgetSession.id,
        reason: 'Large context',
        tokensHint: 2000,
      });
      expect(budgetTrip.tripped).toBe(true);
      expect(budgetTrip.approval?.prompt).toContain('2000/1200 tokens');
    } finally {
      await daemon.stop();
    }

    // 5. Reopen SQLite DB from disk and verify global settings persisted
    const reopened = new TinaStore({
      dbPath: cfg.dbPath,
      dataDir: cfg.dataDir,
      transcriptsDir: cfg.transcriptsDir,
    });
    try {
      expect(reopened.getGlobalSettings().guardrails).toEqual({
        maxHops: 8,
        tokenBudget: 1200,
      });
    } finally {
      reopened.close();
    }
  });

  it('atomically stops a running agy acp turn without triggering stream-json fallback, kills child process, and suppresses late events', async () => {
    const dir = await makeTempDir();
    const binDir = path.join(dir, 'bin');
    await fs.mkdir(binDir, { recursive: true });
    const spawnLogPath = path.join(dir, 'agy-spawns.log');
    const pidFilePath = path.join(dir, 'agy-child.pid');
    const fakeAgyScript = path.join(dir, 'fake-agy.mjs');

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
  process.stdout.write('alpha-model-high\\tAlpha Model (High)\\n');
  process.exit(0);
}
if (args.includes('--help')) {
  process.stdout.write('Usage: agy [acp|--output-format stream-json]\\n');
  process.exit(0);
}

fs.appendFileSync(${JSON.stringify(spawnLogPath)}, JSON.stringify(args) + '\\n');
fs.writeFileSync(${JSON.stringify(pidFilePath)}, String(process.pid));

if (args[0] !== 'acp') {
  // Should NEVER be invoked on cancel!
  process.stdout.write(JSON.stringify({ type: 'result', result: 'FALLBACK_RAN' }) + '\\n');
  process.exit(0);
}

const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let interval = null;

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp_sess_stop_1' } });
    return;
  }
  if (msg.method === 'session/set_model' || msg.method === 'session/set_config_option') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/prompt') {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'acp_sess_stop_1',
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Planning step...' } },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'acp_sess_stop_1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc_acp_1',
          name: 'run_command',
          status: 'in_progress',
          rawInput: { CommandLine: 'sleep 30' },
        },
      },
    });
    // Keep emitting updates periodically to prove cancellation suppresses late updates
    interval = setInterval(() => {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'acp_sess_stop_1',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'late-chunk ' } },
        },
      });
    }, 30);
    return;
  }
  if (msg.method === 'session/cancel') {
    // Emit a trailing update right after cancel before exiting to test daemon suppression
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'acp_sess_stop_1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'SHOULD_BE_SUPPRESSED' } },
      },
    });
    if (interval) clearInterval(interval);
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
        title: 'ACP Stop Test',
        harnessId: 'agy',
        modelId: 'default',
      });

      const eventsBeforeStop: DaemonEventEnvelope[] = [];
      const eventsAfterStop: DaemonEventEnvelope[] = [];
      let stoppedFlag = false;
      const unsub = daemon.services.eventBus.subscribe((env) => {
        if (stoppedFlag) {
          eventsAfterStop.push(env);
        } else {
          eventsBeforeStop.push(env);
        }
      });

      const sendPromise = daemon.services.controlPlane.sendMessage({
        sessionId: session.id,
        prompt: 'Run long task',
      });

      // Wait until ACP reasoning & tool_call have streamed live
      await waitUntil(() =>
        eventsBeforeStop.some((e) => e.event.type === 'session.tool_call'),
      );

      const childPid = Number.parseInt(
        (await fs.readFile(pidFilePath, 'utf8')).trim(),
        10,
      );
      expect(Number.isFinite(childPid)).toBe(true);

      // Call sessions.stop while ACP turn is actively running
      const stopResult = await daemon.services.controlPlane.stopSession(
        session.id,
        'user_stop',
      );
      stoppedFlag = true;
      expect(stopResult.stopped).toBe(true);

      const turnResult = await sendPromise;
      expect(turnResult.turn.aborted).toBe(true);

      // Wait briefly to confirm zero late events & zero fallback spawns
      await new Promise((r) => setTimeout(r, 250));
      unsub();

      // 1. Spawn count strictly 1 (only ACP, NEVER stream-json fallback)
      const spawnLines = (await fs.readFile(spawnLogPath, 'utf8'))
        .trim()
        .split('\n')
        .filter(Boolean);
      expect(spawnLines).toHaveLength(1);
      expect(JSON.parse(spawnLines[0]!)[0]).toBe('acp');

      // 2. Real child process is dead
      expect(isProcessAlive(childPid)).toBe(false);

      // 3. Zero late delta / reasoning / tool_call / worker.status(running) events after stop
      const forbiddenLate = eventsAfterStop.filter((e) => {
        const t = e.event.type;
        if (
          t === 'session.delta' ||
          t === 'session.reasoning' ||
          t === 'session.tool_call' ||
          t === 'session.tool_result'
        ) {
          return true;
        }
        if (t === 'worker.status' && e.event.status === 'running') {
          return true;
        }
        return false;
      });
      expect(forbiddenLate).toEqual([]);

      // 4. Final persisted session status is aborted
      expect(daemon.services.store.getSession(session.id)?.status).toBe('aborted');
    } finally {
      await daemon.stop();
    }
  });

  it('aborts agy acp cleanly DURING slow initialize handshake without falling back to stream-json', async () => {
    const dir = await makeTempDir();
    const binDir = path.join(dir, 'bin');
    await fs.mkdir(binDir, { recursive: true });
    const spawnLogPath = path.join(dir, 'agy-handshake-spawns.log');
    const pidFilePath = path.join(dir, 'agy-handshake.pid');
    const fakeAgyScript = path.join(dir, 'fake-agy-slow-init.mjs');

    await fs.writeFile(
      fakeAgyScript,
      `
import fs from 'node:fs';

const args = process.argv.slice(2);
if (args[0] === '--version') {
  process.stdout.write('agy 1.0.0-test\\n');
  process.exit(0);
}
if (args[0] === 'models') {
  process.stdout.write('alpha-model-high\\tAlpha Model (High)\\n');
  process.exit(0);
}
if (args.includes('--help')) {
  process.stdout.write('Usage: agy [acp|--output-format stream-json]\\n');
  process.exit(0);
}

fs.appendFileSync(${JSON.stringify(spawnLogPath)}, JSON.stringify(args) + '\\n');
fs.writeFileSync(${JSON.stringify(pidFilePath)}, String(process.pid));

// Intentionally stall during ACP initialize handshake to simulate user clicking Stop immediately
setInterval(() => {}, 1000);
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
        title: 'ACP Handshake Stop Test',
        harnessId: 'agy',
        modelId: 'default',
      });

      const observed: DaemonEventEnvelope[] = [];
      const unsub = daemon.services.eventBus.subscribe((env) => observed.push(env));

      const sendPromise = daemon.services.controlPlane.sendMessage({
        sessionId: session.id,
        prompt: 'Stop me during handshake',
      });

      // Wait until ACP child has spawned and stalled in handshake
      await waitUntil(async () => {
        try {
          const content = await fs.readFile(pidFilePath, 'utf8');
          return content.trim().length > 0;
        } catch {
          return false;
        }
      });

      const childPid = Number.parseInt(
        (await fs.readFile(pidFilePath, 'utf8')).trim(),
        10,
      );

      // Stop while still in initialize handshake
      const stopRes = await daemon.services.controlPlane.stopSession(
        session.id,
        'user_stop',
      );
      expect(stopRes.stopped).toBe(true);

      const res = await sendPromise;
      expect(res.turn.aborted).toBe(true);

      await new Promise((r) => setTimeout(r, 200));
      unsub();

      // Strictly 1 spawn (ACP only, ZERO fallback to stream-json)
      const spawnLines = (await fs.readFile(spawnLogPath, 'utf8'))
        .trim()
        .split('\n')
        .filter(Boolean);
      expect(spawnLines).toHaveLength(1);
      expect(JSON.parse(spawnLines[0]!)[0]).toBe('acp');

      expect(isProcessAlive(childPid)).toBe(false);
      expect(observed.some((e) => e.event.type === 'session.error')).toBe(false);
      expect(daemon.services.store.getSession(session.id)?.status).toBe('aborted');
    } finally {
      await daemon.stop();
    }
  });

  it('atomically stops a standard CLI streaming adapter via workers.stop with zero residual events or orphan process', async () => {
    const dir = await makeTempDir();
    const binDir = path.join(dir, 'bin');
    await fs.mkdir(binDir, { recursive: true });
    const spawnLogPath = path.join(dir, 'cli-spawns.log');
    const pidFilePath = path.join(dir, 'cli-child.pid');
    const fakeCliScript = path.join(dir, 'fake-claude.mjs');

    await fs.writeFile(
      fakeCliScript,
      `
import fs from 'node:fs';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('2.0.0-test\\n');
  process.exit(0);
}

fs.appendFileSync(${JSON.stringify(spawnLogPath)}, JSON.stringify(args) + '\\n');
fs.writeFileSync(${JSON.stringify(pidFilePath)}, String(process.pid));

process.stdout.write(JSON.stringify({
  type: 'content_block_delta',
  delta: { type: 'thinking_delta', thinking: 'Working...' },
}) + '\\n');
process.stdout.write(JSON.stringify({
  type: 'content_block_delta',
  delta: { type: 'text_delta', text: 'First chunk ' },
}) + '\\n');

setInterval(() => {
  process.stdout.write(JSON.stringify({
    type: 'content_block_delta',
    delta: { type: 'text_delta', text: 'more ' },
  }) + '\\n');
}, 40);
`,
      'utf8',
    );

    const claudeBin = path.join(binDir, 'claude');
    await fs.writeFile(
      claudeBin,
      `#!/bin/sh\nexec "${process.execPath}" "${fakeCliScript}" "$@"\n`,
      { mode: 0o755 },
    );

    const claudeAdapter = createClaudeAdapter({
      searchPaths: [binDir],
      env: { ...process.env, PATH: `${binDir}:${process.env['PATH'] ?? ''}` },
    });

    const cfg = loadDaemonConfig({ TINA_HOME: dir, TINA_HTTP_PORT: '0' });
    const daemon = new TinaDaemon(cfg, {
      harnesses: new Map<HarnessId, HarnessAdapter>([['claude', claudeAdapter]]),
    });

    try {
      const session = daemon.services.store.createSession({
        botId: TINA_SYSTEM_BOT_ID,
        kind: 'bot_main',
        title: 'CLI Stream Stop Test',
        harnessId: 'claude',
        modelId: 'default',
      });

      let runningWorkerId: string | null = null;
      let stoppedFlag = false;
      const eventsAfterStop: DaemonEventEnvelope[] = [];
      let sawDelta = false;

      const unsub = daemon.services.eventBus.subscribe((env) => {
        if (env.event.type === 'worker.status' && env.event.status === 'running') {
          runningWorkerId = env.event.workerId;
        }
        if (env.event.type === 'session.delta') {
          sawDelta = true;
        }
        if (stoppedFlag) {
          eventsAfterStop.push(env);
        }
      });

      const sendPromise = daemon.services.controlPlane.sendMessage({
        sessionId: session.id,
        prompt: 'Stream forever',
      });

      await waitUntil(() => sawDelta && runningWorkerId !== null);

      const childPid = Number.parseInt(
        (await fs.readFile(pidFilePath, 'utf8')).trim(),
        10,
      );

      const stopRes = await daemon.services.controlPlane.stopWorker(
        runningWorkerId!,
        'user_stop',
      );
      stoppedFlag = true;
      expect(stopRes.stopped).toBe(true);
      expect(stopRes.worker?.status).toBe('cancelled');

      const turnRes = await sendPromise;
      expect(turnRes.turn.aborted).toBe(true);

      await new Promise((r) => setTimeout(r, 200));
      unsub();

      const spawnLines = (await fs.readFile(spawnLogPath, 'utf8'))
        .trim()
        .split('\n')
        .filter(Boolean);
      expect(spawnLines).toHaveLength(1);
      expect(isProcessAlive(childPid)).toBe(false);

      const forbiddenLate = eventsAfterStop.filter(
        (e) =>
          e.event.type === 'session.delta' ||
          e.event.type === 'session.reasoning' ||
          e.event.type === 'session.tool_call' ||
          (e.event.type === 'worker.status' && e.event.status === 'running'),
      );
      expect(forbiddenLate).toEqual([]);
    } finally {
      await daemon.stop();
    }
  });

  it('atomically stops running worker subprocesses and clears FIFO queues when deleting a specialist Bot via bots.delete', async () => {
    const dir = await makeTempDir();
    const cfg = loadDaemonConfig({ TINA_HOME: dir, TINA_HTTP_PORT: '0' });
    const subprocessAdapter = new MockHarnessAdapter({
      id: 'mock',
      spawnRealSubprocess: true,
      subprocessHoldMs: 30_000,
    });
    const daemon = new TinaDaemon(cfg, {
      harnesses: new Map<HarnessId, HarnessAdapter>([['mock', subprocessAdapter]]),
    });

    try {
      const specialist = daemon.services.store.createBot({
        name: '后台任务专家',
        defaultHarnessId: 'mock',
        defaultModelId: 'mock-fast',
      });
      const session = daemon.services.store.createSession({
        botId: specialist.id,
        kind: 'bot_main',
        title: 'Specialist Run',
        harnessId: 'mock',
        modelId: 'mock-fast',
      });

      const events: DaemonEventEnvelope[] = [];
      const unsub = daemon.services.eventBus.subscribe((env) => events.push(env));

      const turnPromise = daemon.services.controlPlane.executeTurn({
        session,
        prompt: 'Long running specialist turn',
        cwd: dir,
      });

      let runningPid: number | null = null;
      await waitUntil(() => {
        const workers = daemon.services.store.listWorkers({ sessionId: session.id });
        if (workers[0]?.pid) {
          runningPid = workers[0].pid;
          return true;
        }
        return false;
      });
      expect(runningPid).not.toBeNull();
      expect(isProcessAlive(runningPid!)).toBe(true);

      // Enqueue a follow-up message while running so we verify queue cleanup on bot delete
      const queuedRes = await daemon.services.controlPlane.sendMessage({
        sessionId: session.id,
        prompt: 'Queued follow-up message',
        deliveryMode: 'queue',
      });
      expect(queuedRes.queued).toBe(true);
      expect(daemon.services.controlPlane.listQueuedMessages(session.id).queue).toHaveLength(1);

      // Delete the running bot via JSON-RPC bots.delete
      const delRes = await daemon.router.dispatch({
        jsonrpc: '2.0',
        id: 'del-bot-1',
        method: 'bots.delete',
        params: { botId: specialist.id },
      });
      expect('result' in delRes && (delRes.result as { deleted: boolean }).deleted).toBe(true);

      const turnResult = await turnPromise;
      expect(turnResult.aborted).toBe(true);

      await new Promise((r) => setTimeout(r, 80));
      unsub();

      expect(isProcessAlive(runningPid!)).toBe(false);
      expect(daemon.services.controlPlane.hasActiveRun(session.id)).toBe(false);
      expect(daemon.services.store.getBot(specialist.id)).toBeNull();
      expect(daemon.services.store.getSession(session.id)).toBeNull();
      expect(
        events.some(
          (e) =>
            e.event.type === 'session.queue_updated' &&
            e.event.sessionId === session.id &&
            e.event.queue.length === 0,
        ),
      ).toBe(true);
      expect(
        events.some(
          (e) =>
            e.event.type === 'session.aborted' &&
            e.event.sessionId === session.id &&
            e.event.reason === 'bot_deleted',
        ),
      ).toBe(true);
    } finally {
      await daemon.stop();
    }
  });

  it('strictly validates settings.update guardrail integer bounds and never writes NaN or dirty values into SQLite', async () => {
    const dir = await makeTempDir();
    const cfg = loadDaemonConfig({ TINA_HOME: dir, TINA_HTTP_PORT: '0' });
    const daemon = new TinaDaemon(cfg);

    try {
      // Seed valid baseline first
      const okRes = await daemon.router.dispatch({
        jsonrpc: '2.0',
        id: 'ok-1',
        method: 'settings.update',
        params: { guardrails: { maxHops: 10, tokenBudget: 50_000 } },
      });
      expect('result' in okRes).toBe(true);

      const invalidPayloads: Array<Record<string, unknown>> = [
        { guardrails: { maxHops: 0 } },
        { guardrails: { maxHops: -3 } },
        { guardrails: { maxHops: 51 } },
        { guardrails: { maxHops: 2.5 } },
        { guardrails: { maxHops: 'NaN' } },
        { guardrails: { maxHops: 'abc' } },
        { guardrails: { maxHops: null } },
        { guardrails: { maxHops: Number.NaN } },
        { guardrails: { maxHops: Number.POSITIVE_INFINITY } },
        { guardrails: { tokenBudget: 999 } },
        { guardrails: { tokenBudget: 0 } },
        { guardrails: { tokenBudget: -100 } },
        { guardrails: { tokenBudget: 10_000_001 } },
        { guardrails: { tokenBudget: 1234.56 } },
        { guardrails: { tokenBudget: 'NaN' } },
        { guardrails: { tokenBudget: null } },
        // Partial invalid payload must not commit the valid half either
        { guardrails: { maxHops: 12, tokenBudget: 'bad' } },
      ];

      for (const [idx, params] of invalidPayloads.entries()) {
        const res = await daemon.router.dispatch({
          jsonrpc: '2.0',
          id: `bad-${idx}`,
          method: 'settings.update',
          params,
        });
        expect('error' in res).toBe(true);
        if ('error' in res) {
          expect(res.error.code).toBe(JsonRpcErrorCode.INVALID_PARAMS);
        }
      }

      // SQLite must remain completely untouched at the last valid values
      expect(daemon.services.store.getSetting('guardrails.max_hops')).toBe('10');
      expect(daemon.services.store.getSetting('guardrails.token_budget')).toBe('50000');
      expect(daemon.services.store.getGlobalSettings().guardrails).toEqual({
        maxHops: 10,
        tokenBudget: 50_000,
      });

      // Defensive parsing recovers cleanly if legacy dirty values exist in SQLite
      daemon.services.store.setSetting('guardrails.max_hops', 'NaN');
      daemon.services.store.setSetting('guardrails.token_budget', '-500');
      expect(daemon.services.store.getGlobalSettings().guardrails).toEqual({
        maxHops: DEFAULT_BOT_HOP_MAX_DEPTH,
        tokenBudget: DEFAULT_BOT_HOP_TOKEN_BUDGET,
      });
    } finally {
      await daemon.stop();
    }
  });
});
