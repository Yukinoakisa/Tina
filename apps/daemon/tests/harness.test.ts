import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { TINA_SYSTEM_BOT_ID, type HarnessAdapter, type HarnessId } from '@tina/core';
import { MockHarnessAdapter } from '../src/harness/adapters.js';
import { scanLocalHarnesses } from '../src/harness/discovery.js';
import { buildCrossEngineHandoffContext } from '../src/harness/handoff.js';
import { ControlPlane } from '../src/services/control-plane.js';
import { DaemonEventBus } from '../src/services/registry.js';
import { MemoryStore } from '../src/storage/memory-store.js';
import { TinaStore } from '../src/storage/sqlite-store.js';
import { TranscriptStore } from '../src/storage/transcript-store.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tina-harness-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('Harness discovery, hot model switch, and cross-engine handoff', () => {
  it('scans mock PATH executables non-invasively and marks missing binaries unavailable', async () => {
    const dir = await makeTempDir();
    const binDir = path.join(dir, 'bin');
    await fs.mkdir(binDir, { recursive: true });

    const agyBin = path.join(binDir, 'agy');
    await fs.writeFile(
      agyBin,
      [
        '#!/bin/sh',
        'if [ "$1" = "--version" ]; then echo "1.9.0-test"; exit 0; fi',
        'if [ "$1" = "models" ]; then',
        '  printf "\\rFetching available models...\\rmodel-alpha   Alpha Model\\nmodel-beta    Beta Model\\n"',
        '  exit 0',
        'fi',
      ].join('\n'),
      { mode: 0o755 },
    );

    const codexBin = path.join(binDir, 'codex');
    await fs.writeFile(
      codexBin,
      '#!/bin/sh\necho "codex-cli 0.99.0-test"\n',
      { mode: 0o755 },
    );

    const results = await scanLocalHarnesses({ searchPaths: [binDir] });
    const agy = results.find((r) => r.id === 'agy');
    const codex = results.find((r) => r.id === 'codex');
    const dsh = results.find((r) => r.id === 'dsh');
    const claude = results.find((r) => r.id === 'claude');

    expect(agy?.available).toBe(true);
    expect(agy?.version).toBe('1.9.0-test');
    expect(agy?.models.map((m) => m.id)).toEqual(['model-alpha', 'model-beta']);

    expect(codex?.available).toBe(true);
    expect(codex?.version).toBe('codex-cli 0.99.0-test');

    expect(dsh?.available).toBe(false);
    expect(dsh?.binaryPath).toBeNull();
    expect(claude?.available).toBe(false);
  });

  it('supports in-session hot model switching and lossless cross-engine handoff with Git worktree snapshot', async () => {
    const dir = await makeTempDir();
    const repoDir = path.join(dir, 'repo');
    await fs.mkdir(repoDir, { recursive: true });

    // Initialize a small temporary Git repo to test worktree status/diff capture
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    await fs.writeFile(path.join(repoDir, 'app.ts'), 'export const v = 1;\n', 'utf8');
    await execFileAsync('git', ['add', '.'], { cwd: repoDir });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoDir });
    await fs.writeFile(path.join(repoDir, 'app.ts'), 'export const v = 2;\n', 'utf8');

    const store = new TinaStore({
      dbPath: ':memory:',
      dataDir: dir,
      transcriptsDir: path.join(dir, 'transcripts'),
    });
    const transcripts = new TranscriptStore(path.join(dir, 'transcripts'));
    const memory = new MemoryStore(dir);
    const eventBus = new DaemonEventBus();

    const engineA = new MockHarnessAdapter({ id: 'agy', displayName: 'Mock agy' });
    const engineB = new MockHarnessAdapter({ id: 'codex', displayName: 'Mock codex' });
    const harnesses = new Map<HarnessId, HarnessAdapter>([
      ['agy', engineA],
      ['codex', engineB],
    ]);

    const cp = new ControlPlane({ store, transcripts, memory, eventBus, harnesses });

    try {
      await memory.remember({
        layer: 'global',
        text: 'Keep commits atomic.',
        date: '2026-12-31',
      });
      const project = store.createProject({ name: 'sample', rootPath: repoDir });
      const item = store.createItem({ title: 'Switch engines', projectId: project.id });

      const first = await cp.dispatchSession({
        botId: TINA_SYSTEM_BOT_ID,
        itemId: item.id,
        harnessId: 'agy',
        modelId: 'mock-fast',
        prompt: 'Analyze app.ts',
        cwd: repoDir,
      });
      expect(first.turn?.text).toContain('agy:mock-fast');

      // Hot switch model within same harness
      const switchedModel = await cp.switchModel({
        sessionId: first.session.id,
        modelId: 'mock-pro',
        thinkingLevel: 'high',
      });
      expect(switchedModel.modelId).toBe('mock-pro');
      expect(switchedModel.thinkingLevel).toBe('high');

      // Switch to another harness -> builds CrossEngineHandoffContext with git status + active turns + memory
      const switchedHarness = await cp.switchHarness({
        sessionId: first.session.id,
        harnessId: 'codex',
        modelId: 'gpt-5-codex',
      });
      expect(switchedHarness.session.harnessId).toBe('codex');
      expect(switchedHarness.session.externalSessionId).toBeNull();
      expect(switchedHarness.handoffContext.branchName).toBe('main');
      expect(switchedHarness.handoffContext.gitStatusSummary).toContain('M app.ts');
      expect(switchedHarness.handoffContext.recentTurns.length).toBeGreaterThanOrEqual(2);
      expect(switchedHarness.handoffContext.memory.globalMemory).toContain('Keep commits atomic.');

      // Next turn on engineB automatically receives the handoffContext
      await cp.dispatchSession({
        botId: TINA_SYSTEM_BOT_ID,
        itemId: item.id,
        prompt: 'Continue refactor',
        cwd: repoDir,
      });
      expect(engineB.recordedInputs).toHaveLength(1);
      expect(engineB.recordedInputs[0]?.handoffContext?.previousHarnessId).toBe('agy');
      expect(engineB.recordedInputs[0]?.handoffContext?.targetHarnessId).toBe('codex');

      // Non-Git directory gracefully degrades git snapshot to null
      const nonGitDir = path.join(dir, 'plain-folder');
      await fs.mkdir(nonGitDir, { recursive: true });
      const plainHandoff = await buildCrossEngineHandoffContext({
        session: { ...switchedHarness.session, worktreePath: nonGitDir },
        previousHarnessId: 'codex',
        targetHarnessId: 'agy',
        transcriptStore: transcripts,
        memoryStore: memory,
        botSlug: 'tina',
        projectRoot: nonGitDir,
      });
      expect(plainHandoff.gitStatusSummary).toBeNull();
      expect(plainHandoff.gitDiffStat).toBeNull();
    } finally {
      store.close();
    }
  });
});
