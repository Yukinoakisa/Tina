import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { createRpcError, JsonRpcErrorCode } from '@tina/core';
import type { RpcRouter } from '../rpc/router.js';

/**
 * Local Unix Domain Socket JSON-RPC transport (NDJSON framed).
 * Primary low-latency IPC channel between Electron main process and Daemon.
 */
export class UnixSocketTransport {
  private server: net.Server | null = null;

  constructor(
    private readonly socketPath: string,
    private readonly router: RpcRouter,
  ) {}

  async start(): Promise<void> {
    await fs.mkdir(path.dirname(this.socketPath), { recursive: true });
    await fs.rm(this.socketPath, { force: true });

    const server = net.createServer((socket) => {
      let buffer = '';
      socket.setEncoding('utf8');

      socket.on('data', (chunk: string) => {
        buffer += chunk;
        let newlineIdx = buffer.indexOf('\n');
        while (newlineIdx !== -1) {
          const line = buffer.slice(0, newlineIdx).trim();
          buffer = buffer.slice(newlineIdx + 1);
          if (line.length > 0) {
            void this.handleLine(socket, line);
          }
          newlineIdx = buffer.indexOf('\n');
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.socketPath, () => {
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
    await fs.rm(this.socketPath, { force: true });
  }

  private async handleLine(socket: net.Socket, line: string): Promise<void> {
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

    const response = await this.router.dispatch(parsed);
    if (!socket.destroyed) {
      socket.write(`${JSON.stringify(response)}\n`);
    }
  }
}
