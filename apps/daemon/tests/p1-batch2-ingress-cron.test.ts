import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  TINA_SYSTEM_BOT_ID,
  type HarnessAdapter,
  type HarnessDescriptor,
  type HarnessId,
  type HarnessRunHandle,
  type HarnessRunInput,
  type HarnessStreamEvent,
} from '@tina/core';
import { loadDaemonConfig } from '../src/config.js';
import { TinaDaemon } from '../src/server.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'tina-p1-2c-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class BlockingCronHarnessAdapter implements HarnessAdapter {
  readonly id: HarnessId = 'mock';
  readonly displayName = 'Blocking Cron Mock';
  runStarted = false;
  abortCount = 0;

  async probe(): Promise<HarnessDescriptor> {
    return {
      id: this.id,
      name: this.displayName,
      binaryPath: '/mock/bin/blocking-cron',
      version: '1.0.0',
      available: true,
      capabilities: {
        nativeResume: false,
        hotModelSwitch: false,
        streaming: true,
        thinkingLevels: ['medium'],
        structuredEvents: true,
        worktreeAware: false,
      },
      models: await this.listModels(),
      scannedAt: new Date().toISOString(),
    };
  }

  supportsNativeResume(): boolean {
    return false;
  }

  async listModels() {
    return [
      {
        id: 'mock-block',
        displayName: 'Mock Block',
        harnessId: this.id,
        supportsThinking: false,
      },
    ];
  }

  async run(input: HarnessRunInput): Promise<HarnessRunHandle> {
    this.runStarted = true;
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });

    const onAbort = () => {
      release();
    };
    input.signal.addEventListener('abort', onAbort, { once: true });

    const abort = async (): Promise<void> => {
      this.abortCount += 1;
      release();
    };

    const events = (async function* (): AsyncGenerator<HarnessStreamEvent> {
      yield { type: 'turn_started' };
      await wait;
      input.signal.removeEventListener('abort', onAbort);
      yield { type: 'aborted', reason: 'cron_job_deleted' };
    })();

    return { events, abort };
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

describe('P1 #18 & #19 backend fixes: ingress filter actions & safe running cron deletion', () => {
  it('P1 #18: create_item rule forces NEW_ITEM + item_events even for noise-like text (both immediate and debounced)', async () => {
    const dir = await makeTempDir();
    const daemon = new TinaDaemon(loadDaemonConfig({ TINA_DATA_DIR: dir, TINA_HTTP_PORT: '0' }));

    try {
      const channel = daemon.services.store.createChannel({
        name: 'Alert Webhook',
        type: 'webhook',
        enabled: true,
        debounceMs: 30,
        configJson: JSON.stringify({ debounceEnabled: true }),
      });

      const rule = daemon.services.store.createFilterRule({
        channelId: channel.id,
        name: 'Force item on ok',
        matchPattern: '^ok$',
        action: 'create_item',
      });

      // 1. Immediate (bypassDebounce: true) — "ok" is normally classified as IGNORE noise!
      const res = await daemon.services.ingress.simulate({
        channelId: channel.id,
        messageId: 'msg_noise_force_1',
        conversationId: 'ops-room',
        senderId: 'u_ops',
        text: 'ok',
        mentionsBot: false,
        bypassDebounce: true,
      });

      expect(res.prefilter.action).toBe('passed');
      expect(res.prefilter.forcedAction).toBe('create_item');
      expect(res.prefilter.matchedRuleId).toBe(rule.id);
      expect(res.triage?.decision).toBe('NEW_ITEM');
      expect(res.triage?.itemId).toBeTruthy();
      expect(res.triage?.matchedRuleId).toBe(rule.id);

      const createdItem = daemon.services.store.getItem(res.triage!.itemId!);
      expect(createdItem).toBeTruthy();
      const itemEvents = daemon.services.store.listItemEvents(createdItem!.id);
      expect(itemEvents.length).toBeGreaterThanOrEqual(2);
      expect(itemEvents.some((e) => e.kind === 'created')).toBe(true);

      // 2. Debounced path — forcedAction must survive debounce coalescing
      const queuedRes = await daemon.services.ingress.simulate({
        channelId: channel.id,
        messageId: 'msg_noise_force_2',
        conversationId: 'ops-room-2',
        senderId: 'u_ops_2',
        text: 'ok',
        mentionsBot: false,
        bypassDebounce: false,
      });
      expect(queuedRes.prefilter.action).toBe('queued');
      expect(queuedRes.prefilter.forcedAction).toBe('create_item');

      await new Promise((r) => setTimeout(r, 80));
      const recent = daemon.services.ingress.listRecentTriage({ channelId: channel.id });
      const debouncedTriage = recent.find((r) => r.messageId === 'msg_noise_force_2');
      expect(debouncedTriage?.decision).toBe('NEW_ITEM');
      expect(debouncedTriage?.itemId).toBeTruthy();
    } finally {
      await daemon.stop();
    }
  });

  it('P1 #18: route_bot rule dispatches to the specified specialist Bot and falls back safely when targetBotId is missing', async () => {
    const dir = await makeTempDir();
    const daemon = new TinaDaemon(loadDaemonConfig({ TINA_DATA_DIR: dir, TINA_HTTP_PORT: '0' }));

    try {
      const sreBot = daemon.services.store.createBot({
        slug: 'sre-specialist',
        name: 'SRE Specialist',
        role: 'specialist',
        description: 'Handles alerts',
        defaultHarnessId: 'mock',
        defaultModelId: 'mock-fast',
      });

      const channel = daemon.services.store.createChannel({
        name: 'Ops Relay',
        type: 'webhook',
        enabled: true,
        debounceMs: 0,
        configJson: JSON.stringify({ debounceEnabled: false }),
      });

      const routeRule = daemon.services.store.createFilterRule({
        channelId: channel.id,
        name: 'Route P0 alerts to SRE',
        matchPattern: 'P0',
        action: 'route_bot',
        targetBotId: sreBot.id,
      });

      const res = await daemon.services.ingress.simulate({
        channelId: channel.id,
        messageId: 'msg_route_sre_1',
        conversationId: 'pager-chat',
        senderId: 'pager',
        text: 'P0',
        mentionsBot: false,
        bypassDebounce: true,
      });

      expect(res.prefilter.forcedAction).toBe('route_bot');
      expect(res.prefilter.targetBotId).toBe(sreBot.id);
      expect(res.triage?.decision).toBe('NEW_ITEM');
      expect(res.triage?.targetBotId).toBe(sreBot.id);
      expect(res.triage?.matchedRuleId).toBe(routeRule.id);
      expect(res.triage?.itemId).toBeTruthy();
      expect(res.triage?.sessionId).toBeTruthy();

      const item = daemon.services.store.getItem(res.triage!.itemId!);
      expect(item?.assigneeBotId).toBe(sreBot.id);

      const session = daemon.services.store.getSession(res.triage!.sessionId!);
      expect(session?.botId).toBe(sreBot.id);
      expect(session?.itemId).toBe(item!.id);

      const events = daemon.services.store.listItemEvents(item!.id);
      const dispatchEvent = events.find((e) => e.kind === 'dispatched');
      expect(dispatchEvent).toBeTruthy();
      expect(dispatchEvent?.authorBotId).toBe(sreBot.id);
      expect(dispatchEvent?.linkedSessionId).toBe(session!.id);

      // Fallback protection 1: rule whose targetBot was deleted (targetBotId becomes null via FK ON DELETE SET NULL)
      const tempBot = daemon.services.store.createBot({
        slug: 'temp-routed-bot',
        name: 'Temp Bot',
        role: 'specialist',
        defaultHarnessId: 'mock',
        defaultModelId: 'mock-fast',
      });
      daemon.services.store.createFilterRule({
        channelId: channel.id,
        name: 'Route deleted bot',
        matchPattern: 'GHOST',
        action: 'route_bot',
        targetBotId: tempBot.id,
      });
      await daemon.services.controlPlane.deleteBot(tempBot.id);

      const fallbackRes = await daemon.services.ingress.simulate({
        channelId: channel.id,
        messageId: 'msg_route_ghost_1',
        conversationId: 'pager-chat-2',
        senderId: 'pager',
        text: 'GHOST',
        mentionsBot: false,
        bypassDebounce: true,
      });

      expect(fallbackRes.triage?.decision).toBe('NEW_ITEM');
      expect(fallbackRes.triage?.targetBotId).toBe(TINA_SYSTEM_BOT_ID);
      const fallbackSession = daemon.services.store.getSession(fallbackRes.triage!.sessionId!);
      expect(fallbackSession?.botId).toBe(TINA_SYSTEM_BOT_ID);

      // Fallback protection 2: stale non-existent targetBotId passed directly to TriageRouter
      const staleRouteRes = await daemon.services.ingress.triage.route({
        channelId: channel.id,
        platform: 'webhook',
        messageId: 'msg_route_stale_1',
        conversationId: 'pager-chat-3',
        senderId: 'pager',
        text: 'STALE',
        mentionsBot: false,
        receivedAt: new Date().toISOString(),
        mergedCount: 1,
        mergedMessageIds: ['msg_route_stale_1'],
        forcedAction: 'route_bot',
        targetBotId: 'bot_nonexistent_id',
      });
      expect(staleRouteRes.decision).toBe('NEW_ITEM');
      expect(staleRouteRes.targetBotId).toBe(TINA_SYSTEM_BOT_ID);
      expect(staleRouteRes.reason).toContain('fell back');
    } finally {
      await daemon.stop();
    }
  });

  it('P1 #19: deleting a running Cron job aborts active execution immediately without NOT_FOUND or UnhandledPromiseRejection', async () => {
    const dir = await makeTempDir();
    const blockingAdapter = new BlockingCronHarnessAdapter();
    const daemon = new TinaDaemon(
      loadDaemonConfig({ TINA_DATA_DIR: dir, TINA_HTTP_PORT: '0' }),
      {
        harnesses: new Map<HarnessId, HarnessAdapter>([['mock', blockingAdapter]]),
      },
    );

    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      await daemon.start();
      const job = daemon.services.store.createCronJob({
        name: 'Long Running Cron',
        scheduleExpr: '0 9 * * *',
        timezone: 'UTC',
        botId: TINA_SYSTEM_BOT_ID,
        promptTemplate: 'Run long background scan',
        enabled: true,
      });
      daemon.services.cronEngine.syncJob(job.id);
      expect(daemon.services.cronEngine.getActiveTimerCount()).toBe(1);

      // Start triggering the Cron job in the background
      const triggerPromise = daemon.services.cronEngine.triggerJob(job.id, { manual: false });

      // Wait until the blocking harness run is active
      const deadline = Date.now() + 3000;
      while (!blockingAdapter.runStarted && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(blockingAdapter.runStarted).toBe(true);
      expect(daemon.services.cronEngine.isJobRunning(job.id)).toBe(true);

      // Delete the running Cron job via RPC while it is actively executing
      const delRes = await daemon.router.dispatch({
        jsonrpc: '2.0',
        id: 'cron-del-running',
        method: 'cronJobs.delete',
        params: { cronJobId: job.id },
      });

      expect('result' in delRes).toBe(true);
      if ('result' in delRes) {
        expect((delRes.result as { deleted: boolean }).deleted).toBe(true);
      }

      // Active run must have been aborted and triggerJob must settle WITHOUT throwing NOT_FOUND
      const triggerOutcome = await triggerPromise;
      expect(triggerOutcome.status).toBe('failed');
      expect(blockingAdapter.abortCount).toBeGreaterThanOrEqual(1);
      expect(daemon.services.cronEngine.isJobRunning(job.id)).toBe(false);
      expect(daemon.services.cronEngine.getActiveTimerCount()).toBe(0);
      expect(daemon.services.store.getCronJob(job.id)).toBeNull();

      // Wait a tick to ensure no deferred unhandledRejection fires
      await new Promise((r) => setTimeout(r, 30));
      expect(unhandledRejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await daemon.stop();
    }
  });
});
