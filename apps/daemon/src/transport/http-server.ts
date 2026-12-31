import http from 'node:http';
import { createRpcError, JsonRpcErrorCode } from '@tina/core';
import type { RpcRouter } from '../rpc/router.js';
import type { DaemonEventBus } from '../services/registry.js';

/**
 * Local HTTP JSON-RPC + SSE event stream transport (ready for WebSocket &
 * future remote Relay upgrades).
 *
 * Endpoints:
 * - GET  /health               Health check
 * - POST /rpc                  JSON-RPC 2.0 invocation
 * - GET  /events               Server-Sent Events real-time stream
 * - POST /webhooks/:channelId  Inbound generic webhook ingress (M2)
 */
export class HttpTransport {
  private server: http.Server | null = null;

  constructor(
    private readonly host: string,
    private readonly port: number,
    private readonly router: RpcRouter,
    private readonly eventBus: DaemonEventBus,
  ) {}

  get baseUrl(): string {
    return `http://${this.host}:${this.port}`;
  }

  async start(): Promise<void> {
    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.port, this.host, () => {
        server.off('error', reject);
        resolve();
      });
    });

    this.server = server;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const active = this.server;
    this.server = null;
    await new Promise<void>((resolve) => {
      active.close(() => resolve());
    });
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const url = new URL(req.url ?? '/', this.baseUrl);

    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, service: 'tina-daemon' }));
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
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(err));
        return;
      }

      const rpcResponse = await this.router.dispatch(parsed);
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(rpcResponse));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
      });

      const lastEventIdHeader = req.headers['last-event-id'];
      const parsedLastId =
        typeof lastEventIdHeader === 'string'
          ? Number.parseInt(lastEventIdHeader, 10)
          : Number.NaN;
      const afterSeq = Number.isFinite(parsedLastId) ? parsedLastId : undefined;

      const unsubscribe = this.eventBus.subscribe((envelope) => {
        res.write(`id: ${envelope.seq}\n`);
        res.write(`event: ${envelope.event.type}\n`);
        res.write(`data: ${JSON.stringify(envelope)}\n\n`);
      }, afterSeq);

      req.on('close', () => {
        unsubscribe();
      });
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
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
