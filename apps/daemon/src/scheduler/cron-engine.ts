import {
  TinaError,
  type CronJob,
  type CronTriggerResult,
} from '@tina/core';
import type { ControlPlane } from '../services/control-plane.js';
import type { DaemonEventBus } from '../services/registry.js';
import type { TinaStore } from '../storage/sqlite-store.js';

export interface ParsedCronSchedule {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const MAX_TIMER_CHUNK_MS = 24 * 60 * 60 * 1000;

function parseCronField(
  raw: string,
  min: number,
  max: number,
  fieldName: string,
  mapSevenToZero = false,
): { values: Set<number>; isWildcard: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new TinaError('VALIDATION_ERROR', `Empty cron field: ${fieldName}`);
  }

  const values = new Set<number>();
  const isWildcard = trimmed === '*';

  for (const part of trimmed.split(',')) {
    const token = part.trim();
    if (!token) {
      throw new TinaError(
        'VALIDATION_ERROR',
        `Invalid cron token in ${fieldName}: "${raw}"`,
      );
    }

    const slashParts = token.split('/');
    if (slashParts.length > 2) {
      throw new TinaError(
        'VALIDATION_ERROR',
        `Invalid step syntax in ${fieldName}: "${token}"`,
      );
    }

    const rangePart = slashParts[0]!;
    const stepStr = slashParts[1];
    let step = 1;
    if (stepStr !== undefined) {
      if (!/^\d+$/.test(stepStr)) {
        throw new TinaError(
          'VALIDATION_ERROR',
          `Invalid step value in ${fieldName}: "${token}"`,
        );
      }
      step = Number.parseInt(stepStr, 10);
      if (step <= 0) {
        throw new TinaError(
          'VALIDATION_ERROR',
          `Step must be >= 1 in ${fieldName}: "${token}"`,
        );
      }
    }

    let start: number;
    let end: number;
    if (rangePart === '*') {
      start = min;
      end = max;
    } else if (rangePart.includes('-')) {
      const bounds = rangePart.split('-');
      if (bounds.length !== 2 || !/^\d+$/.test(bounds[0]!) || !/^\d+$/.test(bounds[1]!)) {
        throw new TinaError(
          'VALIDATION_ERROR',
          `Invalid range in ${fieldName}: "${token}"`,
        );
      }
      start = Number.parseInt(bounds[0]!, 10);
      end = Number.parseInt(bounds[1]!, 10);
      if (start > end) {
        throw new TinaError(
          'VALIDATION_ERROR',
          `Range start exceeds end in ${fieldName}: "${token}"`,
        );
      }
    } else {
      if (!/^\d+$/.test(rangePart)) {
        throw new TinaError(
          'VALIDATION_ERROR',
          `Invalid number in ${fieldName}: "${token}"`,
        );
      }
      start = Number.parseInt(rangePart, 10);
      end = stepStr !== undefined ? max : start;
    }

    const upperBound = mapSevenToZero ? max + 1 : max;
    if (start < min || end > upperBound) {
      throw new TinaError(
        'VALIDATION_ERROR',
        `Value out of range [${min}-${max}] in ${fieldName}: "${token}"`,
      );
    }

    for (let v = start; v <= end; v += step) {
      const normalized = mapSevenToZero && v === 7 ? 0 : v;
      values.add(normalized);
    }
  }

  if (values.size === 0) {
    throw new TinaError(
      'VALIDATION_ERROR',
      `Cron field ${fieldName} matched no values: "${raw}"`,
    );
  }

  return { values, isWildcard };
}

/**
 * Parses a standard 5-field cron expression (`min hour dom month dow`).
 * Supports `*`, `* / n`, `a-b`, `a-b/n`, and `a,b` lists.
 */
export function parseCronExpression(expr: string): ParsedCronSchedule {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new TinaError(
      'VALIDATION_ERROR',
      `Cron expression must have exactly 5 fields (min hour dom month dow): "${expr}"`,
    );
  }

  const minute = parseCronField(parts[0]!, 0, 59, 'minute');
  const hour = parseCronField(parts[1]!, 0, 23, 'hour');
  const dom = parseCronField(parts[2]!, 1, 31, 'day-of-month');
  const month = parseCronField(parts[3]!, 1, 12, 'month');
  const dow = parseCronField(parts[4]!, 0, 6, 'day-of-week', true);

  return {
    minutes: minute.values,
    hours: hour.values,
    daysOfMonth: dom.values,
    months: month.values,
    daysOfWeek: dow.values,
    domWildcard: dom.isWildcard,
    dowWildcard: dow.isWildcard,
  };
}

export function validateTimezone(timezone: string): string {
  const tz = timezone.trim() || 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    throw new TinaError('VALIDATION_ERROR', `Invalid IANA timezone: "${timezone}"`);
  }
}

interface ZonedDateParts {
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number;
}

function createFormatter(timezone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
  });
}

function extractZonedParts(
  formatter: Intl.DateTimeFormat,
  date: Date,
): ZonedDateParts {
  const parts = formatter.formatToParts(date);
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let weekday = 0;

  for (const part of parts) {
    if (part.type === 'month') month = Number.parseInt(part.value, 10);
    else if (part.type === 'day') day = Number.parseInt(part.value, 10);
    else if (part.type === 'hour') {
      const h = Number.parseInt(part.value, 10);
      hour = h === 24 ? 0 : h;
    } else if (part.type === 'minute') minute = Number.parseInt(part.value, 10);
    else if (part.type === 'weekday') weekday = WEEKDAY_MAP[part.value] ?? 0;
  }

  return { month, day, hour, minute, weekday };
}

/**
 * Computes the next strictly-future UTC Date matching a 5-field cron expression
 * in the specified IANA timezone (e.g., `Asia/Shanghai`, `UTC`, `America/Los_Angeles`).
 */
export function computeNextCronRun(
  expr: string,
  timezone = 'UTC',
  fromDate: Date = new Date(),
): Date {
  const schedule = parseCronExpression(expr);
  const tz = validateTimezone(timezone);
  const formatter = createFormatter(tz);

  // Start at the next whole minute boundary strictly after `fromDate`.
  let candidateMs = Math.floor(fromDate.getTime() / 60_000) * 60_000 + 60_000;
  const maxMs = candidateMs + 366 * 24 * 60 * 60 * 1000;

  while (candidateMs <= maxMs) {
    const z = extractZonedParts(formatter, new Date(candidateMs));

    if (!schedule.months.has(z.month)) {
      // Jump ahead by 1 day (minus current minute/hour to avoid overshooting month boundary)
      candidateMs += 60 * 60_000;
      continue;
    }

    const domMatches = schedule.daysOfMonth.has(z.day);
    const dowMatches = schedule.daysOfWeek.has(z.weekday);
    const dayMatches =
      schedule.domWildcard && schedule.dowWildcard
        ? true
        : schedule.domWildcard
          ? dowMatches
          : schedule.dowWildcard
            ? domMatches
            : domMatches || dowMatches;

    if (!dayMatches) {
      candidateMs += 60 * 60_000;
      continue;
    }

    if (!schedule.hours.has(z.hour)) {
      candidateMs += (60 - z.minute) * 60_000;
      continue;
    }

    if (!schedule.minutes.has(z.minute)) {
      candidateMs += 60_000;
      continue;
    }

    return new Date(candidateMs);
  }

  throw new TinaError(
    'VALIDATION_ERROR',
    `No matching run time found within 366 days for cron "${expr}" (${tz})`,
  );
}

export interface CronEngineDeps {
  store: TinaStore;
  controlPlane: ControlPlane;
  eventBus: DaemonEventBus;
  /** Optional clock override for deterministic tests. */
  now?: () => Date;
}

interface ActiveCronRun {
  cronJobId: string;
  controller: AbortController;
  sessionId: string | null;
  cancelled: boolean;
  completionPromise: Promise<void>;
}

/**
 * Resident lightweight Cron scheduler embedded inside Tina Daemon.
 * - Loads enabled jobs on start, arms precise timezone-aware timers.
 * - Supports manual one-click trigger (`cronJobs.trigger`) and persisted run metadata.
 * - Tracks active runs so deleting or stopping a job aborts running sessions cleanly
 *   without throwing `NOT_FOUND` or emitting `UnhandledPromiseRejection`.
 */
export class CronEngine {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly runningJobs = new Map<string, ActiveCronRun>();
  private started = false;

  constructor(private readonly deps: CronEngineDeps) {}

  private currentNow(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  private logStructuredError(event: string, cronJobId: string, err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(
      `${JSON.stringify({
        level: 'error',
        component: 'cron-engine',
        event,
        cronJobId,
        error: message,
        timestamp: new Date().toISOString(),
      })}\n`,
    );
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    const jobs = this.deps.store.listCronJobs();
    for (const job of jobs) {
      if (job.enabled) {
        this.scheduleJob(job);
      }
    }
  }

  stop(): void {
    this.started = false;
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    for (const active of this.runningJobs.values()) {
      active.cancelled = true;
      active.controller.abort();
    }
  }

  getActiveTimerCount(): number {
    return this.timers.size;
  }

  isJobRunning(cronJobId: string): boolean {
    return this.runningJobs.has(cronJobId);
  }

  /**
   * Validates expression & timezone before creation/update.
   */
  validateSchedule(scheduleExpr: string, timezone = 'UTC'): string {
    const next = computeNextCronRun(scheduleExpr, timezone, this.currentNow());
    return next.toISOString();
  }

  /**
   * Re-synchronizes a job's scheduled timer after create/update/toggle/delete.
   */
  syncJob(cronJobId: string): CronJob | null {
    this.clearJobTimer(cronJobId);
    const job = this.deps.store.getCronJob(cronJobId);
    if (!job) return null;

    if (!job.enabled) {
      return this.deps.store.updateCronJob({
        cronJobId: job.id,
        nextRunAt: null,
      });
    }

    const nextRunAt = this.validateSchedule(job.scheduleExpr, job.timezone);
    const updated = this.deps.store.updateCronJob({
      cronJobId: job.id,
      nextRunAt,
    });

    if (this.started) {
      this.scheduleJob(updated);
    }
    return updated;
  }

  /**
   * Cancels the scheduled timer for a Cron job and atomically aborts any active
   * execution/child process belonging to it before returning.
   */
  async removeJob(cronJobId: string): Promise<void> {
    this.clearJobTimer(cronJobId);
    const active = this.runningJobs.get(cronJobId);
    if (!active) return;

    active.cancelled = true;
    active.controller.abort();

    if (active.sessionId) {
      await this.deps.controlPlane
        .stopSession(active.sessionId, 'cron_job_deleted', {
          cancelKind: 'system',
          waitForCompletion: true,
        })
        .catch(() => undefined);
    }

    await active.completionPromise.catch(() => undefined);
  }

  private clearJobTimer(cronJobId: string): void {
    const existing = this.timers.get(cronJobId);
    if (existing) {
      clearTimeout(existing);
      this.timers.delete(cronJobId);
    }
  }

  private scheduleJob(job: CronJob): void {
    this.clearJobTimer(job.id);
    if (!this.started || !job.enabled) return;

    let nextDate: Date;
    try {
      nextDate = computeNextCronRun(job.scheduleExpr, job.timezone, this.currentNow());
    } catch {
      return;
    }

    const nextIso = nextDate.toISOString();
    if (job.nextRunAt !== nextIso) {
      this.deps.store.updateCronJob({
        cronJobId: job.id,
        nextRunAt: nextIso,
      });
    }

    const delayMs = Math.max(0, nextDate.getTime() - this.currentNow().getTime());
    const clampedDelay = Math.min(delayMs, MAX_TIMER_CHUNK_MS);

    const timer = setTimeout(() => {
      try {
        this.timers.delete(job.id);
        if (!this.started) return;

        const latest = this.deps.store.getCronJob(job.id);
        if (!latest || !latest.enabled) return;

        if (delayMs > MAX_TIMER_CHUNK_MS) {
          this.scheduleJob(latest);
          return;
        }

        void this.triggerJob(job.id, { manual: false }).catch((err: unknown) => {
          this.logStructuredError('scheduled_trigger_failed', job.id, err);
        });
      } catch (err: unknown) {
        this.logStructuredError('timer_callback_failed', job.id, err);
      }
    }, clampedDelay);

    timer.unref?.();
    this.timers.set(job.id, timer);
  }

  /**
   * Executes a Cron job immediately (either from its scheduled timer or manual `cronJobs.trigger`).
   * Persists `lastRunAt`, `lastStatus`, `lastError`, `lastSessionId`, and `nextRunAt`.
   * If the job is deleted while running, aborts cleanly and skips DB write-back without throwing NOT_FOUND.
   */
  async triggerJob(
    cronJobId: string,
    options?: { manual?: boolean },
  ): Promise<CronTriggerResult> {
    const existing = this.deps.store.getCronJob(cronJobId);
    if (!existing) {
      throw new TinaError('NOT_FOUND', `Cron job not found: ${cronJobId}`);
    }

    if (this.runningJobs.has(cronJobId)) {
      throw new TinaError(
        'SESSION_BUSY',
        `Cron job "${existing.name}" is already running`,
      );
    }

    const manual = options?.manual ?? true;
    const triggeredAt = this.currentNow().toISOString();
    const controller = new AbortController();
    let resolveCompletion!: () => void;
    const completionPromise = new Promise<void>((resolve) => {
      resolveCompletion = resolve;
    });
    const activeRun: ActiveCronRun = {
      cronJobId,
      controller,
      sessionId: existing.lastSessionId ?? null,
      cancelled: false,
      completionPromise,
    };
    this.runningJobs.set(cronJobId, activeRun);

    const runningJob = this.deps.store.updateCronJob({
      cronJobId: existing.id,
      lastStatus: 'running',
      lastRunAt: triggeredAt,
      lastError: null,
    });

    this.deps.eventBus.publish(
      {
        type: 'cron.triggered',
        job: runningJob,
        manual,
      },
      { botId: runningJob.botId },
    );

    let sessionId: string | null = existing.lastSessionId ?? null;
    let outputText: string | null = null;
    let errorMessage: string | null = null;
    let status: 'succeeded' | 'failed' = 'succeeded';

    try {
      if (activeRun.cancelled || controller.signal.aborted) {
        status = 'failed';
        errorMessage = 'Cron job cancelled';
      } else {
        let session = sessionId ? this.deps.store.getSession(sessionId) : null;
        if (!session || session.status === 'archived') {
          const bot = this.deps.store.getBot(existing.botId);
          const preferredHarness =
            bot?.defaultHarnessId && this.deps.controlPlane.hasHarness(bot.defaultHarnessId)
              ? bot.defaultHarnessId
              : this.deps.controlPlane.resolveDefaultHarnessId();
          session = await this.deps.controlPlane.createSession({
            botId: existing.botId,
            projectId: existing.projectId,
            kind: 'direct',
            title: `Cron · ${existing.name}`,
            harnessId: preferredHarness,
            modelId: bot?.defaultModelId ?? 'default',
          });
        }
        sessionId = session.id;
        activeRun.sessionId = session.id;

        if (activeRun.cancelled || controller.signal.aborted) {
          status = 'failed';
          errorMessage = 'Cron job cancelled';
        } else {
          const sendRes = await this.deps.controlPlane.sendMessage({
            sessionId: session.id,
            prompt: existing.promptTemplate,
          });
          outputText = sendRes.turn?.text ?? null;
          if (sendRes.turn?.aborted && (activeRun.cancelled || controller.signal.aborted)) {
            status = 'failed';
            errorMessage = 'Cron job cancelled';
          }
        }
      }
    } catch (err) {
      status = 'failed';
      errorMessage = err instanceof Error ? err.message : String(err);
    } finally {
      if (this.runningJobs.get(cronJobId) === activeRun) {
        this.runningJobs.delete(cronJobId);
      }
      resolveCompletion();
    }

    // Re-check persistence before writing back: if the Cron job was deleted while running,
    // finish silently without throwing NOT_FOUND or re-arming a timer.
    const latestBeforeFinish = this.deps.store.getCronJob(existing.id);
    if (!latestBeforeFinish || activeRun.cancelled) {
      return {
        job: latestBeforeFinish ?? runningJob,
        sessionId,
        status: 'failed',
        outputText,
        errorMessage: errorMessage ?? 'Cron job deleted while running',
        triggeredAt,
        nextRunAt: null,
      };
    }

    const nextRunAt = latestBeforeFinish.enabled
      ? this.safeNextRunIso(latestBeforeFinish.scheduleExpr, latestBeforeFinish.timezone)
      : null;

    const finalJob = this.deps.store.updateCronJob({
      cronJobId: existing.id,
      lastRunAt: triggeredAt,
      lastStatus: status,
      lastError: errorMessage,
      lastSessionId: sessionId,
      nextRunAt,
    });

    this.deps.eventBus.publish(
      {
        type: 'cron.completed',
        job: finalJob,
        status,
        sessionId,
        errorMessage,
      },
      { botId: finalJob.botId, sessionId: sessionId ?? undefined },
    );

    if (this.started && finalJob.enabled) {
      this.scheduleJob(finalJob);
    }

    return {
      job: finalJob,
      sessionId,
      status,
      outputText,
      errorMessage,
      triggeredAt,
      nextRunAt,
    };
  }

  private safeNextRunIso(scheduleExpr: string, timezone: string): string | null {
    try {
      return computeNextCronRun(scheduleExpr, timezone, this.currentNow()).toISOString();
    } catch {
      return null;
    }
  }
}
