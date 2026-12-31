import crypto from 'node:crypto';
import type {
  DaemonEvent,
  DaemonEventEnvelope,
  HarnessAdapter,
  HarnessId,
} from '@tina/core';
import type { DaemonConfig } from '../config.js';
import { createDefaultHarnessAdapters } from '../harness/adapters.js';
import type { HarnessScanOptions } from '../harness/discovery.js';
import type { FeishuWsClientFactory } from '../ingress/feishu-ws-adapter.js';
import { IngressGateway } from '../ingress/gateway.js';
import type { TriageClassifierFn } from '../ingress/triage-router.js';
import { CronEngine } from '../scheduler/cron-engine.js';
import { MemoryStore } from '../storage/memory-store.js';
import { TinaStore } from '../storage/sqlite-store.js';
import { TranscriptStore } from '../storage/transcript-store.js';
import { WorktreeManager } from '../worktree/manager.js';
import { ControlPlane } from './control-plane.js';

export type EventSubscriber = (envelope: DaemonEventEnvelope) => void;

/**
 * In-memory monotonic event bus shared by Unix Socket, HTTP SSE, and WS
 * transports. Replay buffer supports SSE Last-Event-ID reconnection.
 */
export class DaemonEventBus {
  private seq = 0;
  private readonly subscribers = new Set<EventSubscriber>();
  private readonly replayBuffer: DaemonEventEnvelope[] = [];
  private readonly maxBufferSize: number;

  constructor(maxBufferSize = 256) {
    this.maxBufferSize = maxBufferSize;
  }

  publish(
    event: DaemonEvent,
    meta?: { sessionId?: string; itemId?: string; botId?: string },
  ): DaemonEventEnvelope {
    const envelope: DaemonEventEnvelope = {
      seq: ++this.seq,
      timestamp: new Date().toISOString(),
      ...(meta?.sessionId ? { sessionId: meta.sessionId } : {}),
      ...(meta?.itemId ? { itemId: meta.itemId } : {}),
      ...(meta?.botId ? { botId: meta.botId } : {}),
      event,
    };

    this.replayBuffer.push(envelope);
    if (this.replayBuffer.length > this.maxBufferSize) {
      this.replayBuffer.shift();
    }

    for (const subscriber of this.subscribers) {
      subscriber(envelope);
    }
    return envelope;
  }

  subscribe(subscriber: EventSubscriber, afterSeq?: number): () => void {
    if (afterSeq !== undefined) {
      for (const item of this.replayBuffer) {
        if (item.seq > afterSeq) {
          subscriber(item);
        }
      }
    }
    this.subscribers.add(subscriber);
    return () => {
      this.subscribers.delete(subscriber);
    };
  }
}

export interface DaemonServiceContainer {
  readonly config: DaemonConfig;
  readonly store: TinaStore;
  readonly transcripts: TranscriptStore;
  readonly memory: MemoryStore;
  readonly worktrees: WorktreeManager;
  readonly eventBus: DaemonEventBus;
  readonly harnesses: Map<HarnessId, HarnessAdapter>;
  readonly controlPlane: ControlPlane;
  readonly cronEngine: CronEngine;
  readonly ingress: IngressGateway;
  readonly instanceId: string;
  readonly startedAt: string;
}

export interface ServiceContainerOptions {
  harnesses?: Map<HarnessId, HarnessAdapter>;
  scanOptions?: HarnessScanOptions;
  homeRollover?: {
    maxTurns?: number;
    maxTokens?: number;
  };
  feishuClientFactory?: FeishuWsClientFactory;
  triageClassifier?: TriageClassifierFn;
  cronClock?: () => Date;
}

export function createServiceContainer(
  config: DaemonConfig,
  options?: ServiceContainerOptions,
): DaemonServiceContainer {
  const store = new TinaStore({
    dbPath: config.dbPath,
    dataDir: config.dataDir,
    transcriptsDir: config.transcriptsDir,
  });
  const transcripts = new TranscriptStore(config.transcriptsDir);
  const memory = new MemoryStore(config.dataDir);
  const worktrees = new WorktreeManager(config.worktreesDir);
  const eventBus = new DaemonEventBus();
  const harnesses =
    options?.harnesses ?? createDefaultHarnessAdapters(options?.scanOptions);

  const controlPlane = new ControlPlane({
    store,
    transcripts,
    memory,
    worktrees,
    eventBus,
    harnesses,
    scanOptions: options?.scanOptions,
    runtimeInfoPath: config.runtimeInfoPath,
    homeRolloverMaxTurns:
      options?.homeRollover?.maxTurns ?? config.homeRolloverMaxTurns,
    homeRolloverMaxTokens:
      options?.homeRollover?.maxTokens ?? config.homeRolloverMaxTokens,
  });

  const cronEngine = new CronEngine({
    store,
    controlPlane,
    eventBus,
    now: options?.cronClock,
  });

  const ingress = new IngressGateway({
    store,
    transcripts,
    eventBus,
    feishuClientFactory: options?.feishuClientFactory,
    triageClassifier: options?.triageClassifier,
  });

  return {
    config,
    store,
    transcripts,
    memory,
    worktrees,
    eventBus,
    harnesses,
    controlPlane,
    cronEngine,
    ingress,
    instanceId: crypto.randomUUID(),
    startedAt: new Date().toISOString(),
  };
}
