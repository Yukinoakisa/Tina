import fs from 'node:fs/promises';
import path from 'node:path';
import { TinaError } from '@tina/core';
import type { DaemonConfig } from './config.js';
import { RpcRouter } from './rpc/router.js';
import { readPreviewDiff, readPreviewFile } from './services/preview.js';
import {
  createServiceContainer,
  type DaemonServiceContainer,
  type ServiceContainerOptions,
} from './services/registry.js';
import { HttpTransport } from './transport/http-server.js';
import { UnixSocketTransport } from './transport/unix-socket.js';

export const DAEMON_VERSION = '0.1.0';

export class TinaDaemon {
  readonly services: DaemonServiceContainer;
  readonly router: RpcRouter;
  readonly unixTransport: UnixSocketTransport;
  readonly httpTransport: HttpTransport;

  constructor(
    private readonly config: DaemonConfig,
    options?: ServiceContainerOptions,
  ) {
    this.services = createServiceContainer(config, options);
    this.router = new RpcRouter();
    this.registerHandlers();

    this.unixTransport = new UnixSocketTransport(
      config.socketPath,
      this.router,
      this.services.eventBus,
    );
    this.httpTransport = new HttpTransport(
      config.httpHost,
      config.httpPort,
      this.router,
      this.services.eventBus,
      () => ({
        version: DAEMON_VERSION,
        socketPath: this.config.socketPath,
        startedAt: this.services.startedAt,
      }),
    );
  }

  private registerHandlers(): void {
    const { store, transcripts, memory, eventBus, controlPlane } = this.services;

    this.router
      // Daemon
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
        wsUrl: this.httpTransport.wsUrl,
        dbPath: this.config.dbPath,
      }))

      // Projects
      .register('projects.list', () => ({ projects: store.listProjects() }))
      .register('projects.get', (params) => {
        const project = store.getProject(params.projectId);
        if (!project) {
          throw new TinaError('NOT_FOUND', `Project not found: ${params.projectId}`);
        }
        return { project };
      })
      .register('projects.create', (params) => ({
        project: store.createProject(params),
      }))
      .register('projects.update', (params) => ({
        project: store.updateProject(params),
      }))
      .register('projects.delete', (params) => ({
        deleted: store.deleteProject(params.projectId),
      }))

      // Bots
      .register('bots.list', () => ({ bots: store.listBots() }))
      .register('bots.get', (params) => {
        const bot = store.getBot(params.botId);
        if (!bot) throw new TinaError('NOT_FOUND', `Bot not found: ${params.botId}`);
        return { bot };
      })
      .register('bots.create', (params) => ({ bot: store.createBot(params) }))
      .register('bots.update', (params) => ({ bot: store.updateBot(params) }))
      .register('bots.delete', (params) => ({ deleted: store.deleteBot(params.botId) }))
      .register('bots.hop', (params) => controlPlane.hopBot(params))

      // Items
      .register('items.list', (params) => ({ items: store.listItems(params) }))
      .register('items.get', (params) => {
        const item = store.getItem(params.itemId);
        if (!item) throw new TinaError('NOT_FOUND', `Item not found: ${params.itemId}`);
        const approvals = store.listApprovals({ itemId: item.id });
        return { item, approvals };
      })
      .register('items.create', (params) => {
        const item = store.createItem(params);
        eventBus.publish({ type: 'item.created', item }, { itemId: item.id });
        return { item };
      })
      .register('items.update', async (params) => {
        const before = store.getItem(params.itemId);
        const item = store.updateItem(params);
        eventBus.publish({ type: 'item.updated', item }, { itemId: item.id });
        if (before && before.status !== 'done' && item.status === 'done') {
          await controlPlane.closeItem({ itemId: item.id, status: 'done' });
        }
        return { item: store.getItem(item.id) ?? item };
      })
      .register('items.delete', (params) => ({
        deleted: store.deleteItem(params.itemId),
      }))
      .register('items.close', (params) => controlPlane.closeItem(params))

      // Sessions & Workers
      .register('sessions.create', async (params) => ({
        session: await controlPlane.createSession(params),
      }))
      .register('sessions.update', (params) => ({
        session: store.updateSession(params),
      }))
      .register('sessions.delete', (params) => ({
        deleted: store.deleteSession(params.sessionId),
      }))
      .register('sessions.send', (params) => controlPlane.sendMessage(params))
      .register('sessions.dispatch', (params) => controlPlane.dispatchSession(params))
      .register('sessions.list', (params) => ({
        sessions: store.listSessions(params),
      }))
      .register('sessions.rollover', (params) => controlPlane.rolloverSession(params))
      .register('sessions.get', (params) => {
        const session = store.getSession(params.sessionId);
        if (!session) {
          throw new TinaError('NOT_FOUND', `Session not found: ${params.sessionId}`);
        }
        return { session };
      })
      .register('sessions.history', async (params) => {
        const session = store.getSession(params.sessionId);
        if (!session) {
          throw new TinaError('NOT_FOUND', `Session not found: ${params.sessionId}`);
        }
        const activeTurns = await transcripts.readActiveTurns(params.sessionId);
        const rawEvents = params.includeRaw
          ? await transcripts.readRawEvents(params.sessionId)
          : undefined;
        return {
          sessionId: params.sessionId,
          activeTurns,
          ...(rawEvents ? { rawEvents } : {}),
        };
      })
      .register('sessions.rewind', (params) =>
        controlPlane.rewindSession(params.sessionId, params.toTurnId, params.reason),
      )
      .register('sessions.fork', (params) =>
        controlPlane.forkSession(params.sessionId, params.fromTurnId, params.title),
      )
      .register('sessions.switchModel', async (params) => ({
        session: await controlPlane.switchModel(params),
      }))
      .register('sessions.switchHarness', (params) =>
        controlPlane.switchHarness(params),
      )
      .register('sessions.stop', (params) =>
        controlPlane.stopSession(params.sessionId, params.reason),
      )
      .register('workers.list', (params) => ({ workers: store.listWorkers(params) }))
      .register('workers.stop', (params) =>
        controlPlane.stopWorker(params.workerId, params.reason),
      )
      .register('workers.complete', (params) => controlPlane.completeWorker(params))

      // Git Worktrees
      .register('worktrees.create', (params) => controlPlane.createWorktree(params))
      .register('worktrees.list', async (params) => ({
        worktrees: await controlPlane.listWorktrees(params),
      }))
      .register('worktrees.status', async (params) => ({
        status: await controlPlane.getWorktreeStatus(params),
      }))
      .register('worktrees.cleanup', async (params) => ({
        cleanup: await controlPlane.cleanupWorktree(params),
      }))

      // Approvals (Needs you)
      .register('approvals.create', (params) => controlPlane.createApproval(params))
      .register('approvals.list', (params) => ({
        approvals: store.listApprovals(params),
      }))
      .register('approvals.resolve', (params) => controlPlane.resolveApproval(params))
      .register('approvals.cancel', (params) => ({
        approval: controlPlane.cancelApproval(params.approvalId, params.reason),
      }))

      // Memory
      .register('memory.read', (params) =>
        memory.read(params.layer, {
          botSlug: params.botSlug,
          projectId: params.projectId,
          projectRoot: params.projectRoot,
        }),
      )
      .register('memory.write', (params) =>
        memory.write(params.layer, params.content, {
          botSlug: params.botSlug,
          projectId: params.projectId,
          projectRoot: params.projectRoot,
        }),
      )
      .register('memory.assemble', (params) => memory.assembleContext(params))
      .register('memory.remember', (params) => memory.remember(params))
      .register('memory.forget', (params) => memory.forget(params))

      // Harness
      .register('harness.scan', async (params) => ({
        harnesses: await controlPlane.scanHarnesses(params?.forceRescan ?? false),
      }))
      .register('harness.models', async (params) => ({
        models: await controlPlane.listHarnessModels(params?.harnessId),
      }))

      // Channels, Filter Rules, Cron Jobs, Usage
      .register('channels.list', () => ({ channels: store.listChannels() }))
      .register('channels.create', (params) => ({
        channel: store.createChannel(params),
      }))
      .register('channels.update', (params) => ({
        channel: store.updateChannel(params),
      }))
      .register('channels.delete', (params) => ({
        deleted: store.deleteChannel(params.channelId),
      }))
      .register('filterRules.list', (params) => ({
        filterRules: store.listFilterRules(params?.channelId),
      }))
      .register('filterRules.create', (params) => ({
        filterRule: store.createFilterRule(params),
      }))
      .register('filterRules.update', (params) => ({
        filterRule: store.updateFilterRule(params),
      }))
      .register('filterRules.delete', (params) => ({
        deleted: store.deleteFilterRule(params.filterRuleId),
      }))
      .register('cronJobs.list', () => ({ jobs: store.listCronJobs() }))
      .register('cronJobs.create', (params) => ({
        job: store.createCronJob(params),
      }))
      .register('cronJobs.update', (params) => ({
        job: store.updateCronJob(params),
      }))
      .register('cronJobs.delete', (params) => ({
        deleted: store.deleteCronJob(params.cronJobId),
      }))
      .register('usage.summary', (params) => store.getUsageSummary(params))

      // Preview Split Pane (safe read-only file & diff readers)
      .register('preview.readFile', (params) => readPreviewFile(params))
      .register('preview.readDiff', (params) => {
        let resolvedWorktree = params.worktreePath;
        if (!resolvedWorktree && params.sessionId) {
          const session = store.getSession(params.sessionId);
          if (!session) {
            throw new TinaError('NOT_FOUND', `Session not found: ${params.sessionId}`);
          }
          const project = session.projectId
            ? store.getProject(session.projectId)
            : null;
          resolvedWorktree = session.worktreePath ?? project?.rootPath ?? process.cwd();
        }
        return readPreviewDiff({
          worktreePath: resolvedWorktree ?? process.cwd(),
          commitSha: params.commitSha,
          filePath: params.filePath,
        });
      });
  }

  async start(): Promise<void> {
    await this.unixTransport.start();
    await this.httpTransport.start();

    await fs.mkdir(path.dirname(this.config.runtimeInfoPath), { recursive: true });
    await fs.writeFile(
      this.config.runtimeInfoPath,
      JSON.stringify(
        {
          name: '@tina/daemon',
          version: DAEMON_VERSION,
          pid: process.pid,
          startedAt: this.services.startedAt,
          httpUrl: this.httpTransport.baseUrl,
          wsUrl: this.httpTransport.wsUrl,
          socketPath: this.config.socketPath,
          dataDir: this.config.dataDir,
        },
        null,
        2,
      ),
      'utf8',
    );
  }

  async stop(): Promise<void> {
    await Promise.all([this.unixTransport.stop(), this.httpTransport.stop()]);
    await fs.rm(this.config.runtimeInfoPath, { force: true }).catch(() => undefined);
    this.services.store.close();
  }
}
