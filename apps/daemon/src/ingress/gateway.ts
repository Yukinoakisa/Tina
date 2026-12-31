import type http from 'node:http';
import {
  TinaError,
  type CoalescedInboundMessage,
  type InboundMessage,
  type IngressAggregateStats,
  type IngressProcessResult,
  type TriageResult,
} from '@tina/core';
import type { DaemonEventBus } from '../services/registry.js';
import { makeId, type TinaStore } from '../storage/sqlite-store.js';
import type { TranscriptStore } from '../storage/transcript-store.js';
import {
  FeishuWsAdapterManager,
  type FeishuWsClientFactory,
} from './feishu-ws-adapter.js';
import { PrefilterDebounceEngine } from './prefilter-debounce.js';
import { TriageRouter, type TriageClassifierFn } from './triage-router.js';
import {
  handleWebhookIngressRequest,
  type WebhookHttpResponse,
} from './webhook-adapter.js';

export interface IngressGatewayDeps {
  store: TinaStore;
  transcripts: TranscriptStore;
  eventBus: DaemonEventBus;
  feishuClientFactory?: FeishuWsClientFactory;
  triageClassifier?: TriageClassifierFn;
}

/**
 * Unified generic Message Proxy Gateway combining:
 * - Pluggable inbound channel adapters (Generic Local HTTP Webhook + Official Feishu WS)
 * - Stage 1: Zero-token deterministic pre-filter + 5s debounce coalescing
 * - Stage 2: Background lightweight Triage Router (IGNORE / UPDATE_ITEM / NEW_ITEM)
 */
export class IngressGateway {
  readonly prefilter: PrefilterDebounceEngine;
  readonly triage: TriageRouter;
  readonly feishuWs: FeishuWsAdapterManager;

  constructor(private readonly deps: IngressGatewayDeps) {
    this.triage = new TriageRouter({
      store: deps.store,
      transcripts: deps.transcripts,
      eventBus: deps.eventBus,
      classifier: deps.triageClassifier,
    });

    this.prefilter = new PrefilterDebounceEngine({
      onCoalesced: async (coalesced) => {
        await this.processCoalesced(coalesced);
      },
    });

    this.feishuWs = new FeishuWsAdapterManager({
      store: deps.store,
      eventBus: deps.eventBus,
      clientFactory: deps.feishuClientFactory,
      onInboundMessage: async (message) => {
        await this.ingest(message);
      },
    });
  }

  private syncWebhookChannels(): void {
    const allChannels = this.deps.store.listChannels();
    for (const ch of allChannels) {
      if (ch.type !== 'webhook') continue;
      const desiredStatus = ch.enabled ? 'connected' : 'disconnected';
      if (ch.status !== desiredStatus || (ch.enabled && ch.lastError !== null)) {
        this.deps.store.updateChannel({
          channelId: ch.id,
          status: desiredStatus,
          lastError: null,
        });
        this.deps.eventBus.publish({
          type: 'channel.status',
          channelId: ch.id,
          status: desiredStatus,
          lastError: null,
        });
      }
    }
  }

  async start(): Promise<void> {
    this.syncWebhookChannels();
    await this.feishuWs.start();
  }

  async stop(): Promise<void> {
    this.prefilter.stop();
    await this.feishuWs.stop();
  }

  async syncChannels(): Promise<void> {
    this.syncWebhookChannels();
    await this.feishuWs.syncChannels();
  }

  private async processCoalesced(
    coalesced: CoalescedInboundMessage,
  ): Promise<TriageResult> {
    const result = await this.triage.route(coalesced);
    this.prefilter.recordTriageOutcome(coalesced.channelId, result.decision);
    return result;
  }

  async ingest(
    message: InboundMessage,
    options?: { bypassDebounce?: boolean },
  ): Promise<IngressProcessResult> {
    const channel = this.deps.store.getChannel(message.channelId);
    if (!channel) {
      throw new TinaError('NOT_FOUND', `Channel not found: ${message.channelId}`);
    }

    const rules = this.deps.store.listFilterRules(channel.id);
    const { outcome, immediateCoalesced } = this.prefilter.enqueue({
      message,
      channel,
      rules,
      bypassDebounce: options?.bypassDebounce,
      onCoalesced: async (coalesced) => {
        await this.processCoalesced(coalesced);
      },
    });

    this.deps.eventBus.publish({
      type: 'ingress.received',
      channelId: channel.id,
      messageId: message.messageId,
      prefilterAction: outcome.action,
      reason: outcome.reason,
    });

    if (!immediateCoalesced) {
      return {
        prefilter: outcome,
        triage: null,
      };
    }

    const triage = await this.processCoalesced(immediateCoalesced);
    return {
      prefilter: outcome,
      triage,
    };
  }

  async simulate(input: {
    channelId: string;
    messageId?: string;
    conversationId?: string;
    conversationName?: string;
    senderId?: string;
    senderName?: string;
    text: string;
    mentionsBot?: boolean;
    bypassDebounce?: boolean;
    metadata?: Record<string, unknown>;
  }): Promise<IngressProcessResult> {
    const channel = this.deps.store.getChannel(input.channelId);
    if (!channel) {
      throw new TinaError('NOT_FOUND', `Channel not found: ${input.channelId}`);
    }
    if (!input.text || !input.text.trim()) {
      throw new TinaError('VALIDATION_ERROR', 'Simulated message text cannot be empty');
    }

    const message: InboundMessage = {
      channelId: channel.id,
      platform: channel.type,
      messageId: input.messageId?.trim() || makeId('sim'),
      conversationId: input.conversationId?.trim() || 'sim-chat-1',
      conversationName: input.conversationName?.trim() || 'Simulated Conversation',
      senderId: input.senderId?.trim() || 'sim-user-1',
      senderName: input.senderName?.trim() || 'Tester',
      text: input.text,
      mentionsBot: Boolean(input.mentionsBot),
      receivedAt: new Date().toISOString(),
      metadata: input.metadata ?? { simulated: true },
    };

    return this.ingest(message, {
      bypassDebounce: input.bypassDebounce ?? true,
    });
  }

  async handleWebhook(
    channelId: string,
    headers: http.IncomingHttpHeaders,
    rawBody: string,
  ): Promise<WebhookHttpResponse> {
    const channel = this.deps.store.getChannel(channelId);
    return handleWebhookIngressRequest({
      channel,
      headers,
      rawBody,
      onMessage: (message, options) => this.ingest(message, options),
    });
  }

  getStats(channelId?: string): IngressAggregateStats {
    return this.prefilter.getStats(channelId);
  }

  listRecentTriage(filter?: { channelId?: string; limit?: number }): TriageResult[] {
    return this.triage.listRecent(filter);
  }
}
