import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TINA_SYSTEM_BOT_ID, TinaError } from '@tina/core';
import { TinaStore } from '../src/storage/sqlite-store.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tina-store-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('TinaStore (SQLite WAL + Drizzle 11 tables)', () => {
  it('enables WAL mode on disk, seeds built-in Tina bot, and protects Tina from deletion', async () => {
    const dir = await makeTempDir();
    const store = new TinaStore({
      dbPath: path.join(dir, 'state', 'tina.db'),
      dataDir: dir,
      transcriptsDir: path.join(dir, 'transcripts'),
    });

    try {
      expect(store.getJournalMode()).toBe('wal');

      const tina = store.getBot(TINA_SYSTEM_BOT_ID);
      expect(tina).not.toBeNull();
      expect(tina?.isSystem).toBe(true);
      expect(tina?.slug).toBe('tina');

      expect(() => store.deleteBot(TINA_SYSTEM_BOT_ID)).toThrow(TinaError);
      try {
        store.deleteBot(TINA_SYSTEM_BOT_ID);
      } catch (err) {
        expect((err as TinaError).code).toBe('FORBIDDEN');
      }
    } finally {
      store.close();
    }
  });

  it('enforces optimistic locking on items.version and unique primary session per (bot_id, item_id)', async () => {
    const dir = await makeTempDir();
    const store = new TinaStore({
      dbPath: ':memory:',
      dataDir: dir,
      transcriptsDir: path.join(dir, 'transcripts'),
    });

    try {
      const project = store.createProject({
        name: 'demo-repo',
        rootPath: path.join(dir, 'demo-repo'),
      });
      const specialist = store.createBot({
        slug: 'builder',
        name: 'Builder',
        defaultHarnessId: 'mock',
      });

      const item = store.createItem({
        title: 'Implement WAL store',
        projectId: project.id,
        ownerBotId: TINA_SYSTEM_BOT_ID,
      });
      expect(item.version).toBe(1);

      const updated = store.updateItem({
        itemId: item.id,
        expectedVersion: 1,
        summary: 'Updated cleanly',
      });
      expect(updated.version).toBe(2);

      // Stale version must throw CONFLICT
      try {
        store.updateItem({
          itemId: item.id,
          expectedVersion: 1,
          title: 'Stale write',
        });
        expect.unreachable('Expected optimistic lock conflict');
      } catch (err) {
        expect(err).toBeInstanceOf(TinaError);
        expect((err as TinaError).code).toBe('CONFLICT');
      }

      // Deterministic primary session upsert must not duplicate across concurrent calls
      const results = Array.from({ length: 10 }, () =>
        store.upsertPrimarySession(specialist.id, item.id),
      );
      const uniqueSessionIds = new Set(results.map((r) => r.session.id));
      expect(uniqueSessionIds.size).toBe(1);
      expect(results.filter((r) => r.created)).toHaveLength(1);
      expect(store.listSessions({ botId: specialist.id, itemId: item.id })).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  it('supports full CRUD across all 11 tables including workers, bot_hops, approvals, channels, filter_rules, cron_jobs, and usage_ledger', async () => {
    const dir = await makeTempDir();
    const store = new TinaStore({
      dbPath: ':memory:',
      dataDir: dir,
      transcriptsDir: path.join(dir, 'transcripts'),
    });

    try {
      const project = store.createProject({ name: 'alpha', rootPath: '/tmp/alpha' });
      expect(store.updateProject({ projectId: project.id, defaultBranch: 'develop' }).defaultBranch).toBe('develop');

      const botA = store.createBot({ slug: 'coder', name: 'Coder' });
      const botB = store.createBot({ slug: 'reviewer', name: 'Reviewer' });
      expect(store.updateBot({ botId: botA.id, maxHops: 5 }).maxHops).toBe(5);

      const item = store.createItem({ title: 'Ship M1', projectId: project.id });
      const { session } = store.upsertPrimarySession(botA.id, item.id);

      const worker = store.createWorker({
        sessionId: session.id,
        botId: botA.id,
        itemId: item.id,
        harnessId: 'mock',
        modelId: 'mock-fast',
        pid: 12345,
      });
      const doneWorker = store.updateWorker({
        workerId: worker.id,
        status: 'completed',
        finishedAt: new Date().toISOString(),
        exitCode: 0,
      });
      expect(doneWorker.status).toBe('completed');
      expect(doneWorker.durationMs).toBeGreaterThanOrEqual(0);

      const approval = store.createApproval({
        itemId: item.id,
        sessionId: session.id,
        botId: botA.id,
        title: 'Choose retention',
        prompt: 'Pick one or more retention policies',
        options: [
          { id: 'daily', label: 'Daily' },
          { id: 'weekly', label: 'Weekly' },
        ],
        recommendedOptionId: 'daily',
        selectionMode: 'multi',
      });
      expect(approval.status).toBe('pending');
      expect(approval.recommendedOptionId).toBe('daily');

      const resolved = store.resolveApproval({
        approvalId: approval.id,
        selectedOptionIds: ['daily', 'weekly'],
        userNote: 'Keep both',
      });
      expect(resolved.status).toBe('resolved');
      expect(resolved.selectedOptionIds).toEqual(['daily', 'weekly']);

      const hop = store.createBotHop({
        itemId: item.id,
        fromBotId: botA.id,
        toBotId: botB.id,
        fromSessionId: session.id,
        hopDepth: 1,
        tokensUsed: 800,
        cumulativeTokens: 800,
        reason: 'Request code review',
        status: 'completed',
      });
      expect(hop.itemId).toBe(item.id);
      expect(store.getItemHopStats(item.id).completedOrActiveHops).toBe(1);

      const channel = store.createChannel({
        name: 'Feishu OpenAPI WS',
        type: 'feishu_ws',
        debounceMs: 5000,
      });
      expect(store.updateChannel({ channelId: channel.id, status: 'connected' }).status).toBe('connected');

      const rule = store.createFilterRule({
        channelId: channel.id,
        name: 'Allow deploy alerts',
        priority: 10,
        matchPattern: '^\\[ALERT\\]',
        action: 'create_item',
        targetBotId: botA.id,
      });
      expect(store.listFilterRules(channel.id)).toHaveLength(1);
      expect(store.updateFilterRule({ filterRuleId: rule.id, priority: 5 }).priority).toBe(5);

      const cron = store.createCronJob({
        name: 'Morning digest',
        scheduleExpr: '0 9 * * *',
        botId: TINA_SYSTEM_BOT_ID,
        projectId: project.id,
        promptTemplate: 'Summarize open items',
      });
      expect(store.listCronJobs()).toHaveLength(1);
      expect(store.updateCronJob({ cronJobId: cron.id, enabled: false }).enabled).toBe(false);

      store.recordUsage({
        sessionId: session.id,
        workerId: worker.id,
        botId: botA.id,
        itemId: item.id,
        harnessId: 'mock',
        modelId: 'mock-fast',
        inputTokens: 1000,
        outputTokens: 500,
        estimatedCostUsd: 0.015,
        durationMs: 420,
      });
      const summary = store.getUsageSummary({ itemId: item.id });
      expect(summary.totalTokens).toBe(1500);
      expect(summary.totalCostUsd).toBeCloseTo(0.015);

      // Cleanup deletes
      expect(store.deleteFilterRule(rule.id)).toBe(true);
      expect(store.deleteChannel(channel.id)).toBe(true);
      expect(store.deleteCronJob(cron.id)).toBe(true);
      expect(store.deleteBot(botB.id)).toBe(true);
      expect(store.deleteItem(item.id)).toBe(true);
      expect(store.deleteProject(project.id)).toBe(true);
    } finally {
      store.close();
    }
  });
});
