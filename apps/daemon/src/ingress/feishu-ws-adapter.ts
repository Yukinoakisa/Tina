import { WebSocket } from 'ws';
import type { Channel, ChannelStatus, InboundMessage } from '@tina/core';
import type { DaemonEventBus } from '../services/registry.js';
import { makeId, type TinaStore } from '../storage/sqlite-store.js';
import { parseChannelIngressConfig } from './prefilter-debounce.js';

export interface FeishuMessageReceiveEvent {
  event_id?: string;
  sender?: {
    sender_id?: {
      open_id?: string;
      union_id?: string;
      user_id?: string;
    };
    sender_type?: string;
  };
  message?: {
    message_id?: string;
    chat_id?: string;
    chat_type?: string;
    message_type?: string;
    content?: string;
    create_time?: string;
    mentions?: Array<{
      key?: string;
      id?: { open_id?: string };
      name?: string;
    }>;
  };
}

export interface FeishuWsClientHandlers {
  onMessageReceive: (event: FeishuMessageReceiveEvent) => Promise<void> | void;
  onStatusChange?: (status: ChannelStatus, lastError?: string | null) => void;
}

export interface FeishuWsClientLike {
  start(handlers: FeishuWsClientHandlers): Promise<void>;
  stop(): Promise<void>;
}

export interface FeishuWsClientFactoryParams {
  channelId: string;
  appId: string;
  appSecret: string;
  domain: 'feishu' | 'lark';
}

export type FeishuWsClientFactory = (
  params: FeishuWsClientFactoryParams,
) => FeishuWsClientLike;

/**
 * Converts an official Feishu OpenAPI `im.message.receive_v1` event payload
 * into Tina's platform-neutral `InboundMessage`.
 * Strictly inbound-only — zero interactive card bidirectional sync.
 */
export function normalizeFeishuMessageEvent(
  channel: Channel,
  event: FeishuMessageReceiveEvent,
): InboundMessage | null {
  const msg = event.message;
  if (!msg) return null;

  let text = '';
  const rawContent = msg.content ?? '';
  if (rawContent) {
    try {
      const parsed = JSON.parse(rawContent) as Record<string, unknown>;
      if (typeof parsed['text'] === 'string') {
        text = parsed['text'];
      } else if (typeof parsed['title'] === 'string') {
        text = parsed['title'];
      } else {
        text = rawContent;
      }
    } catch {
      text = rawContent;
    }
  }

  const mentions = Array.isArray(msg.mentions) ? msg.mentions : [];
  for (const mention of mentions) {
    if (mention.key && mention.name) {
      text = text.replaceAll(mention.key, `@${mention.name}`);
    }
  }

  if (!text.trim()) return null;

  const senderId =
    event.sender?.sender_id?.open_id ??
    event.sender?.sender_id?.user_id ??
    event.sender?.sender_id?.union_id ??
    'feishu-user';

  const createMs = msg.create_time ? Number.parseInt(msg.create_time, 10) : Number.NaN;
  const receivedAt = Number.isFinite(createMs)
    ? new Date(createMs).toISOString()
    : new Date().toISOString();

  return {
    channelId: channel.id,
    platform: 'feishu_ws',
    messageId: msg.message_id?.trim() || event.event_id?.trim() || makeId('fmsg'),
    conversationId: msg.chat_id?.trim() || 'feishu-chat',
    conversationName:
      msg.chat_type === 'p2p' ? 'Direct Message' : channel.name,
    senderId,
    senderName: null,
    text: text.trim(),
    mentionsBot: mentions.length > 0 || msg.chat_type === 'p2p',
    receivedAt,
    metadata: {
      chatType: msg.chat_type ?? null,
      messageType: msg.message_type ?? null,
      eventId: event.event_id ?? null,
    },
  };
}

/**
 * Default official Feishu OpenAPI WebSocket client.
 * - First attempts to load the official `@larksuiteoapi/node-sdk` if installed.
 * - Otherwise establishes a compliant outbound connection via the official
 *   Feishu OpenAPI long-connection endpoint (`open.feishu.cn` / `open.larksuite.com`),
 *   requiring no public inbound URL.
 */
class OfficialFeishuWsClient implements FeishuWsClientLike {
  private ws: WebSocket | null = null;
  private sdkClient: { close?: () => void } | null = null;
  private stopped = false;

  constructor(private readonly params: FeishuWsClientFactoryParams) {}

  async start(handlers: FeishuWsClientHandlers): Promise<void> {
    this.stopped = false;
    handlers.onStatusChange?.('connecting', null);

    // 1. Prefer official @larksuiteoapi/node-sdk WSClient when installed in node_modules
    try {
      const sdkModuleName = '@larksuiteoapi/node-sdk';
      const lark = (await import(sdkModuleName)) as {
        WSClient?: new (opts: Record<string, unknown>) => {
          start: (opts: Record<string, unknown>) => Promise<void> | void;
          close?: () => void;
        };
        EventDispatcher?: new (opts: Record<string, unknown>) => {
          register: (map: Record<string, (data: unknown) => Promise<void> | void>) => unknown;
        };
        Domain?: { Feishu?: unknown; Lark?: unknown };
      };

      if (lark.WSClient && lark.EventDispatcher) {
        const wsClient = new lark.WSClient({
          appId: this.params.appId,
          appSecret: this.params.appSecret,
          domain:
            this.params.domain === 'lark'
              ? lark.Domain?.Lark ?? 'https://open.larksuite.com'
              : lark.Domain?.Feishu ?? 'https://open.feishu.cn',
        });
        const dispatcher = new lark.EventDispatcher({}).register({
          'im.message.receive_v1': async (data: unknown) => {
            await handlers.onMessageReceive(data as FeishuMessageReceiveEvent);
          },
        });
        this.sdkClient = wsClient;
        await wsClient.start({ eventDispatcher: dispatcher });
        if (!this.stopped) {
          handlers.onStatusChange?.('connected', null);
        }
        return;
      }
    } catch {
      // Fall back to direct official OpenAPI WS endpoint negotiation below.
    }

    // 2. Direct official Feishu OpenAPI outbound WebSocket negotiation
    const baseDomain =
      this.params.domain === 'lark'
        ? 'https://open.larksuite.com'
        : 'https://open.feishu.cn';

    const res = await fetch(`${baseDomain}/callback/ws/endpoint`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        AppID: this.params.appId,
        AppSecret: this.params.appSecret,
      }),
    });

    if (!res.ok) {
      throw new Error(`Feishu OpenAPI WS endpoint returned HTTP ${res.status}`);
    }

    const payload = (await res.json()) as {
      code?: number;
      msg?: string;
      data?: { URL?: string };
    };
    const wsUrl = payload.data?.URL;
    if (!wsUrl) {
      throw new Error(payload.msg || 'Feishu OpenAPI did not return a WebSocket URL');
    }
    if (this.stopped) return;

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      this.ws = ws;

      ws.once('open', () => {
        handlers.onStatusChange?.('connected', null);
        resolve();
      });

      ws.once('error', (err) => {
        handlers.onStatusChange?.('error', err.message);
        reject(err);
      });

      ws.on('message', (raw) => {
        try {
          const parsed = JSON.parse(raw.toString('utf8')) as {
            header?: { event_type?: string };
            event?: FeishuMessageReceiveEvent;
          };
          if (parsed.header?.event_type === 'im.message.receive_v1' && parsed.event) {
            void handlers.onMessageReceive(parsed.event);
          }
        } catch {
          // Ignore binary/heartbeat frames.
        }
      });

      ws.on('close', () => {
        if (!this.stopped) {
          handlers.onStatusChange?.('disconnected', null);
        }
      });
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.sdkClient?.close) {
      try {
        this.sdkClient.close();
      } catch {
        // Ignore close errors.
      }
      this.sdkClient = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // Ignore close errors.
      }
      this.ws = null;
    }
  }
}

export interface FeishuWsAdapterManagerDeps {
  store: TinaStore;
  eventBus: DaemonEventBus;
  onInboundMessage: (message: InboundMessage) => Promise<void> | void;
  clientFactory?: FeishuWsClientFactory;
}

/**
 * Manages lifecycle of all configured official Feishu OpenAPI WebSocket channels.
 * - Starts outbound long connections when enabled with `appId` + `appSecret`.
 * - Cleanly disconnects on channel disable, deletion, config change, or daemon stop.
 */
export class FeishuWsAdapterManager {
  private readonly activeClients = new Map<
    string,
    { client: FeishuWsClientLike; fingerprint: string }
  >();
  private started = false;

  constructor(private readonly deps: FeishuWsAdapterManagerDeps) {}

  getConnectedChannelIds(): string[] {
    return Array.from(this.activeClients.keys());
  }

  async start(): Promise<void> {
    this.started = true;
    await this.syncChannels();
  }

  async stop(): Promise<void> {
    this.started = false;
    const ids = Array.from(this.activeClients.keys());
    await Promise.all(ids.map((id) => this.disconnectChannel(id, false)));
  }

  async syncChannels(): Promise<void> {
    if (!this.started) return;
    const channels = this.deps.store
      .listChannels()
      .filter((c) => c.type === 'feishu_ws');

    const activeIds = new Set(channels.map((c) => c.id));
    for (const connectedId of Array.from(this.activeClients.keys())) {
      if (!activeIds.has(connectedId)) {
        await this.disconnectChannel(connectedId, false);
      }
    }

    for (const channel of channels) {
      await this.syncSingleChannel(channel);
    }
  }

  async syncSingleChannel(channel: Channel): Promise<void> {
    if (channel.type !== 'feishu_ws') return;

    if (!this.started || !channel.enabled) {
      await this.disconnectChannel(channel.id, true);
      return;
    }

    const cfg = parseChannelIngressConfig(channel.configJson);
    if (!cfg.appId || !cfg.appSecret) {
      await this.disconnectChannel(channel.id, false);
      this.updateChannelStatus(
        channel.id,
        'disconnected',
        'Configure appId and appSecret to connect',
      );
      return;
    }

    const fingerprint = `${cfg.appId}:${cfg.appSecret}:${cfg.domain ?? 'feishu'}`;
    const existing = this.activeClients.get(channel.id);
    if (existing && existing.fingerprint === fingerprint) {
      return;
    }
    if (existing) {
      await this.disconnectChannel(channel.id, false);
    }

    const factory: FeishuWsClientFactory =
      this.deps.clientFactory ?? ((params) => new OfficialFeishuWsClient(params));

    const client = factory({
      channelId: channel.id,
      appId: cfg.appId,
      appSecret: cfg.appSecret,
      domain: cfg.domain ?? 'feishu',
    });

    this.activeClients.set(channel.id, { client, fingerprint });
    this.updateChannelStatus(channel.id, 'connecting', null);

    try {
      await client.start({
        onMessageReceive: async (event) => {
          const latestChannel = this.deps.store.getChannel(channel.id) ?? channel;
          const normalized = normalizeFeishuMessageEvent(latestChannel, event);
          if (normalized) {
            await this.deps.onInboundMessage(normalized);
          }
        },
        onStatusChange: (status, lastError) => {
          this.updateChannelStatus(channel.id, status, lastError ?? null);
        },
      });
    } catch (err) {
      this.activeClients.delete(channel.id);
      const message = err instanceof Error ? err.message : String(err);
      this.updateChannelStatus(channel.id, 'error', message);
    }
  }

  private async disconnectChannel(
    channelId: string,
    updateStatus: boolean,
  ): Promise<void> {
    const existing = this.activeClients.get(channelId);
    if (existing) {
      this.activeClients.delete(channelId);
      await existing.client.stop().catch(() => undefined);
    }
    if (updateStatus && this.deps.store.getChannel(channelId)) {
      this.updateChannelStatus(channelId, 'disconnected', null);
    }
  }

  private updateChannelStatus(
    channelId: string,
    status: ChannelStatus,
    lastError: string | null,
  ): void {
    const existing = this.deps.store.getChannel(channelId);
    if (!existing) return;
    if (existing.status === status && existing.lastError === lastError) return;

    this.deps.store.updateChannel({
      channelId,
      status,
      lastError,
    });
    this.deps.eventBus.publish({
      type: 'channel.status',
      channelId,
      status,
      lastError,
    });
  }
}
