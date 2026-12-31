import crypto from 'node:crypto';
import type http from 'node:http';
import type { Channel, InboundMessage, IngressProcessResult } from '@tina/core';
import { makeId } from '../storage/sqlite-store.js';
import { parseChannelIngressConfig } from './prefilter-debounce.js';

export interface WebhookHttpResponse {
  statusCode: number;
  body: Record<string, unknown>;
}

function timingSafeSecretEquals(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function extractWebhookToken(headers: http.IncomingHttpHeaders): string | null {
  const auth = headers['authorization'];
  if (typeof auth === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match?.[1]) return match[1].trim();
  }
  const tokenHeader = headers['x-tina-token'];
  if (typeof tokenHeader === 'string' && tokenHeader.trim()) {
    return tokenHeader.trim();
  }
  return null;
}

/**
 * Generic local HTTP Webhook adapter (`POST /ingress/webhook/:channelId`).
 * - Validates optional shared secret via `Authorization: Bearer <secret>` or `X-Tina-Token: <secret>`.
 * - Returns 401 when secret is configured and missing/mismatched.
 * - Normalizes JSON payload into standard `InboundMessage` and feeds the Ingress pipeline.
 */
export async function handleWebhookIngressRequest(input: {
  channel: Channel | null;
  headers: http.IncomingHttpHeaders;
  rawBody: string;
  onMessage: (
    message: InboundMessage,
    options?: { bypassDebounce?: boolean },
  ) => Promise<IngressProcessResult>;
}): Promise<WebhookHttpResponse> {
  if (!input.channel) {
    return {
      statusCode: 404,
      body: { ok: false, error: 'Webhook channel not found' },
    };
  }

  if (input.channel.type !== 'webhook') {
    return {
      statusCode: 400,
      body: {
        ok: false,
        error: `Channel "${input.channel.id}" is of type "${input.channel.type}", not "webhook"`,
      },
    };
  }

  if (!input.channel.enabled) {
    return {
      statusCode: 403,
      body: { ok: false, error: `Webhook channel "${input.channel.name}" is disabled` },
    };
  }

  const cfg = parseChannelIngressConfig(input.channel.configJson);
  if (cfg.secret) {
    const provided = extractWebhookToken(input.headers);
    if (!provided || !timingSafeSecretEquals(provided, cfg.secret)) {
      return {
        statusCode: 401,
        body: { ok: false, error: 'Unauthorized: invalid or missing webhook token' },
      };
    }
  }

  let payload: Record<string, unknown>;
  try {
    const parsed = JSON.parse(input.rawBody || '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('JSON object required');
    }
    payload = parsed as Record<string, unknown>;
  } catch {
    return {
      statusCode: 400,
      body: { ok: false, error: 'Invalid JSON request body' },
    };
  }

  const rawText =
    typeof payload['text'] === 'string'
      ? payload['text']
      : typeof payload['content'] === 'string'
        ? payload['content']
        : typeof payload['message'] === 'string'
          ? payload['message']
          : '';

  if (!rawText.trim()) {
    return {
      statusCode: 400,
      body: { ok: false, error: 'Missing required "text" field in webhook payload' },
    };
  }

  const message: InboundMessage = {
    channelId: input.channel.id,
    platform: 'webhook',
    messageId:
      typeof payload['messageId'] === 'string' && payload['messageId'].trim()
        ? payload['messageId'].trim()
        : makeId('msg'),
    conversationId:
      typeof payload['conversationId'] === 'string' && payload['conversationId'].trim()
        ? payload['conversationId'].trim()
        : 'webhook-default',
    conversationName:
      typeof payload['conversationName'] === 'string'
        ? payload['conversationName']
        : input.channel.name,
    senderId:
      typeof payload['senderId'] === 'string' && payload['senderId'].trim()
        ? payload['senderId'].trim()
        : 'webhook-sender',
    senderName:
      typeof payload['senderName'] === 'string' ? payload['senderName'] : null,
    text: rawText,
    mentionsBot: Boolean(payload['mentionsBot']),
    receivedAt:
      typeof payload['receivedAt'] === 'string' && payload['receivedAt'].trim()
        ? payload['receivedAt'].trim()
        : new Date().toISOString(),
    metadata:
      payload['metadata'] &&
      typeof payload['metadata'] === 'object' &&
      !Array.isArray(payload['metadata'])
        ? (payload['metadata'] as Record<string, unknown>)
        : null,
  };

  const bypassDebounce = payload['bypassDebounce'] === true;
  const result = await input.onMessage(message, { bypassDebounce });

  const statusCode = result.prefilter.action === 'queued' ? 202 : 200;
  return {
    statusCode,
    body: {
      ok: true,
      channelId: input.channel.id,
      messageId: message.messageId,
      prefilter: result.prefilter,
      triage: result.triage,
    },
  };
}
