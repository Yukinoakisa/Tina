import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  TINA_SYSTEM_BOT_ID,
  type CronJob,
  type CronTriggerResult,
  type DaemonEventEnvelope,
  type HarnessAdapter,
  type HarnessId,
  type JsonRpcResponse,
} from '@tina/core';
import { loadDaemonConfig } from '../src/config.js';
import { MockHarnessAdapter } from '../src/harness/adapters.js';
import {
  computeNextCronRun,
  parseCronExpression,
} from '../src/scheduler/cron-engine.js';
import { TinaDaemon } from '../src/server.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tina-m4-cron-'));
  tempDirs.push(dir);
  return dir;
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
    body: JSON.stringify({ jsonrpc: '2.0', id: 'm4-cron', method, params }),
  });
  return (await res.json()) as JsonRpcResponse<R>;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('M4 Built-in Cron scheduler engine', () => {
  it('parses 5-field cron expressions and calculates timezone-accurate next run times', () => {
    const parsed = parseCronExpression('*/15 9-17 * * 1,3,5');
    expect(Array.from(parsed.minutes)).toEqual([0, 15, 30, 45]);
    expect(Array.from(parsed.hours)).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17]);
    expect(Array.from(parsed.daysOfWeek)).toEqual([1, 3, 5]);

    expect(() => parseCronExpression('bad expr')).toThrow(/5 fields/i);
    expect(() => parseCronExpression('99 * * * *')).toThrow(/out of range/i);

    // 2026-06-15T00:30:00Z is 08:30 in Asia/Shanghai (UTC+8)
    // Next 09:00 Asia/Shanghai is 2026-06-15T01:00:00.000Z
    const fromUtc = new Date('2026-06-15T00:30:00.000Z');
    const nextShanghai = computeNextCronRun('0 9 * * *', 'Asia/Shanghai', fromUtc);
    expect(nextShanghai.toISOString()).toBe('2026-06-15T01:00:00.000Z');

    // In UTC, next 09:00 is 2026-06-15T09:00:00.000Z
    const nextUtc = computeNextCronRun('0 9 * * *', 'UTC', fromUtc);
    expect(nextUtc.toISOString()).toBe('2026-06-15T09:00:00.000Z');

    // In America/Los_Angeles (PDT = UTC-7 in June), 2026-06-15T00:30Z is Jun 14 17:30 PDT
    // Next 09:00 PDT is Jun 15 09:00 PDT = 2026-06-15T16:00:00.000Z
    const nextLa = computeNextCronRun('0 9 * * *', 'America/Los_Angeles', fromUtc);
    expect(nextLa.toISOString()).toBe('2026-06-15T16:00:00.000Z');
  });

  it('persists cron run telemetry on cronJobs.trigger, emits cron events, and cleans up timers on stop', async () => {
    const dir = await makeTempDir();
    const cfg = loadDaemonConfig({ TINA_DATA_DIR: dir, TINA_HTTP_PORT: '0' });
    const daemon = new TinaDaemon(cfg, {
      harnesses: new Map<HarnessId, HarnessAdapter>([
        ['mock', new MockHarnessAdapter({ id: 'mock' })],
      ]),
    });
    await daemon.start();
    activeAuthToken = daemon.authToken;

    const events: DaemonEventEnvelope[] = [];
    const unsub = daemon.services.eventBus.subscribe((env) => events.push(env));

    try {
      // Invalid expression rejected cleanly
      const badRes = await rpc(daemon.httpTransport.baseUrl, 'cronJobs.create', {
        name: 'Broken job',
        scheduleExpr: '* * *',
        timezone: 'UTC',
        promptTemplate: 'noop',
      });
      expect('error' in badRes).toBe(true);

      // Create valid enabled job
      const createRes = await rpc<{ job: CronJob }>(
        daemon.httpTransport.baseUrl,
        'cronJobs.create',
        {
          name: 'Daily Standup Brief',
          scheduleExpr: '0 9 * * 1-5',
          timezone: 'Asia/Shanghai',
          botId: TINA_SYSTEM_BOT_ID,
          promptTemplate: 'Summarize active items and blockers.',
          enabled: true,
        },
      );
      expect('result' in createRes).toBe(true);
      const job = 'result' in createRes ? createRes.result.job : null;
      expect(job?.nextRunAt).toBeTruthy();
      expect(daemon.services.cronEngine.getActiveTimerCount()).toBe(1);

      // Manual trigger via cronJobs.trigger
      const trigRes = await rpc<CronTriggerResult>(
        daemon.httpTransport.baseUrl,
        'cronJobs.trigger',
        { cronJobId: job!.id },
      );
      expect('result' in trigRes).toBe(true);
      if ('result' in trigRes) {
        expect(trigRes.result.status).toBe('succeeded');
        expect(trigRes.result.sessionId).toBeTruthy();
        expect(trigRes.result.job.lastStatus).toBe('succeeded');
        expect(trigRes.result.job.lastRunAt).toBeTruthy();
        expect(trigRes.result.job.lastSessionId).toBe(trigRes.result.sessionId);
        expect(trigRes.result.job.lastError).toBeNull();
      }

      expect(events.some((e) => e.event.type === 'cron.triggered')).toBe(true);
      expect(events.some((e) => e.event.type === 'cron.completed')).toBe(true);

      // Disabling removes active timer
      await rpc(daemon.httpTransport.baseUrl, 'cronJobs.update', {
        cronJobId: job!.id,
        enabled: false,
      });
      expect(daemon.services.cronEngine.getActiveTimerCount()).toBe(0);
    } finally {
      unsub();
      await daemon.stop();
    }

    expect(daemon.services.cronEngine.getActiveTimerCount()).toBe(0);
  });
});
