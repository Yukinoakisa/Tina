import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import { createRpcError, JsonRpcErrorCode } from '@tina/core';
import type { WebhookHttpResponse } from '../ingress/webhook-adapter.js';
import type { RpcRouter } from '../rpc/router.js';
import type { DaemonEventBus } from '../services/registry.js';

/**
 * Local HTTP JSON-RPC + SSE + WebSocket transport.
 *
 * Endpoints:
 * - GET  /health   Health check
 * - POST /rpc      JSON-RPC 2.0 invocation
 * - GET  /events   Server-Sent Events real-time stream (with Last-Event-ID replay)
 * - WS   /ws       WebSocket real-time event stream + bidirectional JSON-RPC
 */
export interface HttpHealthPayload {
  ok: true;
  service: 'tina-daemon';
  version?: string;
  pid: number;
  httpUrl: string;
  wsUrl: string;
  socketPath?: string;
  startedAt?: string;
}

export class HttpTransport {
  private server: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private boundPort: number;

  constructor(
    private readonly host: string,
    private readonly port: number,
    private readonly router: RpcRouter,
    private readonly eventBus: DaemonEventBus,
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

  async start(): Promise<void> {
    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    const wss = new WebSocketServer({ noServer: true });
    wss.on('connection', (ws: WebSocket, req: http.IncomingMessage) => {
      this.handleWsConnection(ws, req);
    });

    server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', this.baseUrl);
      if (url.pathname === '/ws') {
        wss.handleUpgrade(req, socket, head, (ws) => {
          wss.emit('connection', ws, req);
        });
      } else {
        socket.destroy();
      }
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
    if (this.wss) {
      for (const client of this.wss.clients) {
        client.terminate();
      }
      this.wss.close();
      this.wss = null;
    }

    if (!this.server) return;
    const active = this.server;
    this.server = null;
    await new Promise<void>((resolve) => {
      active.close(() => resolve());
    });
  }

  private handleWsConnection(ws: WebSocket, req: http.IncomingMessage): void {
    req.socket?.setNoDelay?.(true);
    const url = new URL(req.url ?? '/ws', this.baseUrl);
    const afterSeqParam = url.searchParams.get('afterSeq');
    const parsedAfter = afterSeqParam ? Number.parseInt(afterSeqParam, 10) : Number.NaN;
    const afterSeq = Number.isFinite(parsedAfter) ? parsedAfter : undefined;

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
    const corsHeaders: Record<string, string> = {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'content-type, last-event-id, authorization, x-tina-token',
    };

    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders);
      res.end();
      return;
    }

    if (req.method === 'GET' && url.pathname === '/health') {
      const payload: HttpHealthPayload = {
        ok: true,
        service: 'tina-daemon',
        pid: process.pid,
        httpUrl: this.baseUrl,
        wsUrl: this.wsUrl,
        ...(this.getHealthMeta?.() ?? {}),
      };
      res.writeHead(200, {
        ...corsHeaders,
        'content-type': 'application/json; charset=utf-8',
      });
      res.end(JSON.stringify(payload));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/rpc') {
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

    if (req.method === 'GET' && url.pathname === '/events') {
      req.socket?.setNoDelay?.(true);
      res.writeHead(200, {
        ...corsHeaders,
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      res.flushHeaders?.();
      res.write(': connected\n\n');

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

      req.on('close', () => {
        unsubscribe();
      });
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
