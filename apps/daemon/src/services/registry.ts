import type {
  DaemonEvent,
  DaemonEventEnvelope,
  HarnessAdapter,
  HarnessId,
} from '@tina/core';
import type { DaemonConfig } from '../config.js';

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

/**
 * Service registry contract prepared for Milestone 2 daemon services:
 * - SQLite WAL store & optimistic locking
 * - Deterministic (bot_id, item_id) session router
 * - Local CLI Harness registry (agy, dsh, claude, codex)
 * - Three-layer Markdown memory service
 * - Cross-bot hop circuit breaker
 * - Generic inbound channel gateway (Feishu official WS + Webhook)
 * - Built-in cron scheduler
 */
export interface DaemonServiceContainer {
  readonly config: DaemonConfig;
  readonly eventBus: DaemonEventBus;
  readonly harnesses: Map<HarnessId, HarnessAdapter>;
  readonly startedAt: string;
}

export function createServiceContainer(
  config: DaemonConfig,
): DaemonServiceContainer {
  return {
    config,
    eventBus: new DaemonEventBus(),
    harnesses: new Map<HarnessId, HarnessAdapter>(),
    startedAt: new Date().toISOString(),
  };
}
