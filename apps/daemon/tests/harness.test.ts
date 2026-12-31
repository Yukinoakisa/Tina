import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { TINA_SYSTEM_BOT_ID, type HarnessAdapter, type HarnessId } from '@tina/core';
import { MockHarnessAdapter } from '../src/harness/adapters.js';
import {
  MACOS_DSH_APP_BINARY,
  parseDshDumpConfigModels,
  scanLocalHarnesses,
} from '../src/harness/discovery.js';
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

  it('discovers dsh from PATH first and falls back to macOS app bundle path with model parsing', async () => {
    const dir = await makeTempDir();
    const pathBinDir = path.join(dir, 'path-bin');
    const emptyPathDir = path.join(dir, 'empty-bin');
    const fakeMacAppDir = path.join(
      dir,
      'DeepSeek Harness.app',
      'Contents',
      'Resources',
      'runtime',
      'cli',
      'bin',
    );
    await fs.mkdir(pathBinDir, { recursive: true });
    await fs.mkdir(emptyPathDir, { recursive: true });
    await fs.mkdir(fakeMacAppDir, { recursive: true });

    const dshScript = [
      '#!/bin/sh',
      'if [ "$1" = "--version" ]; then echo "0.3.0-test"; exit 0; fi',
      'if [ "$1" = "--profile" ] && [ "$2" = "headless" ] && [ "$3" = "--dump-config" ]; then',
      '  cat <<EOF',
      '- id: agent-default-model',
      '  config:',
      '    model: deepseek-reasoner',
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      sample-provider:',
      '        models:',
      '          - compat:',
      '              supportsReasoningEffort: true',
      '            contextWindow: 128000',
      '            id: deepseek-reasoner',
      '            name: DeepSeek Reasoner',
      '          - compat:',
      '              supportsReasoningEffort: false',
      '            contextWindow: 64000',
      '            id: deepseek-chat',
      '            name: DeepSeek Chat',
      'EOF',
      '  exit 0',
      'fi',
    ].join('\n');

    const pathDsh = path.join(pathBinDir, 'dsh');
    const appDsh = path.join(fakeMacAppDir, 'dsh');
    await fs.writeFile(pathDsh, dshScript, { mode: 0o755 });
    await fs.writeFile(appDsh, dshScript, { mode: 0o755 });

    // 1. PATH hit takes priority over fallback path
    const pathScan = await scanLocalHarnesses({
      searchPaths: [pathBinDir],
      fallbackBinaryPaths: { dsh: [appDsh] },
    });
    const dshFromPath = pathScan.find((r) => r.id === 'dsh');
    expect(dshFromPath?.available).toBe(true);
    expect(dshFromPath?.binaryPath).toBe(pathDsh);
    expect(dshFromPath?.version).toBe('0.3.0-test');
    expect(dshFromPath?.models.map((m) => m.id)).toEqual([
      'deepseek-reasoner',
      'deepseek-chat',
    ]);

    // 2. When PATH misses, macOS standard app bundle fallback is used
    const fallbackScan = await scanLocalHarnesses({
      searchPaths: [emptyPathDir],
      fallbackBinaryPaths: { dsh: [appDsh] },
    });
    const dshFromFallback = fallbackScan.find((r) => r.id === 'dsh');
    expect(dshFromFallback?.available).toBe(true);
    expect(dshFromFallback?.binaryPath).toBe(appDsh);
    expect(dshFromFallback?.version).toBe('0.3.0-test');
    expect(dshFromFallback?.models).toHaveLength(2);
    expect(dshFromFallback?.models[0]?.contextWindow).toBe(128000);
    expect(dshFromFallback?.models[1]?.supportsThinking).toBe(false);

    // Verify canonical macOS app path constant
    expect(MACOS_DSH_APP_BINARY).toBe(
      '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh',
    );

    // Direct parser test with default-only fallback
    const defaultOnly = parseDshDumpConfigModels(
      '- id: agent-default-model\n  config:\n    model: custom-default\n',
    );
    expect(defaultOnly.map((m) => m.id)).toEqual(['custom-default']);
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
