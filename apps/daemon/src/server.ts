import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TinaError } from '@tina/core';
import type { DaemonConfig } from './config.js';
import { RpcRouter } from './rpc/router.js';
import {
  getGitRepoRoot,
  readPreviewDiff,
  readPreviewFile,
  resolveRealPathSafe,
  type PreviewAccessPolicy,
} from './services/preview.js';
import {
  createServiceContainer,
  type DaemonServiceContainer,
  type ServiceContainerOptions,
} from './services/registry.js';
import { redactChannelSecrets } from './storage/sqlite-store.js';
import { HttpTransport } from './transport/http-server.js';
import { UnixSocketTransport } from './transport/unix-socket.js';

export const DAEMON_VERSION = '0.1.0';

export class TinaDaemon {
  readonly services: DaemonServiceContainer;
  readonly router: RpcRouter;
  readonly unixTransport: UnixSocketTransport;
  readonly httpTransport: HttpTransport;
  private stopPromise: Promise<void> | null = null;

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
      config.authToken,
      () => ({
        version: DAEMON_VERSION,
        instanceId: this.services.instanceId,
        startedAt: this.services.startedAt,
      }),
      (channelId, headers, rawBody) =>
        this.services.ingress.handleWebhook(channelId, headers, rawBody),
    );
    this.services.controlPlane.setHttpUrlProvider(() => this.httpTransport.baseUrl);
  }

  get authToken(): string {
    return this.config.authToken;
  }

  private async buildPreviewAccessPolicy(
    sessionId?: string,
  ): Promise<PreviewAccessPolicy> {
    const { store, transcripts, controlPlane } = this.services;
    const allowedRoots = new Set<string>([
      path.join(os.tmpdir(), 'tina-attachments'),
      this.config.worktreesDir,
    ]);
    const allowedFiles = new Set<string>();

    // Allow current Daemon workspace / Git repository root (excluding overly broad system/home/tmp roots)
    const isSafeWorkspaceRoot = async (candidate: string): Promise<boolean> => {
      const real = await resolveRealPathSafe(candidate);
      const parsed = path.parse(real);
      if (real === parsed.root) return false;
      const realHome = await resolveRealPathSafe(os.homedir());
      if (real === realHome) return false;
      const realTmp = await resolveRealPathSafe(os.tmpdir());
      if (real === realTmp) return false;
      return true;
    };

    const daemonCwd = process.cwd();
    if (await isSafeWorkspaceRoot(daemonCwd)) {
      allowedRoots.add(daemonCwd);
    }
    const repoRoot = await getGitRepoRoot(daemonCwd);
    if (repoRoot && (await isSafeWorkspaceRoot(repoRoot))) {
      allowedRoots.add(repoRoot);
    }

    for (const project of store.listProjects()) {
      if (project.rootPath) allowedRoots.add(project.rootPath);
    }
    for (const session of store.listSessions({ includeArchived: true })) {
      if (session.worktreePath) allowedRoots.add(session.worktreePath);
      if (session.repoPath) allowedRoots.add(session.repoPath);
    }
    for (const worker of store.listWorkers()) {
      if (worker.worktreePath) allowedRoots.add(worker.worktreePath);
      if (worker.repoPath) allowedRoots.add(worker.repoPath);
    }

    for (const attPath of store.listItemEventAttachmentPaths()) {
      allowedFiles.add(attPath);
    }

    if (sessionId) {
      const events = await transcripts.readRawEvents(sessionId);
      for (const entry of events) {
        if (entry.type === 'turn_user' && entry.attachments) {
          for (const att of entry.attachments) {
            if (att.path) allowedFiles.add(att.path);
          }
        }
      }
      const queued = controlPlane.listQueuedMessages(sessionId);
      for (const item of queued.queue) {
        if (item.attachments) {
          for (const att of item.attachments) {
            if (att.path) allowedFiles.add(att.path);
          }
        }
      }
    }

    const forbiddenRoots = [
      path.dirname(this.config.dbPath),
      path.dirname(this.config.runtimeInfoPath),
      this.config.transcriptsDir,
      this.config.memoryDir,
    ];

    return {
      allowedRoots: Array.from(allowedRoots),
      allowedFiles: Array.from(allowedFiles),
      forbiddenRoots,
      forbiddenDirectDirs: [this.config.dataDir],
    };
  }

  private registerHandlers(): void {
    const { store, transcripts, memory, eventBus, controlPlane, cronEngine, ingress } =
      this.services;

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
        instanceId: this.services.instanceId,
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
      .register('bots.create', (params) => {
        const bot = store.createBot(params);
        eventBus.publish({ type: 'bot.created', bot }, { botId: bot.id });
        return { bot };
      })
      .register('bots.update', (params) => {
        const bot = store.updateBot(params);
        eventBus.publish({ type: 'bot.updated', bot }, { botId: bot.id });
        return { bot };
      })
      .register('bots.delete', async (params) => ({
        deleted: await controlPlane.deleteBot(params.botId),
      }))
      .register('bots.hop', (params) => controlPlane.hopBot(params))

      // Items
      .register('items.list', (params) => ({ items: store.listItems(params) }))
      .register('items.get', (params) => {
        const item = store.getItem(params.itemId);
        if (!item) throw new TinaError('NOT_FOUND', `Item not found: ${params.itemId}`);
        const approvals = store.listApprovals({ itemId: item.id });
        return { item, approvals };
      })
      .register('items.events', (params) => controlPlane.getItemEvents(params.itemId))
      .register('items.addEvent', (params) => ({
        event: controlPlane.addItemEvent(params),
      }))
      .register('items.comment', (params) => controlPlane.commentOnItem(params))
      .register('items.create', (params) => ({
        item: controlPlane.createItem(params),
      }))
      .register('items.update', async (params) => ({
        item: await controlPlane.updateItem(params),
      }))
      .register('items.delete', (params) => {
        const deleted = store.deleteItem(params.itemId);
        if (deleted) {
          eventBus.publish(
            { type: 'item.deleted', itemId: params.itemId },
            { itemId: params.itemId },
          );
        }
        return { deleted };
      })
      .register('items.close', (params) => controlPlane.closeItem(params))

      // Sessions & Workers
      .register('sessions.create', async (params) => ({
        session: await controlPlane.createSession(params),
      }))
      .register('sessions.update', async (params) => {
        if ('title' in params && params.title !== undefined) {
          if (typeof params.title !== 'string' || params.title.trim().length === 0) {
            throw new TinaError('VALIDATION_ERROR', 'Session title cannot be empty');
          }
        }
        if (params.harnessId) {
          await controlPlane.assertHarnessAvailable(params.harnessId);
        }
        const session = store.updateSession({
          ...params,
          ...(typeof params.title === 'string' ? { title: params.title.trim() } : {}),
        });
        eventBus.publish(
          { type: 'session.updated', session },
          {
            sessionId: session.id,
            itemId: session.itemId ?? undefined,
            botId: session.botId,
          },
        );
        return { session };
      })
      .register('sessions.delete', async (params) => ({
        deleted: await controlPlane.deleteSession(params.sessionId),
      }))
      .register('sessions.send', (params) => controlPlane.sendMessage(params))
      .register('turns.send', (params) => controlPlane.sendMessage(params))
      .register('sessions.queueList', (params) =>
        controlPlane.listQueuedMessages(params.sessionId),
      )
      .register('turns.queueList', (params) =>
        controlPlane.listQueuedMessages(params.sessionId),
      )
      .register('sessions.queueRemove', (params) =>
        controlPlane.removeQueuedMessage(params.sessionId, params.queueId),
      )
      .register('turns.queueRemove', (params) =>
        controlPlane.removeQueuedMessage(params.sessionId, params.queueId),
      )
      .register('sessions.queueInterruptNow', (params) =>
        controlPlane.interruptNowQueuedMessage(params.sessionId, params.queueId),
      )
      .register('turns.queueInterruptNow', (params) =>
        controlPlane.interruptNowQueuedMessage(params.sessionId, params.queueId),
      )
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
      .register('turns.cancel', (params) =>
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
      .register('approvals.cancel', (params) =>
        controlPlane.cancelApproval(params.approvalId, params.reason),
      )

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

      // Channels, Filter Rules, Cron Jobs, Ingress, Usage
      .register('channels.list', () => ({
        channels: store.listChannels().map(redactChannelSecrets),
      }))
      .register('channels.get', (params) => {
        const channel = store.getChannel(params.channelId);
        if (!channel) {
          throw new TinaError('NOT_FOUND', `Channel not found: ${params.channelId}`);
        }
        return { channel: redactChannelSecrets(channel) };
      })
      .register('channels.create', async (params) => {
        const channel = store.createChannel(params);
        await ingress.syncChannels();
        return { channel: redactChannelSecrets(store.getChannel(channel.id) ?? channel) };
      })
      .register('channels.update', async (params) => {
        const channel = store.updateChannel(params);
        await ingress.syncChannels();
        return { channel: redactChannelSecrets(store.getChannel(channel.id) ?? channel) };
      })
      .register('channels.delete', async (params) => {
        const deleted = store.deleteChannel(params.channelId);
        await ingress.syncChannels();
        return { deleted };
      })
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
      .register('cronJobs.create', (params) => {
        cronEngine.validateSchedule(params.scheduleExpr, params.timezone ?? 'UTC');
        const created = store.createCronJob(params);
        const synced = cronEngine.syncJob(created.id) ?? created;
        return { job: synced };
      })
      .register('cronJobs.update', (params) => {
        const existing = store.getCronJob(params.cronJobId);
        if (!existing) {
          throw new TinaError('NOT_FOUND', `Cron job not found: ${params.cronJobId}`);
        }
        cronEngine.validateSchedule(
          params.scheduleExpr ?? existing.scheduleExpr,
          params.timezone ?? existing.timezone,
        );
        const updated = store.updateCronJob(params);
        const synced = cronEngine.syncJob(updated.id) ?? updated;
        return { job: synced };
      })
      .register('cronJobs.delete', async (params) => {
        await cronEngine.removeJob(params.cronJobId);
        return { deleted: store.deleteCronJob(params.cronJobId) };
      })
      .register('cronJobs.trigger', (params) =>
        cronEngine.triggerJob(params.cronJobId, { manual: true }),
      )
      .register('ingress.stats', (params) => ({
        stats: ingress.getStats(params?.channelId),
      }))
      .register('ingress.simulate', (params) => ingress.simulate(params))
      .register('ingress.recent', (params) => ({
        results: ingress.listRecentTriage(params),
      }))
      .register('usage.summary', (params) => store.getUsageSummary(params))
      .register('settings.get', () => ({ settings: store.getGlobalSettings() }))
      .register('settings.update', (params) => ({
        settings: store.updateGlobalSettings(params),
      }))

      // Preview Split Pane (safe read-only file & diff readers)
      .register('preview.readFile', async (params) => {
        const isAbsolutePath = path.isAbsolute(params.path);
        let effectiveBaseDir = isAbsolutePath ? undefined : params.baseDir;
        if (!isAbsolutePath && !effectiveBaseDir && params.sessionId) {
          const session = store.getSession(params.sessionId);
          if (session) {
            const directProject = session.projectId
              ? store.getProject(session.projectId)
              : null;
            const itemProject =
              !directProject && session.itemId
                ? (() => {
                    const item = store.getItem(session.itemId);
                    return item?.projectId ? store.getProject(item.projectId) : null;
                  })()
                : null;
            const project = directProject ?? itemProject;
            effectiveBaseDir =
              session.worktreePath ?? session.repoPath ?? project?.rootPath ?? undefined;
          }
        }
        if (!isAbsolutePath && !effectiveBaseDir) {
          throw new TinaError(
            'VALIDATION_ERROR',
            `Relative preview path requires a valid session or project baseDir: ${params.path}`,
          );
        }
        const policy = await this.buildPreviewAccessPolicy(params.sessionId);
        return readPreviewFile({
          path: params.path,
          baseDir: effectiveBaseDir,
          maxBytes: params.maxBytes,
          policy,
        });
      })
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
    this.services.cronEngine.start();
    await this.services.ingress.start();

    const runtimeDir = path.dirname(this.config.runtimeInfoPath);
    await fs.mkdir(runtimeDir, { recursive: true, mode: 0o700 });
    const tmpRuntimePath = `${this.config.runtimeInfoPath}.tmp.${process.pid}`;
    await fs.writeFile(
      tmpRuntimePath,
      JSON.stringify(
        {
          name: '@tina/daemon',
          version: DAEMON_VERSION,
          pid: process.pid,
          instanceId: this.services.instanceId,
          startedAt: this.services.startedAt,
          httpUrl: this.httpTransport.baseUrl,
          wsUrl: this.httpTransport.wsUrl,
          socketPath: this.config.socketPath,
          dataDir: this.config.dataDir,
          authToken: this.config.authToken,
        },
        null,
        2,
      ),
      { encoding: 'utf8', mode: 0o600 },
    );
    if (process.platform !== 'win32') {
      await fs.chmod(tmpRuntimePath, 0o600).catch(() => undefined);
    }
    await fs.rename(tmpRuntimePath, this.config.runtimeInfoPath);
    if (process.platform !== 'win32') {
      await fs.chmod(this.config.runtimeInfoPath, 0o600).catch(() => undefined);
    }
  }

  async stop(options?: { timeoutMs?: number }): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise;
    }

    const stepTimeoutMs = Math.max(500, options?.timeoutMs ?? 4000);
    const runBounded = async (task: Promise<unknown>): Promise<void> => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        await Promise.race([
          task.catch(() => undefined),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, stepTimeoutMs);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    this.stopPromise = (async () => {
      // 1. Stop scheduled jobs & external ingress first so no new work arrives.
      this.services.cronEngine.stop();
      await runBounded(this.services.ingress.stop());

      // 2. Atomically abort all active session runs, silent Tina item wakes, and child process trees.
      await runBounded(this.services.controlPlane.dispose());

      // 3. Force-close HTTP/WS/SSE and Unix socket transports without hanging on keep-alive connections.
      await runBounded(
        Promise.allSettled([this.unixTransport.stop(), this.httpTransport.stop()]),
      );

      // 4. Clean runtime metadata and close SQLite last.
      await fs.rm(this.config.runtimeInfoPath, { force: true }).catch(() => undefined);
      this.services.store.close();
    })();

    return this.stopPromise;
  }
}
