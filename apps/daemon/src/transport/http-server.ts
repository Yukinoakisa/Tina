import crypto from 'node:crypto';
import http from 'node:http';
import type net from 'node:net';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import { createRpcError, JsonRpcErrorCode } from '@tina/core';
import type { WebhookHttpResponse } from '../ingress/webhook-adapter.js';
import type { RpcRouter } from '../rpc/router.js';
import type { DaemonEventBus } from '../services/registry.js';

/**
 * Local HTTP JSON-RPC + SSE + WebSocket transport.
 *
 * Security invariants:
 * - Strict Origin validation: never emits `Access-Control-Allow-Origin: *`.
 *   Only permits requests with no Origin header (local CLI/main process),
 *   `file://` / `null` (Electron `loadFile`, still authenticated via local token),
 *   or loopback HTTP(S) origins (`127.0.0.1`, `localhost`, `[::1]`).
 * - Cryptographic local bearer token required on `/rpc`, `/events`, and `/ws`.
 * - `/health` returns minimal non-sensitive liveness payload only (never leaks token).
 * - `/ingress/webhook/:channelId` retains per-channel webhook secret authentication.
 */
export interface HttpHealthPayload {
  ok: true;
  service: 'tina-daemon';
  version?: string;
  instanceId?: string;
  startedAt?: string;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function isAllowedOrigin(origin: string | undefined): boolean {
  if (origin === undefined || origin === '') {
    return true;
  }
  const trimmed = origin.trim();
  if (trimmed === 'null' || trimmed.startsWith('file://')) {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function buildCorsHeaders(origin: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {
    vary: 'Origin',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers':
      'content-type, last-event-id, authorization, x-tina-token',
  };
  if (origin && isAllowedOrigin(origin)) {
    headers['access-control-allow-origin'] = origin;
  }
  return headers;
}

function timingSafeTokenEquals(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function extractRequestAuthToken(
  req: http.IncomingMessage,
  url: URL,
): string | null {
  const authHeader = req.headers['authorization'];
  if (typeof authHeader === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (match?.[1]) {
      return match[1].trim();
    }
  }
  const tokenHeader = req.headers['x-tina-token'];
  if (typeof tokenHeader === 'string' && tokenHeader.trim()) {
    return tokenHeader.trim();
  }
  const queryToken = url.searchParams.get('token');
  if (queryToken && queryToken.trim()) {
    return queryToken.trim();
  }
  return null;
}

export class HttpTransport {
  private server: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private boundPort: number;
  private readonly sockets = new Set<net.Socket>();
  private readonly sseClients = new Set<{
    res: http.ServerResponse;
    unsubscribe: () => void;
  }>();

  constructor(
    private readonly host: string,
    private readonly port: number,
    private readonly router: RpcRouter,
    private readonly eventBus: DaemonEventBus,
    private readonly authToken: string,
    private readonly getHealthMeta?: () => Partial<HttpHealthPayload>,
    private readonly onWebhookIngress?: (
      channelId: string,
      headers: http.IncomingHttpHeaders,
      rawBody: string,
    ) => Promise<WebhookHttpResponse>,
  ) {
    this.boundPort = port;
  }

  get baseUrl(): string {
    return `http://${this.host}:${this.boundPort}`;
  }

  get wsUrl(): string {
    return `ws://${this.host}:${this.boundPort}/ws`;
  }

  private isAuthorized(req: http.IncomingMessage, url: URL): boolean {
    if (!this.authToken) return false;
    const provided = extractRequestAuthToken(req, url);
    if (!provided) return false;
    return timingSafeTokenEquals(provided, this.authToken);
  }

  async start(): Promise<void> {
    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    server.on('connection', (socket) => {
      this.sockets.add(socket);
      socket.once('close', () => {
        this.sockets.delete(socket);
      });
    });

    const wss = new WebSocketServer({ noServer: true });
    wss.on('connection', (ws: WebSocket, req: http.IncomingMessage) => {
      this.handleWsConnection(ws, req);
    });

    server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', this.baseUrl);
      if (url.pathname !== '/ws') {
        socket.destroy();
        return;
      }

      const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
      if (!isAllowedOrigin(origin)) {
        socket.write(
          'HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nForbidden: untrusted Origin',
        );
        socket.destroy();
        return;
      }

      if (!this.isAuthorized(req, url)) {
        socket.write(
          'HTTP/1.1 401 Unauthorized\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nUnauthorized: missing or invalid local auth token',
        );
        socket.destroy();
        return;
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.port, this.host, () => {
        server.off('error', reject);
        const addr = server.address() as AddressInfo | null;
        if (addr && typeof addr.port === 'number') {
          this.boundPort = addr.port;
        }
        resolve();
      });
    });

    this.server = server;
    this.wss = wss;
  }

  async stop(): Promise<void> {
    // 1. Proactively end all active SSE streams so keep-alive responses cannot stall close().
    for (const client of Array.from(this.sseClients)) {
      try {
        client.unsubscribe();
      } catch {
        // Ignore subscriber cleanup errors during shutdown.
      }
      try {
        if (!client.res.writableEnded && !client.res.destroyed) {
          client.res.end();
        }
        client.res.destroy();
      } catch {
        // Ignore response teardown errors.
      }
    }
    this.sseClients.clear();

    // 2. Proactively terminate all active WebSocket connections.
    if (this.wss) {
      for (const client of this.wss.clients) {
        try {
          client.close(1001, 'Daemon shutting down');
        } catch {
          // Ignore graceful close failures.
        }
        client.terminate();
      }
      this.wss.close();
      this.wss = null;
    }

    if (!this.server) return;
    const active = this.server;
    this.server = null;

    // 3. Force-close idle and active HTTP connections so server.close() resolves immediately.
    active.closeIdleConnections?.();
    active.closeAllConnections?.();
    for (const socket of Array.from(this.sockets)) {
      try {
        socket.destroy();
      } catch {
        // Ignore socket destroy errors.
      }
    }
    this.sockets.clear();

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(fallbackTimer);
        resolve();
      };
      const fallbackTimer = setTimeout(done, 1500);
      fallbackTimer.unref?.();
      active.close(() => done());
    });
  }

  private handleWsConnection(ws: WebSocket, req: http.IncomingMessage): void {
    req.socket?.setNoDelay?.(true);
    const url = new URL(req.url ?? '/ws', this.baseUrl);
    const afterSeqParam = url.searchParams.get('afterSeq');
    const parsedAfter = afterSeqParam ? Number.parseInt(afterSeqParam, 10) : Number.NaN;
    const afterSeq = Number.isFinite(parsedAfter) ? parsedAfter : undefined;

    const meta = this.getHealthMeta?.() ?? {};
    if (ws.readyState === ws.OPEN) {
      ws.send(
        JSON.stringify({
          kind: 'hello',
          ...(meta.instanceId ? { instanceId: meta.instanceId } : {}),
          ...(meta.startedAt ? { startedAt: meta.startedAt } : {}),
          ...(meta.version ? { version: meta.version } : {}),
        }),
      );
    }

    const unsubscribe = this.eventBus.subscribe((envelope) => {
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ kind: 'event', envelope }));
      }
    }, afterSeq);

    ws.on('message', (data) => {
      void (async () => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(data.toString('utf8'));
        } catch {
          ws.send(
            JSON.stringify(
              createRpcError(null, JsonRpcErrorCode.PARSE_ERROR, 'Invalid JSON'),
            ),
          );
          return;
        }
        const response = await this.router.dispatch(parsed);
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify(response));
        }
      })();
    });

    ws.on('close', () => {
      unsubscribe();
    });
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const url = new URL(req.url ?? '/', this.baseUrl);
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;

    if (!isAllowedOrigin(origin)) {
      res.writeHead(403, {
        vary: 'Origin',
        'content-type': 'application/json; charset=utf-8',
      });
      res.end(JSON.stringify({ ok: false, error: 'Forbidden: untrusted Origin' }));
      return;
    }

    const corsHeaders = buildCorsHeaders(origin);

    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders);
      res.end();
      return;
    }

    if (req.method === 'GET' && url.pathname === '/health') {
      const meta = this.getHealthMeta?.() ?? {};
      const payload: HttpHealthPayload = {
        ok: true,
        service: 'tina-daemon',
        ...(meta.version ? { version: meta.version } : {}),
        ...(meta.instanceId ? { instanceId: meta.instanceId } : {}),
        ...(meta.startedAt ? { startedAt: meta.startedAt } : {}),
      };
      res.writeHead(200, {
        ...corsHeaders,
        'content-type': 'application/json; charset=utf-8',
      });
      res.end(JSON.stringify(payload));
      return;
    }

    if (req.method === 'POST' && url.pathname.startsWith('/ingress/webhook/')) {
      const channelId = decodeURIComponent(
        url.pathname.slice('/ingress/webhook/'.length).replace(/\/+$/, ''),
      );
      if (!channelId || !this.onWebhookIngress) {
        res.writeHead(404, {
          ...corsHeaders,
          'content-type': 'application/json; charset=utf-8',
        });
        res.end(JSON.stringify({ ok: false, error: 'Webhook endpoint not configured' }));
        return;
      }

      const raw = await readRequestBody(req);
      const webhookRes = await this.onWebhookIngress(channelId, req.headers, raw);
      res.writeHead(webhookRes.statusCode, {
        ...corsHeaders,
        'content-type': 'application/json; charset=utf-8',
      });
      res.end(JSON.stringify(webhookRes.body));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/rpc') {
      if (!this.isAuthorized(req, url)) {
        res.writeHead(401, {
          ...corsHeaders,
          'content-type': 'application/json; charset=utf-8',
        });
        res.end(
          JSON.stringify({
            ok: false,
            error: 'Unauthorized: missing or invalid local auth token',
          }),
        );
        return;
      }

      const raw = await readRequestBody(req);
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        const err = createRpcError(
          null,
          JsonRpcErrorCode.PARSE_ERROR,
          'Invalid JSON body',
        );
        res.writeHead(400, {
          ...corsHeaders,
          'content-type': 'application/json; charset=utf-8',
        });
        res.end(JSON.stringify(err));
        return;
      }

      const rpcResponse = await this.router.dispatch(parsed);
      res.writeHead(200, {
        ...corsHeaders,
        'content-type': 'application/json; charset=utf-8',
      });
      res.end(JSON.stringify(rpcResponse));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/events') {
      if (!this.isAuthorized(req, url)) {
        res.writeHead(401, {
          ...corsHeaders,
          'content-type': 'application/json; charset=utf-8',
        });
        res.end(
          JSON.stringify({
            ok: false,
            error: 'Unauthorized: missing or invalid local auth token',
          }),
        );
        return;
      }

      const meta = this.getHealthMeta?.() ?? {};
      req.socket?.setNoDelay?.(true);
      res.writeHead(200, {
        ...corsHeaders,
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
        ...(meta.instanceId ? { 'x-tina-instance-id': meta.instanceId } : {}),
      });
      res.flushHeaders?.();
      res.write(': connected\n\n');
      res.write(
        `event: daemon.hello\ndata: ${JSON.stringify({
          ...(meta.instanceId ? { instanceId: meta.instanceId } : {}),
          ...(meta.startedAt ? { startedAt: meta.startedAt } : {}),
          ...(meta.version ? { version: meta.version } : {}),
        })}\n\n`,
      );

      const lastEventIdHeader = req.headers['last-event-id'];
      const afterSeqQuery = url.searchParams.get('afterSeq');
      const rawAfter =
        typeof lastEventIdHeader === 'string'
          ? lastEventIdHeader
          : afterSeqQuery ?? undefined;
      const parsedLastId = rawAfter ? Number.parseInt(rawAfter, 10) : Number.NaN;
      const afterSeq = Number.isFinite(parsedLastId) ? parsedLastId : undefined;

      const unsubscribe = this.eventBus.subscribe((envelope) => {
        if (res.writableEnded || res.destroyed) return;
        res.write(
          `id: ${envelope.seq}\nevent: ${envelope.event.type}\ndata: ${JSON.stringify(envelope)}\n\n`,
        );
      }, afterSeq);

      const sseClient = { res, unsubscribe };
      this.sseClients.add(sseClient);

      let cleaned = false;
      const cleanup = (): void => {
        if (cleaned) return;
        cleaned = true;
        this.sseClients.delete(sseClient);
        unsubscribe();
      };
      req.once('close', cleanup);
      res.once('close', cleanup);
      return;
    }

    res.writeHead(404, {
      ...corsHeaders,
      'content-type': 'application/json; charset=utf-8',
    });
    res.end(JSON.stringify({ error: 'Not Found' }));
  }
}

function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
