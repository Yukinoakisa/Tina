import { loadDaemonConfig } from './config.js';
import { TinaDaemon } from './server.js';

async function main(): Promise<void> {
  const config = loadDaemonConfig();
  const daemon = new TinaDaemon(config);

  await daemon.start();
  process.stdout.write(
    `[tina-daemon] listening on unix://${config.socketPath} and ${daemon.httpTransport.baseUrl}\n`,
  );

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stdout.write(`[tina-daemon] received ${signal}, shutting down...\n`);
    const hardExitTimer = setTimeout(() => {
      process.stderr.write('[tina-daemon] shutdown timed out, forcing exit\n');
      process.exit(1);
    }, 10_000);
    hardExitTimer.unref?.();
    try {
      await daemon.stop();
      clearTimeout(hardExitTimer);
      process.exit(0);
    } catch (err: unknown) {
      clearTimeout(hardExitTimer);
      const message = err instanceof Error ? err.stack ?? err.message : String(err);
      process.stderr.write(`[tina-daemon] shutdown error: ${message}\n`);
      process.exit(1);
    }
  };

  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
}

void main().catch((err: unknown) => {
  const message = err instanceof Error ? err.stack ?? err.message : String(err);
  process.stderr.write(`[tina-daemon] fatal startup error: ${message}\n`);
  process.exit(1);
});
