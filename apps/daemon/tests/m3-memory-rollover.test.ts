import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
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
  type ItemCloseResult,
  type JsonRpcResponse,
  type MemoryInjectionSummary,
  type Session,
  type SessionRolloverResult,
  type TranscriptEntry,
} from '@tina/core';
import { loadDaemonConfig } from '../src/config.js';
import { TinaDaemon } from '../src/server.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix = 'tina-m3-mem-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initTempGitRepo(repoDir: string): Promise<void> {
  await fs.mkdir(repoDir, { recursive: true });
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  await fs.writeFile(path.join(repoDir, 'index.ts'), 'export const ok = true;\n', 'utf8');
  await execFileAsync('git', ['add', '.'], { cwd: repoDir });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoDir });
}

let activeAuthToken = '';

async function rpc<R = unknown>(
  baseUrl: string,
  method: string,
  params?: unknown,
): Promise<JsonRpcResponse<R>> {
  const res = await fetch(`${baseUrl}/rpc`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${activeAuthToken}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'm3-mem-rpc', method, params }),
  });
  return (await res.json()) as JsonRpcResponse<R>;
}

class CapturingHarnessAdapter implements HarnessAdapter {
  readonly id: HarnessId = 'mock';
  readonly displayName = 'Capturing Harness';
  readonly calls: HarnessRunInput[] = [];

  constructor(
    private readonly options?: {
      replyBuilder?: (input: HarnessRunInput, callIdx: number) => string;
      inputTokensPerTurn?: number;
      outputTokensPerTurn?: number;
    },
  ) {}

  async probe(): Promise<HarnessDescriptor> {
    return {
      id: this.id,
      name: this.displayName,
      binaryPath: '/mock/bin/capture',
      version: '1.0.0-mock',
      available: true,
      capabilities: {
        nativeResume: true,
        hotModelSwitch: true,
        streaming: true,
        thinkingLevels: ['low', 'medium', 'high'],
        structuredEvents: true,
        worktreeAware: true,
      },
      models: await this.listModels(),
      scannedAt: new Date().toISOString(),
    };
  }

  async listModels(): Promise<HarnessModelDescriptor[]> {
    return [
      {
        id: 'mock-capture',
        harnessId: this.id,
        displayName: 'Mock Capture',
        supportsThinking: true,
      },
    ];
  }

  supportsNativeResume(): boolean {
    return true;
  }

  async run(input: HarnessRunInput): Promise<HarnessRunHandle> {
    const idx = this.calls.length;
    this.calls.push(input);
    const reply =
      this.options?.replyBuilder?.(input, idx) ??
      `Done: ${input.prompt}`;
    const inTok = this.options?.inputTokensPerTurn ?? 100;
    const outTok = this.options?.outputTokensPerTurn ?? 50;

    const events: AsyncIterable<HarnessStreamEvent> = {
      async *[Symbol.asyncIterator]() {
        yield { type: 'turn_started', externalSessionId: `ext_${input.sessionId}` };
        yield { type: 'text_delta', text: reply };
        yield {
          type: 'usage',
          inputTokens: inTok,
          outputTokens: outTok,
          estimatedCostUsd: 0.002,
        };
        yield { type: 'turn_completed', finalText: reply };
      },
    };
    return {
      events,
      abort: async () => undefined,
    };
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('M3 Three-layer memory auto-injection, Item close distillation without auto-archive, and no Home auto-rollover', () => {
  it('auto-injects 3-layer memory into specialist sessions and closes Items with safe worktree cleanup & deduplicated memory distillation while keeping sessions idle (never auto-archived)', async () => {
    const rootDir = await makeTempDir();
    const dataDir = path.join(rootDir, 'data');
    const repoDir = path.join(rootDir, 'repo');
    await initTempGitRepo(repoDir);

    const adapter = new CapturingHarnessAdapter({
      replyBuilder: () =>
        [
          'Implemented connection pool refactor.',
          'Decision: Keep SQLite WAL mode with busy_timeout=5000.',
          'Pitfall: Never close the shared pool while readers are draining.',
        ].join('\n'),
    });

    const cfg = loadDaemonConfig({ TINA_DATA_DIR: dataDir, TINA_HTTP_PORT: '0' });
    const daemon = new TinaDaemon(cfg, {
      harnesses: new Map<HarnessId, HarnessAdapter>([['mock', adapter]]),
    });
    await daemon.start();
    activeAuthToken = daemon.authToken;

    const events: DaemonEventEnvelope[] = [];
    const unsub = daemon.services.eventBus.subscribe((env) => events.push(env));

    try {
      const projRes = await rpc<{ project: { id: string } }>(
        daemon.httpTransport.baseUrl,
        'projects.create',
        { name: 'core-service', rootPath: repoDir, defaultBranch: 'main' },
      );
      const projectId = 'result' in projRes ? projRes.result.project.id : '';

      const botRes = await rpc<{ bot: { id: string; slug: string } }>(
        daemon.httpTransport.baseUrl,
        'bots.create',
        { slug: 'db-specialist', name: 'DB Specialist' },
      );
      const botId = 'result' in botRes ? botRes.result.bot.id : '';

      // Seed all 3 memory layers
      await rpc(daemon.httpTransport.baseUrl, 'memory.write', {
        layer: 'global',
        content: '- Always prefer deterministic migrations over ad-hoc patches.\n',
      });
      await rpc(daemon.httpTransport.baseUrl, 'memory.write', {
        layer: 'bot_soul',
        botSlug: 'db-specialist',
        content: 'You are the database reliability specialist.\n',
      });
      await rpc(daemon.httpTransport.baseUrl, 'memory.write', {
        layer: 'bot_memory',
        botSlug: 'db-specialist',
        content: '- [2026-12-01] Verify WAL checkpoint latency after schema updates.\n',
      });
      await rpc(daemon.httpTransport.baseUrl, 'memory.write', {
        layer: 'project',
        projectId,
        projectRoot: repoDir,
        content: '- Repo uses Drizzle ORM + better-sqlite3.\n',
      });

      const itemRes = await rpc<{ item: { id: string } }>(
        daemon.httpTransport.baseUrl,
        'items.create',
        { title: 'Harden SQLite WAL Pool', projectId },
      );
      const itemId = 'result' in itemRes ? itemRes.result.item.id : '';

      // Dispatch specialist with isolated worktree (projectId inferred from Item as well)
      const dispatchRes = await rpc<{
        session: Session;
        turn?: { memoryInjected?: MemoryInjectionSummary };
      }>(daemon.httpTransport.baseUrl, 'sessions.dispatch', {
        botId,
        itemId,
        createWorktree: true,
        worktreeSlug: 'wal-pool',
        prompt: 'Refactor pool lifecycle',
        harnessId: 'mock',
        modelId: 'mock-capture',
        wait: true,
      });
      expect('result' in dispatchRes).toBe(true);
      const specialistSession =
        'result' in dispatchRes ? dispatchRes.result.session : null;
      expect(specialistSession).toBeTruthy();

      // Verify all 3 memory layers were auto-injected into systemPrompt and tracked
      const specialistCalls = adapter.calls.filter((c) => c.botId === botId);
      expect(specialistCalls).toHaveLength(1);
      const sysPrompt = specialistCalls[0]?.systemPrompt ?? '';
      expect(sysPrompt).toContain('Always prefer deterministic migrations');
      expect(sysPrompt).toContain('database reliability specialist');
      expect(sysPrompt).toContain('Verify WAL checkpoint latency');
      expect(sysPrompt).toContain('Repo uses Drizzle ORM + better-sqlite3');
      if ('result' in dispatchRes) {
        expect(dispatchRes.result.turn?.memoryInjected).toEqual({
          global: true,
          botSoul: true,
          botMemory: true,
          project: true,
        });
      }

      // Make an unmerged commit in specialist's worktree to verify safe branch preservation on Item close
      await fs.writeFile(
        path.join(specialistSession!.worktreePath!, 'pool.ts'),
        'export const poolReady = true;\n',
        'utf8',
      );
      await execFileAsync('git', ['add', '.'], { cwd: specialistSession!.worktreePath! });
      await execFileAsync('git', ['commit', '-m', 'add pool'], {
        cwd: specialistSession!.worktreePath!,
      });

      // Create and resolve a Needs you approval card on this Item
      const apprRes = await rpc<{ approval: { id: string } }>(
        daemon.httpTransport.baseUrl,
        'approvals.create',
        {
          itemId,
          sessionId: specialistSession!.id,
          botId,
          title: 'WAL retention count',
          prompt: 'How many daily WAL snapshots should we retain?',
          options: [
            { id: 'retain_7', label: 'Retain 7 daily snapshots', style: 'primary' },
            { id: 'retain_3', label: 'Retain 3 daily snapshots' },
          ],
          recommendedOptionId: 'retain_7',
        },
      );
      const approvalId = 'result' in apprRes ? apprRes.result.approval.id : '';
      await rpc(daemon.httpTransport.baseUrl, 'approvals.resolve', {
        approvalId,
        selectedOptionId: 'retain_7',
        userNote: 'Aligned with weekly backup cadence',
      });

      // Close the Item via items.close
      const closeRes = await rpc<ItemCloseResult>(
        daemon.httpTransport.baseUrl,
        'items.close',
        { itemId },
      );
      expect('result' in closeRes).toBe(true);
      if ('result' in closeRes) {
        expect(closeRes.result.item.status).toBe('done');
        // Closing an Item NEVER auto-archives any Bot session
        expect(closeRes.result.archivedSessions).toHaveLength(0);

        // Worktree directory removed, unmerged branch preserved
        expect(closeRes.result.worktreeCleanups).toHaveLength(1);
        expect(closeRes.result.worktreeCleanups[0]?.removedWorktree).toBe(true);
        expect(closeRes.result.worktreeCleanups[0]?.branchDeleted).toBe(false);

        // Memory distilled into Bot MEMORY.md and Project context.md
        expect(closeRes.result.distillation.addedCount).toBeGreaterThanOrEqual(4);
      }

      // Specialist session remains idle (never archived) and still accepts follow-up turns
      const sessAfterClose = await rpc<{ session: Session }>(
        daemon.httpTransport.baseUrl,
        'sessions.get',
        { sessionId: specialistSession!.id },
      );
      expect('result' in sessAfterClose && sessAfterClose.result.session.status).toBe('idle');
      expect('result' in sessAfterClose && sessAfterClose.result.session.archivedAt).toBeNull();
      expect(events.some((e) => e.event.type === 'session.archived')).toBe(false);

      // Historical JSONL of specialist session is preserved & readable
      const histRes = await rpc<{ activeTurns: unknown[] }>(
        daemon.httpTransport.baseUrl,
        'sessions.history',
        { sessionId: specialistSession!.id },
      );
      expect('result' in histRes && histRes.result.activeTurns.length).toBe(2);

      // Follow-up question on the closed Item's session still succeeds
      const followUpRes = await rpc<{ session: Session }>(
        daemon.httpTransport.baseUrl,
        'sessions.send',
        {
          sessionId: specialistSession!.id,
          prompt: 'Follow-up review after item closure',
          cwd: repoDir,
        },
      );
      expect('result' in followUpRes).toBe(true);
      if ('result' in followUpRes) {
        expect(followUpRes.result.session.status).toBe('idle');
      }

      // Verify date-prefixed distilled entries in Bot MEMORY.md and Project context.md
      const botMem = await rpc<{ content: string }>(
        daemon.httpTransport.baseUrl,
        'memory.read',
        { layer: 'bot_memory', botSlug: 'db-specialist' },
      );
      const projMem = await rpc<{ content: string }>(
        daemon.httpTransport.baseUrl,
        'memory.read',
        { layer: 'project', projectId, projectRoot: repoDir },
      );
      const todayPrefix = `- [${new Date().toISOString().slice(0, 10)}] `;
      if ('result' in botMem) {
        expect(botMem.result.content).toContain(todayPrefix);
        expect(botMem.result.content).toContain('Retain 7 daily snapshots');
        expect(botMem.result.content).toContain('Keep SQLite WAL mode');
        expect(botMem.result.content).toContain('Never close the shared pool');
      }
      if ('result' in projMem) {
        expect(projMem.result.content).toContain(todayPrefix);
        expect(projMem.result.content).toContain('Retain 7 daily snapshots');
      }

      // Verify memory.distilled event broadcast
      expect(events.some((e) => e.event.type === 'memory.distilled')).toBe(true);

      // Re-running items.close deduplicates every distilled bullet (0 new duplicates added)
      const secondCloseRes = await rpc<ItemCloseResult>(
        daemon.httpTransport.baseUrl,
        'items.close',
        { itemId },
      );
      expect('result' in secondCloseRes).toBe(true);
      if ('result' in secondCloseRes) {
        expect(secondCloseRes.result.distillation.addedCount).toBe(0);
        expect(secondCloseRes.result.distillation.skippedDuplicateCount).toBeGreaterThan(0);
      }
    } finally {
      unsub();
      await daemon.stop();
    }
  }, 15_000);

  it('never auto-rolls over or auto-archives Tina Home session on long conversations, while retaining explicit manual sessions.rollover RPC', async () => {
    const rootDir = await makeTempDir('tina-m3-rollover-');
    const dataDir = path.join(rootDir, 'data');

    const adapter = new CapturingHarnessAdapter({
      inputTokensPerTurn: 120,
      outputTokensPerTurn: 80,
    });

    const cfg = loadDaemonConfig({ TINA_DATA_DIR: dataDir, TINA_HTTP_PORT: '0' });
    // Even with tight legacy thresholds configured, auto-rollover must stay disabled
    const daemon = new TinaDaemon(cfg, {
      harnesses: new Map<HarnessId, HarnessAdapter>([['mock', adapter]]),
      homeRollover: { maxTurns: 2, maxTokens: 50_000 },
    });
    await daemon.start();
    activeAuthToken = daemon.authToken;

    const events: DaemonEventEnvelope[] = [];
    const unsub = daemon.services.eventBus.subscribe((env) => events.push(env));

    try {
      // Seed active Items (needs_you, in_progress, waiting) + one done Item (excluded from handoff)
      const itemNeedsYouRes = await rpc<{ item: { id: string; version: number } }>(
        daemon.httpTransport.baseUrl,
        'items.create',
        { title: 'Approve deploy strategy', summary: 'Blue/green vs canary' },
      );
      const itemNeedsYou = 'result' in itemNeedsYouRes ? itemNeedsYouRes.result.item : null;
      await rpc(daemon.httpTransport.baseUrl, 'approvals.create', {
        itemId: itemNeedsYou!.id,
        title: 'Choose deploy mode',
        prompt: 'Pick rollout mode',
        options: [{ id: 'canary', label: 'Canary' }],
      });

      const itemInProgressRes = await rpc<{ item: { id: string } }>(
        daemon.httpTransport.baseUrl,
        'items.create',
        { title: 'Implement telemetry sink', summary: 'In active development' },
      );
      const itemWaitingRes = await rpc<{ item: { id: string; version: number } }>(
        daemon.httpTransport.baseUrl,
        'items.create',
        { title: 'Wait for DNS propagation' },
      );
      if ('result' in itemWaitingRes) {
        await rpc(daemon.httpTransport.baseUrl, 'items.update', {
          itemId: itemWaitingRes.result.item.id,
          expectedVersion: itemWaitingRes.result.item.version,
          status: 'waiting',
        });
      }
      const itemDoneRes = await rpc<{ item: { id: string } }>(
        daemon.httpTransport.baseUrl,
        'items.create',
        { title: 'Finished legacy task' },
      );
      if ('result' in itemDoneRes) {
        await rpc(daemon.httpTransport.baseUrl, 'items.close', {
          itemId: itemDoneRes.result.item.id,
          distillMemory: false,
        });
      }

      const homeRes = await rpc<{ session: Session }>(
        daemon.httpTransport.baseUrl,
        'sessions.create',
        {
          botId: TINA_SYSTEM_BOT_ID,
          kind: 'bot_main',
          title: 'Tina · Main',
          harnessId: 'mock',
          modelId: 'mock-capture',
        },
      );
      const home1 = 'result' in homeRes ? homeRes.result.session : null;
      expect(home1).toBeTruthy();

      // Turn 1, Turn 2, Turn 3: exceed legacy maxTurns=2 -> NEVER auto-rollover or auto-archive!
      for (let i = 1; i <= 3; i += 1) {
        const send = await rpc<{ session: Session; rollover?: SessionRolloverResult | null }>(
          daemon.httpTransport.baseUrl,
          'sessions.send',
          { sessionId: home1!.id, prompt: `Turn ${i} long conversation check-in` },
        );
        expect('result' in send).toBe(true);
        if ('result' in send) {
          expect(send.result.rollover).toBeNull();
          expect(send.result.session.id).toBe(home1!.id);
          expect(send.result.session.status).toBe('idle');
          expect(send.result.session.archivedAt).toBeNull();
        }
      }

      expect(events.some((e) => e.event.type === 'session.archived')).toBe(false);
      expect(events.some((e) => e.event.type === 'session.rolled_over')).toBe(false);

      // Explicit manual rollover RPC remains available when intentionally invoked
      const manualRes = await rpc<SessionRolloverResult>(
        daemon.httpTransport.baseUrl,
        'sessions.rollover',
        { sessionId: home1!.id, reason: 'manual' },
      );
      expect('result' in manualRes).toBe(true);
      if ('result' in manualRes) {
        expect(manualRes.result.reason).toBe('manual');
        expect(manualRes.result.newSession.parentSessionId).toBe(home1!.id);
        expect(manualRes.result.activeItemsIncluded).toBe(3);
        expect(manualRes.result.handoffSummary).toContain('Approve deploy strategy');
        expect(manualRes.result.handoffSummary).not.toContain('Finished legacy task');

        const newHist = await rpc<{ rawEvents?: TranscriptEntry[] }>(
          daemon.httpTransport.baseUrl,
          'sessions.history',
          { sessionId: manualRes.result.newSession.id, includeRaw: true },
        );
        expect('result' in newHist).toBe(true);
        if ('result' in newHist) {
          const rolloverEntry = newHist.result.rawEvents?.find(
            (e) => e.type === 'rollover_context',
          );
          expect(rolloverEntry).toBeDefined();
        }
      }

      const rolloverEvents = events.filter((e) => e.event.type === 'session.rolled_over');
      expect(rolloverEvents).toHaveLength(1);
      expect('result' in itemInProgressRes).toBe(true);
    } finally {
      unsub();
      await daemon.stop();
    }
  });

  it('never auto-archives on high token count, items.update(done), or workers.complete(closeItem), while still distilling memory', async () => {
    const rootDir = await makeTempDir('tina-m3-tokens-');
    const dataDir = path.join(rootDir, 'data');

    const adapter = new CapturingHarnessAdapter({
      inputTokensPerTurn: 600,
      outputTokensPerTurn: 500,
      replyBuilder: () => 'Conclusion: Keep token budget guardrails enforced.',
    });

    const cfg = loadDaemonConfig({ TINA_DATA_DIR: dataDir, TINA_HTTP_PORT: '0' });
    const daemon = new TinaDaemon(cfg, {
      harnesses: new Map<HarnessId, HarnessAdapter>([['mock', adapter]]),
      homeRollover: { maxTurns: 50, maxTokens: 1000 },
    });
    await daemon.start();
    activeAuthToken = daemon.authToken;

    const events: DaemonEventEnvelope[] = [];
    const unsub = daemon.services.eventBus.subscribe((env) => events.push(env));

    try {
      // 1. High token turn (600 + 500 = 1100 >= 1000) does NOT auto-rollover or auto-archive
      const homeRes = await rpc<{ session: Session }>(
        daemon.httpTransport.baseUrl,
        'sessions.create',
        {
          botId: TINA_SYSTEM_BOT_ID,
          kind: 'bot_main',
          title: 'Tina · Main',
          harnessId: 'mock',
          modelId: 'mock-capture',
        },
      );
      const home = 'result' in homeRes ? homeRes.result.session : null;
      const sendRes = await rpc<{ session: Session; rollover?: SessionRolloverResult | null }>(
        daemon.httpTransport.baseUrl,
        'sessions.send',
        { sessionId: home!.id, prompt: 'Heavy context turn' },
      );
      expect('result' in sendRes).toBe(true);
      if ('result' in sendRes) {
        expect(sendRes.result.rollover).toBeNull();
        expect(sendRes.result.session.status).toBe('idle');
        expect(sendRes.result.session.archivedAt).toBeNull();
      }

      // 2. items.update -> done triggers memory distillation while keeping session idle (NOT archived)
      const itemRes = await rpc<{ item: { id: string; version: number } }>(
        daemon.httpTransport.baseUrl,
        'items.create',
        { title: 'Token guardrail audit' },
      );
      const item = 'result' in itemRes ? itemRes.result.item : null;
      const dispRes = await rpc<{ session: Session; turn?: { workerId: string } }>(
        daemon.httpTransport.baseUrl,
        'sessions.dispatch',
        {
          botId: TINA_SYSTEM_BOT_ID,
          itemId: item!.id,
          prompt: 'Audit token budget',
          harnessId: 'mock',
          modelId: 'mock-capture',
          wait: true,
        },
      );
      const itemSess = 'result' in dispRes ? dispRes.result.session : null;
      const workerId = 'result' in dispRes ? dispRes.result.turn?.workerId : null;

      await rpc(daemon.httpTransport.baseUrl, 'items.update', {
        itemId: item!.id,
        expectedVersion: item!.version,
        status: 'done',
      });

      const sessAfter = await rpc<{ session: Session }>(
        daemon.httpTransport.baseUrl,
        'sessions.get',
        { sessionId: itemSess!.id },
      );
      expect('result' in sessAfter && sessAfter.result.session.status).toBe('idle');
      expect('result' in sessAfter && sessAfter.result.session.archivedAt).toBeNull();

      const tinaMem = await rpc<{ content: string }>(
        daemon.httpTransport.baseUrl,
        'memory.read',
        { layer: 'bot_memory', botSlug: 'tina' },
      );
      expect('result' in tinaMem && tinaMem.result.content).toContain(
        'Keep token budget guardrails enforced',
      );

      // 3. workers.complete with closeItem: true also never archives the session
      const wrkRes = await rpc<{ worker: { status: string }; itemClose: ItemCloseResult | null }>(
        daemon.httpTransport.baseUrl,
        'workers.complete',
        { workerId: workerId!, exitCode: 0, closeItem: true },
      );
      expect('result' in wrkRes && wrkRes.result.worker.status).toBe('completed');
      expect('result' in wrkRes && wrkRes.result.itemClose?.archivedSessions).toEqual([]);
      expect(events.some((e) => e.event.type === 'session.archived')).toBe(false);
    } finally {
      unsub();
      await daemon.stop();
    }
  });
});
