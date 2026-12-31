import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  JsonRpcErrorCode,
  TINA_SYSTEM_BOT_ID,
  type DaemonEventEnvelope,
  type HarnessAdapter,
  type HarnessDescriptor,
  type HarnessId,
  type HarnessRunHandle,
  type HarnessRunInput,
  type HarnessStreamEvent,
} from '@tina/core';
import { loadDaemonConfig } from '../src/config.js';
import { TinaDaemon } from '../src/server.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix = 'tina-p1-2b-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initTempGitRepo(repoDir: string): Promise<void> {
  await fs.mkdir(repoDir, { recursive: true });
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
  await fs.writeFile(path.join(repoDir, 'README.md'), '# Repo Root\n', 'utf8');
  await execFileAsync('git', ['add', '.'], { cwd: repoDir });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoDir });
}

class CwdCheckingHarnessAdapter implements HarnessAdapter {
  readonly id: HarnessId = 'mock';
  readonly displayName = 'Cwd Checking Mock';
  readonly recordedCwds: string[] = [];

  async probe(): Promise<HarnessDescriptor> {
    return {
      id: this.id,
      name: this.displayName,
      binaryPath: '/mock/bin/cwd-check',
      version: '1.0.0',
      available: true,
      capabilities: {
        nativeResume: false,
        hotModelSwitch: false,
        streaming: true,
        thinkingLevels: ['medium'],
        structuredEvents: true,
        worktreeAware: true,
      },
      models: await this.listModels(),
      scannedAt: new Date().toISOString(),
    };
  }

  supportsNativeResume(): boolean {
    return false;
  }

  async listModels() {
    return [
      {
        id: 'mock-cwd',
        displayName: 'Mock CWD',
        harnessId: this.id,
        supportsThinking: false,
      },
    ];
  }

  async run(input: HarnessRunInput): Promise<HarnessRunHandle> {
    // Verify cwd actually exists on disk (would throw ENOENT on real spawn if deleted!)
    await fs.access(input.cwd);
    this.recordedCwds.push(input.cwd);
    const events = (async function* (): AsyncGenerator<HarnessStreamEvent> {
      yield { type: 'turn_started' };
      yield { type: 'text_delta', text: `ok in ${input.cwd}` };
      yield { type: 'turn_completed', finalText: `ok in ${input.cwd}` };
    })();
    return { events, abort: async () => undefined };
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

describe('P1 #15, #16, #17 backend fixes', () => {
  it('P1 #15: cancelling the last pending approval restores needs_you Item back to in_progress, writes item_events, and broadcasts events', async () => {
    const dir = await makeTempDir();
    const daemon = new TinaDaemon(loadDaemonConfig({ TINA_DATA_DIR: dir, TINA_HTTP_PORT: '0' }));
    const received: DaemonEventEnvelope[] = [];
    const unsub = daemon.services.eventBus.subscribe((env) => received.push(env));

    try {
      const item = daemon.services.controlPlane.createItem({
        title: 'Needs approval item',
        status: 'in_progress',
      });

      const a1 = daemon.services.controlPlane.createApproval({
        itemId: item.id,
        title: 'Approval One',
        prompt: 'First decision',
        options: [{ id: 'ok', label: 'OK' }],
      });
      const a2 = daemon.services.controlPlane.createApproval({
        itemId: item.id,
        title: 'Approval Two',
        prompt: 'Second decision',
        options: [{ id: 'ok', label: 'OK' }],
      });

      expect(daemon.services.store.getItem(item.id)?.status).toBe('needs_you');
      received.length = 0;

      // Cancel first approval -> one pending remains -> Item stays needs_you
      const res1 = await daemon.router.dispatch({
        jsonrpc: '2.0',
        id: 'cancel-1',
        method: 'approvals.cancel',
        params: { approvalId: a1.approval.id, reason: 'superseded' },
      });
      expect('result' in res1).toBe(true);
      expect(daemon.services.store.getItem(item.id)?.status).toBe('needs_you');

      received.length = 0;

      // Cancel second (last) pending approval -> Item automatically recovers to in_progress
      const res2 = await daemon.router.dispatch({
        jsonrpc: '2.0',
        id: 'cancel-2',
        method: 'approvals.cancel',
        params: { approvalId: a2.approval.id, reason: 'no longer needed' },
      });
      expect('result' in res2).toBe(true);
      if ('result' in res2) {
        const result = res2.result as { approval: { status: string }; item?: { status: string } };
        expect(result.approval.status).toBe('cancelled');
        expect(result.item?.status).toBe('in_progress');
      }

      const refreshedItem = daemon.services.store.getItem(item.id);
      expect(refreshedItem?.status).toBe('in_progress');

      const events = daemon.services.store.listItemEvents(item.id);
      expect(events.some((e) => e.content.includes('恢复为进行中'))).toBe(true);

      const eventTypes = received.map((e) => e.event.type);
      expect(eventTypes).toContain('approval.cancelled');
      expect(eventTypes).toContain('approval.updated');
      expect(eventTypes).toContain('item.updated');
      expect(eventTypes).toContain('item.event_created');
    } finally {
      unsub();
      await daemon.stop();
    }
  });

  it('P1 #16: preview.readFile resolves relative paths via session worktree/project root, enforces whitelist/symlink safety, and rejects unanchored relative paths', async () => {
    const rootDir = await makeTempDir();
    const dataDir = path.join(rootDir, 'data');
    const projectDir = path.join(rootDir, 'project-a');
    const worktreeDir = path.join(rootDir, 'worktree-a');
    const outsideDir = path.join(rootDir, 'outside');

    await fs.mkdir(path.join(projectDir, 'src'), { recursive: true });
    await fs.mkdir(path.join(worktreeDir, 'src'), { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });

    await fs.writeFile(path.join(projectDir, 'src', 'index.ts'), 'export const from = "project";\n', 'utf8');
    await fs.writeFile(path.join(worktreeDir, 'src', 'index.ts'), 'export const from = "worktree";\n', 'utf8');
    await fs.writeFile(path.join(outsideDir, 'secret.txt'), 'top-secret\n', 'utf8');
    await fs.symlink(
      path.join(outsideDir, 'secret.txt'),
      path.join(worktreeDir, 'src', 'escape-link.txt'),
    );

    const daemon = new TinaDaemon(loadDaemonConfig({ TINA_DATA_DIR: dataDir, TINA_HTTP_PORT: '0' }));
    try {
      const project = daemon.services.store.createProject({
        name: 'Project A',
        rootPath: projectDir,
      });

      const worktreeSession = daemon.services.store.createSession({
        botId: TINA_SYSTEM_BOT_ID,
        projectId: project.id,
        kind: 'bot_main',
        title: 'Worktree Session',
        harnessId: 'mock',
        modelId: 'mock-fast',
        worktreePath: worktreeDir,
      });

      const projectOnlySession = daemon.services.store.createSession({
        botId: TINA_SYSTEM_BOT_ID,
        projectId: project.id,
        kind: 'bot_main',
        title: 'Project Session',
        harnessId: 'mock',
        modelId: 'mock-fast',
      });

      const unboundSession = daemon.services.store.createSession({
        botId: TINA_SYSTEM_BOT_ID,
        kind: 'bot_main',
        title: 'Unbound Session',
        harnessId: 'mock',
        modelId: 'mock-fast',
      });

      // 1. Relative path with worktree session resolves into worktreeDir (NOT daemon cwd)
      const wtRes = await daemon.router.dispatch({
        jsonrpc: '2.0',
        id: 'prev-1',
        method: 'preview.readFile',
        params: { path: 'src/index.ts', sessionId: worktreeSession.id },
      });
      expect('result' in wtRes).toBe(true);
      if ('result' in wtRes) {
        const file = wtRes.result as { content: string };
        expect(file.content).toContain('from = "worktree"');
      }

      // 2. Relative path with project-only session resolves into projectDir
      const projRes = await daemon.router.dispatch({
        jsonrpc: '2.0',
        id: 'prev-2',
        method: 'preview.readFile',
        params: { path: 'src/index.ts', sessionId: projectOnlySession.id },
      });
      expect('result' in projRes).toBe(true);
      if ('result' in projRes) {
        const file = projRes.result as { content: string };
        expect(file.content).toContain('from = "project"');
      }

      // 3. Path traversal escape via relative path is blocked
      const traversalRes = await daemon.router.dispatch({
        jsonrpc: '2.0',
        id: 'prev-3',
        method: 'preview.readFile',
        params: { path: '../outside/secret.txt', sessionId: worktreeSession.id },
      });
      expect('error' in traversalRes).toBe(true);
      if ('error' in traversalRes) {
        expect(traversalRes.error.code).toBe(JsonRpcErrorCode.FORBIDDEN);
      }

      // 4. Symlink escape inside worktree is blocked
      const symlinkRes = await daemon.router.dispatch({
        jsonrpc: '2.0',
        id: 'prev-4',
        method: 'preview.readFile',
        params: { path: 'src/escape-link.txt', sessionId: worktreeSession.id },
      });
      expect('error' in symlinkRes).toBe(true);
      if ('error' in symlinkRes) {
        expect(symlinkRes.error.code).toBe(JsonRpcErrorCode.FORBIDDEN);
      }

      // 5. Relative path with no baseDir and no session project/worktree MUST error (never resolve to daemon cwd!)
      const unanchoredRes = await daemon.router.dispatch({
        jsonrpc: '2.0',
        id: 'prev-5',
        method: 'preview.readFile',
        params: { path: 'package.json', sessionId: unboundSession.id },
      });
      expect('error' in unanchoredRes).toBe(true);
      if ('error' in unanchoredRes) {
        expect(unanchoredRes.error.code).toBe(JsonRpcErrorCode.INVALID_PARAMS);
      }
    } finally {
      await daemon.stop();
    }
  });

  it('P1 #17: worktrees.cleanup clears sessions & workers worktreePath/branchName, emits session.updated, and subsequent turns do not ENOENT', async () => {
    const rootDir = await makeTempDir();
    const dataDir = path.join(rootDir, 'data');
    const repoDir = path.join(rootDir, 'repo');
    await initTempGitRepo(repoDir);

    const adapter = new CwdCheckingHarnessAdapter();
    const daemon = new TinaDaemon(
      loadDaemonConfig({ TINA_DATA_DIR: dataDir, TINA_HTTP_PORT: '0' }),
      { harnesses: new Map<HarnessId, HarnessAdapter>([['mock', adapter]]) },
    );

    const updatedSessions: Array<{ id: string; worktreePath: string | null; branchName: string | null }> = [];
    const unsub = daemon.services.eventBus.subscribe((env) => {
      if (env.event.type === 'session.updated') {
        updatedSessions.push({
          id: env.event.session.id,
          worktreePath: env.event.session.worktreePath,
          branchName: env.event.session.branchName,
        });
      }
    });

    try {
      const project = daemon.services.store.createProject({
        name: 'Cleanup Repo',
        rootPath: repoDir,
      });
      const item = daemon.services.controlPlane.createItem({
        title: 'Worktree Cleanup Item',
        projectId: project.id,
      });
      const session = daemon.services.store.createSession({
        botId: TINA_SYSTEM_BOT_ID,
        projectId: project.id,
        itemId: item.id,
        kind: 'item_primary',
        title: 'Worktree Session',
        harnessId: 'mock',
        modelId: 'mock-cwd',
      });

      const createdWt = await daemon.services.controlPlane.createWorktree({
        projectId: project.id,
        itemId: item.id,
        sessionId: session.id,
        slug: 'cleanup-check',
      });

      // Run a turn in the worktree so a worker row also references the worktreePath
      await daemon.services.controlPlane.sendMessage({
        sessionId: session.id,
        prompt: 'first turn inside worktree',
      });
      expect(adapter.recordedCwds[0]).toBe(createdWt.worktree.worktreePath);

      const workersBefore = daemon.services.store.listWorkers({ sessionId: session.id });
      expect(workersBefore[0]?.worktreePath).toBe(createdWt.worktree.worktreePath);
      expect(workersBefore[0]?.branchName).toBe(createdWt.worktree.branchName);

      updatedSessions.length = 0;

      // Cleanup worktree
      const cleanup = await daemon.services.controlPlane.cleanupWorktree({
        sessionId: session.id,
        forceDeleteBranch: true,
      });
      expect(cleanup.removedWorktree).toBe(true);

      // Session and worker rows must have worktreePath=null and branchName=null
      const refreshedSession = daemon.services.store.getSession(session.id);
      expect(refreshedSession?.worktreePath).toBeNull();
      expect(refreshedSession?.branchName).toBeNull();

      const workersAfter = daemon.services.store.listWorkers({ sessionId: session.id });
      expect(workersAfter[0]?.worktreePath).toBeNull();
      expect(workersAfter[0]?.branchName).toBeNull();

      // session.updated event broadcast with cleared fields
      expect(
        updatedSessions.some(
          (s) => s.id === session.id && s.worktreePath === null && s.branchName === null,
        ),
      ).toBe(true);

      // Continuing to chat on this session MUST succeed without ENOENT (falls back to project rootPath)
      const followUp = await daemon.services.controlPlane.sendMessage({
        sessionId: session.id,
        prompt: 'follow-up after worktree cleanup',
      });
      expect(followUp.turn?.aborted).toBe(false);
      expect(adapter.recordedCwds[1]).toBe(repoDir);
    } finally {
      unsub();
      await daemon.stop();
    }
  });
});
