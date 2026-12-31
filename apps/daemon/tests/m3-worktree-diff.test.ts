import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  TINA_SYSTEM_BOT_ID,
  type DaemonEventEnvelope,
  type HarnessAdapter,
  type HarnessDescriptor,
  type HarnessId,
  type HarnessModelDescriptor,
  type HarnessRunHandle,
  type HarnessRunInput,
  type HarnessStreamEvent,
  type JsonRpcResponse,
  type PreviewDiffResult,
  type Session,
  type TurnDiffSummary,
  type WorktreeCleanupResult,
  type WorktreeInfo,
  type WorktreeStatusSummary,
} from '@tina/core';
import { loadDaemonConfig } from '../src/config.js';
import { TinaDaemon } from '../src/server.js';
import { sanitizeWorktreeSlug } from '../src/worktree/manager.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix = 'tina-m3-wt-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initTempGitRepo(repoDir: string): Promise<string> {
  await fs.mkdir(repoDir, { recursive: true });
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  await fs.writeFile(
    path.join(repoDir, 'app.ts'),
    'export const version = 1;\nexport const name = "tina";\n',
    'utf8',
  );
  await execFileAsync('git', ['add', '.'], { cwd: repoDir });
  await execFileAsync('git', ['commit', '-m', 'initial commit'], { cwd: repoDir });
  const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: repoDir });
  return stdout.trim();
}

let activeAuthToken = '';

async function rpc<R = unknown>(
  baseUrl: string,
  method: string,
  params?: unknown,
): Promise<JsonRpcResponse<R>> {
  const res = await fetch(`${baseUrl}/rpc`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${activeAuthToken}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'm3-rpc', method, params }),
  });
  return (await res.json()) as JsonRpcResponse<R>;
}

class FileEditingHarnessAdapter implements HarnessAdapter {
  readonly id: HarnessId = 'mock';
  readonly displayName = 'File Editing Mock Harness';

  constructor(
    private readonly onRun: (input: HarnessRunInput) => Promise<string>,
  ) {}

  async probe(): Promise<HarnessDescriptor> {
    return {
      id: this.id,
      name: this.displayName,
      binaryPath: '/mock/bin/edit',
      version: '1.0.0-mock',
      available: true,
      capabilities: {
        nativeResume: true,
        hotModelSwitch: true,
        streaming: true,
        thinkingLevels: ['low', 'medium', 'high'],
        structuredEvents: true,
        worktreeAware: true,
      },
      models: await this.listModels(),
      scannedAt: new Date().toISOString(),
    };
  }

  async listModels(): Promise<HarnessModelDescriptor[]> {
    return [
      {
        id: 'mock-edit',
        harnessId: this.id,
        displayName: 'Mock Edit',
        supportsThinking: true,
      },
    ];
  }

  supportsNativeResume(): boolean {
    return true;
  }

  async run(input: HarnessRunInput): Promise<HarnessRunHandle> {
    const reply = await this.onRun(input);
    const events: AsyncIterable<HarnessStreamEvent> = {
      async *[Symbol.asyncIterator]() {
        yield { type: 'turn_started', externalSessionId: `ext_${input.sessionId}` };
        yield { type: 'text_delta', text: reply };
        yield {
          type: 'usage',
          inputTokens: 120,
          outputTokens: 60,
          estimatedCostUsd: 0.001,
        };
        yield { type: 'turn_completed', finalText: reply };
      },
    };
    return {
      events,
      abort: async () => undefined,
    };
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('M3 Worktree isolation, safe cleanup, real preview.readDiff, and turn diff chips', () => {
  it('creates isolated parallel Git worktrees with tina/<itemId>-<slug>, prevents collisions, and safely preserves unmerged branches on cleanup', async () => {
    expect(sanitizeWorktreeSlug('Fix Auth / OAuth2!!')).toBe('fix-auth-oauth2');

    const rootDir = await makeTempDir();
    const dataDir = path.join(rootDir, 'data');
    const repoDir = path.join(rootDir, 'repo');
    await initTempGitRepo(repoDir);

    const cfg = loadDaemonConfig({ TINA_DATA_DIR: dataDir, TINA_HTTP_PORT: '0' });
    const daemon = new TinaDaemon(cfg);
    await daemon.start();
    activeAuthToken = daemon.authToken;

    try {
      const projRes = await rpc<{ project: { id: string } }>(
        daemon.httpTransport.baseUrl,
        'projects.create',
        { name: 'demo-repo', rootPath: repoDir, defaultBranch: 'main' },
      );
      expect('result' in projRes).toBe(true);
      const projectId = 'result' in projRes ? projRes.result.project.id : '';

      const itemRes = await rpc<{ item: { id: string } }>(
        daemon.httpTransport.baseUrl,
        'items.create',
        { title: 'Parallel Worker Feature', projectId },
      );
      const itemId = 'result' in itemRes ? itemRes.result.item.id : '';

      const botARes = await rpc<{ bot: { id: string } }>(
        daemon.httpTransport.baseUrl,
        'bots.create',
        { slug: 'worker-a', name: 'Worker A' },
      );
      const botBRes = await rpc<{ bot: { id: string } }>(
        daemon.httpTransport.baseUrl,
        'bots.create',
        { slug: 'worker-b', name: 'Worker B' },
      );
      const botAId = 'result' in botARes ? botARes.result.bot.id : '';
      const botBId = 'result' in botBRes ? botBRes.result.bot.id : '';

      const sessARes = await rpc<{ session: Session }>(
        daemon.httpTransport.baseUrl,
        'sessions.create',
        { botId: botAId, itemId, projectId, kind: 'item_primary' },
      );
      const sessBRes = await rpc<{ session: Session }>(
        daemon.httpTransport.baseUrl,
        'sessions.create',
        { botId: botBId, itemId, projectId, kind: 'item_primary' },
      );
      const sessA = 'result' in sessARes ? sessARes.result.session : null;
      const sessB = 'result' in sessBRes ? sessBRes.result.session : null;
      expect(sessA && sessB).toBeTruthy();

      // Create two worktrees with identical slug -> second auto-resolves collision with -2
      const wtARes = await rpc<{ worktree: WorktreeInfo; session: Session | null }>(
        daemon.httpTransport.baseUrl,
        'worktrees.create',
        {
          projectId,
          itemId,
          sessionId: sessA!.id,
          slug: 'Auth Feature!!',
        },
      );
      const wtBRes = await rpc<{ worktree: WorktreeInfo; session: Session | null }>(
        daemon.httpTransport.baseUrl,
        'worktrees.create',
        {
          projectId,
          itemId,
          sessionId: sessB!.id,
          slug: 'Auth Feature!!',
        },
      );

      expect('result' in wtARes && 'result' in wtBRes).toBe(true);
      const wtA = 'result' in wtARes ? wtARes.result.worktree : null;
      const wtB = 'result' in wtBRes ? wtBRes.result.worktree : null;
      expect(wtA?.branchName).toBe(`tina/${itemId}-auth-feature`);
      expect(wtB?.branchName).toBe(`tina/${itemId}-auth-feature-2`);
      expect(wtA?.worktreePath).not.toBe(wtB?.worktreePath);

      // Persisted on sessions
      if ('result' in wtARes) {
        expect(wtARes.result.session?.worktreePath).toBe(wtA?.worktreePath);
        expect(wtARes.result.session?.branchName).toBe(wtA?.branchName);
        expect(wtARes.result.session?.baseRef).toBe('main');
      }

      // Parallel isolated edits do not overwrite each other or main repo
      await fs.writeFile(
        path.join(wtA!.worktreePath, 'app.ts'),
        'export const version = 2;\nexport const name = "worker-a";\n',
        'utf8',
      );
      await fs.writeFile(
        path.join(wtB!.worktreePath, 'app.ts'),
        'export const version = 3;\nexport const name = "worker-b";\n',
        'utf8',
      );

      const mainContent = await fs.readFile(path.join(repoDir, 'app.ts'), 'utf8');
      const aContent = await fs.readFile(path.join(wtA!.worktreePath, 'app.ts'), 'utf8');
      const bContent = await fs.readFile(path.join(wtB!.worktreePath, 'app.ts'), 'utf8');
      expect(mainContent).toContain('version = 1');
      expect(aContent).toContain('worker-a');
      expect(bContent).toContain('worker-b');

      // Commit in wtA (unmerged relative to main)
      await execFileAsync('git', ['add', '.'], { cwd: wtA!.worktreePath });
      await execFileAsync('git', ['commit', '-m', 'worker a unmerged change'], {
        cwd: wtA!.worktreePath,
      });

      // Commit in wtB AND merge into main
      await execFileAsync('git', ['add', '.'], { cwd: wtB!.worktreePath });
      await execFileAsync('git', ['commit', '-m', 'worker b merged change'], {
        cwd: wtB!.worktreePath,
      });
      await execFileAsync('git', ['merge', '--no-ff', wtB!.branchName, '-m', 'merge wtB'], {
        cwd: repoDir,
      });

      // worktrees.list & worktrees.status
      const listRes = await rpc<{ worktrees: WorktreeInfo[] }>(
        daemon.httpTransport.baseUrl,
        'worktrees.list',
        { projectId },
      );
      expect('result' in listRes).toBe(true);
      if ('result' in listRes) {
        expect(listRes.result.worktrees.length).toBeGreaterThanOrEqual(2);
      }

      const statusARes = await rpc<{ status: WorktreeStatusSummary }>(
        daemon.httpTransport.baseUrl,
        'worktrees.status',
        { sessionId: sessA!.id },
      );
      expect('result' in statusARes).toBe(true);
      if ('result' in statusARes) {
        expect(statusARes.result.status.isBranchMerged).toBe(false);
        expect(statusARes.result.status.branchName).toBe(wtA!.branchName);
      }

      // Cleanup wtA: removes directory & prunes, PRESERVES unmerged branch!
      const cleanARes = await rpc<{ cleanup: WorktreeCleanupResult }>(
        daemon.httpTransport.baseUrl,
        'worktrees.cleanup',
        { sessionId: sessA!.id },
      );
      expect('result' in cleanARes).toBe(true);
      if ('result' in cleanARes) {
        expect(cleanARes.result.cleanup.removedWorktree).toBe(true);
        expect(cleanARes.result.cleanup.pruned).toBe(true);
        expect(cleanARes.result.cleanup.branchMerged).toBe(false);
        expect(cleanARes.result.cleanup.branchDeleted).toBe(false);
        expect(cleanARes.result.cleanup.branchPreservedReason).toContain('Unmerged');
      }
      await expect(fs.access(wtA!.worktreePath)).rejects.toThrow();
      const { stdout: branchesAfterA } = await execFileAsync(
        'git',
        ['branch', '--list', wtA!.branchName],
        { cwd: repoDir },
      );
      expect(branchesAfterA.trim()).toContain(wtA!.branchName);

      // Cleanup wtB (merged): removes directory AND safely deletes merged branch!
      const cleanBRes = await rpc<{ cleanup: WorktreeCleanupResult }>(
        daemon.httpTransport.baseUrl,
        'worktrees.cleanup',
        { sessionId: sessB!.id, deleteBranchIfMerged: true },
      );
      expect('result' in cleanBRes).toBe(true);
      if ('result' in cleanBRes) {
        expect(cleanBRes.result.cleanup.removedWorktree).toBe(true);
        expect(cleanBRes.result.cleanup.branchMerged).toBe(true);
        expect(cleanBRes.result.cleanup.branchDeleted).toBe(true);
      }
      const { stdout: branchesAfterB } = await execFileAsync(
        'git',
        ['branch', '--list', wtB!.branchName],
        { cwd: repoDir },
      );
      expect(branchesAfterB.trim()).toBe('');
    } finally {
      await daemon.stop();
    }
  }, 30_000);

  it('reads live worktree diff (tracked + untracked new files), commitSha diff, and attaches structured diffSummary to assistant turns', async () => {
    const rootDir = await makeTempDir('tina-m3-diff-');
    const dataDir = path.join(rootDir, 'data');
    const repoDir = path.join(rootDir, 'repo');
    await initTempGitRepo(repoDir);

    // Add a second commit so we can also test commitSha mode
    await fs.writeFile(
      path.join(repoDir, 'changelog.md'),
      '# Changelog\n\n- v1 release\n',
      'utf8',
    );
    await execFileAsync('git', ['add', 'changelog.md'], { cwd: repoDir });
    await execFileAsync('git', ['commit', '-m', 'add changelog'], { cwd: repoDir });
    const { stdout: commitShaOut } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
      cwd: repoDir,
    });
    const commitSha = commitShaOut.trim();

    const editHarness = new FileEditingHarnessAdapter(async (input) => {
      // Modify tracked file AND create a new untracked file inside the session worktree
      await fs.writeFile(
        path.join(input.cwd, 'app.ts'),
        'export const version = 2;\nexport const name = "tina";\nexport const m3 = true;\n',
        'utf8',
      );
      await fs.writeFile(
        path.join(input.cwd, 'new-helper.ts'),
        'export function greet(who: string): string {\n  return `Hello, ${who}`;\n}\n',
        'utf8',
      );
      return 'Updated app.ts and added new-helper.ts in the isolated worktree.';
    });

    const cfg = loadDaemonConfig({ TINA_DATA_DIR: dataDir, TINA_HTTP_PORT: '0' });
    const daemon = new TinaDaemon(cfg, {
      harnesses: new Map<HarnessId, HarnessAdapter>([['mock', editHarness]]),
    });
    await daemon.start();
    activeAuthToken = daemon.authToken;

    const events: DaemonEventEnvelope[] = [];
    const unsub = daemon.services.eventBus.subscribe((env) => events.push(env));

    try {
      const projRes = await rpc<{ project: { id: string } }>(
        daemon.httpTransport.baseUrl,
        'projects.create',
        { name: 'diff-repo', rootPath: repoDir, defaultBranch: 'main' },
      );
      const projectId = 'result' in projRes ? projRes.result.project.id : '';

      const itemRes = await rpc<{ item: { id: string } }>(
        daemon.httpTransport.baseUrl,
        'items.create',
        { title: 'Add greeting helper', projectId },
      );
      const itemId = 'result' in itemRes ? itemRes.result.item.id : '';

      // Dispatch with createWorktree: true -> creates worktree, edits tracked + untracked files, attaches diffSummary!
      const dispatchRes = await rpc<{
        session: Session;
        turn?: { turnId: string; diffSummary?: TurnDiffSummary | null };
      }>(daemon.httpTransport.baseUrl, 'sessions.dispatch', {
        botId: TINA_SYSTEM_BOT_ID,
        itemId,
        projectId,
        createWorktree: true,
        worktreeSlug: 'greeting-helper',
        prompt: 'Add greeting helper and bump version',
        harnessId: 'mock',
        modelId: 'mock-edit',
        wait: true,
      });

      expect('result' in dispatchRes).toBe(true);
      const session = 'result' in dispatchRes ? dispatchRes.result.session : null;
      const turnSummary = 'result' in dispatchRes ? dispatchRes.result.turn?.diffSummary : null;
      expect(session?.worktreePath).toBeTruthy();
      expect(session?.branchName).toBe(`tina/${itemId}-greeting-helper`);

      // Verify structured diffSummary attached on turn result
      expect(turnSummary).toBeTruthy();
      expect(turnSummary?.filesChanged).toBe(2);
      expect(turnSummary?.additions).toBe(5); // +2 in app.ts, +3 in new-helper.ts
      expect(turnSummary?.deletions).toBe(1); // -1 in app.ts
      expect(turnSummary?.files.map((f) => f.path).sort()).toEqual([
        'app.ts',
        'new-helper.ts',
      ]);

      // Verify diffSummary persisted in JSONL and exposed via sessions.history
      const histRes = await rpc<{
        activeTurns: Array<{ role: string; diffSummary?: TurnDiffSummary | null }>;
      }>(daemon.httpTransport.baseUrl, 'sessions.history', {
        sessionId: session!.id,
      });
      expect('result' in histRes).toBe(true);
      if ('result' in histRes) {
        const assistantTurn = histRes.result.activeTurns.find((t) => t.role === 'assistant');
        expect(assistantTurn?.diffSummary?.filesChanged).toBe(2);
        expect(assistantTurn?.diffSummary?.additions).toBe(5);
        expect(assistantTurn?.diffSummary?.deletions).toBe(1);
      }

      // Verify session.turn_completed event carries diffSummary
      const completedEv = events.find(
        (e) => e.event.type === 'session.turn_completed' && e.event.sessionId === session!.id,
      );
      expect(completedEv).toBeDefined();
      if (completedEv && completedEv.event.type === 'session.turn_completed') {
        expect(completedEv.event.diffSummary?.filesChanged).toBe(2);
      }

      // Verify preview.readDiff in live worktree mode includes BOTH modified tracked file AND synthesized untracked file
      const liveDiffRes = await rpc<PreviewDiffResult>(
        daemon.httpTransport.baseUrl,
        'preview.readDiff',
        { sessionId: session!.id },
      );
      expect('result' in liveDiffRes).toBe(true);
      if ('result' in liveDiffRes) {
        const d = liveDiffRes.result;
        expect(d.mode).toBe('worktree');
        expect(d.filesChanged).toBe(2);
        expect(d.additions).toBe(5);
        expect(d.deletions).toBe(1);
        expect(d.unifiedDiff).toContain('diff --git a/app.ts b/app.ts');
        expect(d.unifiedDiff).toContain('diff --git a/new-helper.ts b/new-helper.ts');
        expect(d.unifiedDiff).toContain('new file mode 100644');
        expect(d.unifiedDiff).toContain('+export function greet(who: string): string {');
      }

      // Verify preview.readDiff in commitSha mode reads the exact single commit patch
      const commitDiffRes = await rpc<PreviewDiffResult>(
        daemon.httpTransport.baseUrl,
        'preview.readDiff',
        { sessionId: session!.id, commitSha },
      );
      expect('result' in commitDiffRes).toBe(true);
      if ('result' in commitDiffRes) {
        const d = commitDiffRes.result;
        expect(d.mode).toBe('commit');
        expect(d.commitSha).toBe(commitSha);
        expect(d.filesChanged).toBe(1);
        expect(d.files[0]?.path).toBe('changelog.md');
        expect(d.unifiedDiff).toContain('+- v1 release');
      }
    } finally {
      unsub();
      await daemon.stop();
    }
  }, 15_000);
});
