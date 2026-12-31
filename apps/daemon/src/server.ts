import type { DaemonConfig } from './config.js';
import { RpcRouter } from './rpc/router.js';
import {
  createServiceContainer,
  type DaemonServiceContainer,
} from './services/registry.js';
import { HttpTransport } from './transport/http-server.js';
import { UnixSocketTransport } from './transport/unix-socket.js';

export const DAEMON_VERSION = '0.1.0';

export class TinaDaemon {
  readonly services: DaemonServiceContainer;
  readonly router: RpcRouter;
  readonly unixTransport: UnixSocketTransport;
  readonly httpTransport: HttpTransport;

  constructor(private readonly config: DaemonConfig) {
    this.services = createServiceContainer(config);
    this.router = new RpcRouter();
    this.registerCoreHandlers();

    this.unixTransport = new UnixSocketTransport(config.socketPath, this.router);
    this.httpTransport = new HttpTransport(
      config.httpHost,
      config.httpPort,
      this.router,
      this.services.eventBus,
    );
  }

  private registerCoreHandlers(): void {
    this.router
      .register('daemon.ping', () => ({
        ok: true,
        timestamp: new Date().toISOString(),
      }))
      .register('daemon.info', () => ({
        name: '@tina/daemon',
        version: DAEMON_VERSION,
        pid: process.pid,
        startedAt: this.services.startedAt,
        socketPath: this.config.socketPath,
        httpUrl: this.httpTransport.baseUrl,
        dbPath: this.config.dbPath,
      }));
  }

  async start(): Promise<void> {
    await this.unixTransport.start();
    await this.httpTransport.start();
  }

  async stop(): Promise<void> {
    await Promise.all([this.unixTransport.stop(), this.httpTransport.stop()]);
  }
}
