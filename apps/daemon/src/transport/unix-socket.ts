import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { createRpcError, createRpcSuccess, JsonRpcErrorCode } from '@tina/core';
import type { RpcRouter } from '../rpc/router.js';
import type { DaemonEventBus } from '../services/registry.js';

/**
 * Local Unix Domain Socket JSON-RPC transport (NDJSON framed).
 * Supports both request/response RPC and `events.subscribe` streaming pushes.
 */
export class UnixSocketTransport {
  private server: net.Server | null = null;
  private readonly activeSockets = new Map<net.Socket, () => void>();

  constructor(
    private readonly socketPath: string,
    private readonly router: RpcRouter,
    private readonly eventBus: DaemonEventBus,
  ) {}

  async start(): Promise<void> {
    await fs.mkdir(path.dirname(this.socketPath), { recursive: true, mode: 0o700 });
    await fs.rm(this.socketPath, { force: true });

    const server = net.createServer((socket) => {
      let buffer = '';
      let unsubscribe: (() => void) | null = null;
      const cleanup = (): void => {
        this.activeSockets.delete(socket);
        unsubscribe?.();
        unsubscribe = null;
      };
      this.activeSockets.set(socket, cleanup);
      socket.setEncoding('utf8');

      socket.on('data', (chunk: string) => {
        buffer += chunk;
        let newlineIdx = buffer.indexOf('\n');
        while (newlineIdx !== -1) {
          const line = buffer.slice(0, newlineIdx).trim();
          buffer = buffer.slice(newlineIdx + 1);
          if (line.length > 0) {
            void this.handleLine(socket, line, (fn) => {
              unsubscribe?.();
              unsubscribe = fn;
            });
          }
          newlineIdx = buffer.indexOf('\n');
        }
      });

      socket.once('close', cleanup);
      socket.once('error', cleanup);
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.socketPath, () => {
        server.off('error', reject);
        resolve();
      });
    });

    if (process.platform !== 'win32') {
      await fs.chmod(this.socketPath, 0o600).catch(() => undefined);
    }

    this.server = server;
  }

  async stop(): Promise<void> {
    for (const [socket, cleanup] of Array.from(this.activeSockets.entries())) {
      try {
        cleanup();
      } catch {
        // Ignore cleanup errors.
      }
      try {
        socket.destroy();
      } catch {
        // Ignore socket destroy errors.
      }
    }
    this.activeSockets.clear();

    if (!this.server) return;
    const active = this.server;
    this.server = null;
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
    await fs.rm(this.socketPath, { force: true });
  }

  private async handleLine(
    socket: net.Socket,
    line: string,
    setUnsubscribe: (fn: () => void) => void,
  ): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      const err = createRpcError(
        null,
        JsonRpcErrorCode.PARSE_ERROR,
        'Invalid JSON payload',
      );
      socket.write(`${JSON.stringify(err)}\n`);
      return;
    }

    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      (parsed as Record<string, unknown>)['method'] === 'events.subscribe'
    ) {
      const req = parsed as { id?: string | number | null; params?: { afterSeq?: number } };
      const unsub = this.eventBus.subscribe((envelope) => {
        if (!socket.destroyed) {
          socket.write(`${JSON.stringify({ kind: 'event', envelope })}\n`);
        }
      }, req.params?.afterSeq);
      setUnsubscribe(unsub);
      if (!socket.destroyed) {
        socket.write(`${JSON.stringify(createRpcSuccess(req.id ?? null, { subscribed: true }))}\n`);
      }
      return;
    }

    const response = await this.router.dispatch(parsed);
    if (!socket.destroyed) {
      socket.write(`${JSON.stringify(response)}\n`);
    }
  }
}
