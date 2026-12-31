import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildTinaSystemPrompt,
  TINA_SYSTEM_BOT_ID,
  type HarnessAdapter,
  type HarnessId,
} from '@tina/core';
import {
  buildAgyArgs,
  buildClaudeArgs,
  buildCodexArgs,
  buildDshArgs,
  buildDshPatchYaml,
  createAcpParseState,
  createAgyAdapter,
  createDshAdapter,
  MockHarnessAdapter,
  parseAcpSessionUpdate,
  parseAgyJsonLine,
  parseClaudeJsonLine,
  parseCodexJsonLine,
  parseDshJsonLine,
  pickAcpPermissionOption,
  resolveAgyInvocationModel,
  resolveDshModelSelection,
  shouldPassAgyEffort,
  type StreamParseState,
} from '../src/harness/adapters.js';
import {
  MACOS_DSH_APP_BINARY,
  parseAgyModelsOutput,
  parseCodexModelsCache,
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
        wait: true,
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
        wait: true,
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

  it('constructs exact CLI args and parses streaming JSONL accurately across agy, dsh, codex, and claude', async () => {
    // 1. agy: aggregate effort-suffixed variants into 1 base model and never emit conflicting --effort
    const agyModels = parseAgyModelsOutput(
      [
        'Fetching available models...',
        'alpha-model-high\tAlpha Model (High)',
        'alpha-model-medium\tAlpha Model (Medium)',
        'alpha-model-low\tAlpha Model (Low)',
        'alpha-model-xhigh\tAlpha Model (XHigh)',
        'example-orchestrator\tExample Orchestrator',
      ].join('\n'),
    );
    expect(agyModels).toHaveLength(2);
    const alphaBase = agyModels.find((m) => m.id === 'alpha-model');
    expect(alphaBase).toMatchObject({
      id: 'alpha-model',
      baseModelId: 'alpha-model',
      providerId: 'agy',
      harnessId: 'agy',
      displayName: 'Alpha Model',
      supportsThinking: true,
      defaultThinkingLevel: 'medium',
      efforts: [
        { level: 'low', label: 'Low', resolvedModelId: 'alpha-model-low' },
        { level: 'medium', label: 'Medium', resolvedModelId: 'alpha-model-medium' },
        { level: 'high', label: 'High', resolvedModelId: 'alpha-model-high' },
        { level: 'xhigh', label: 'XHigh', resolvedModelId: 'alpha-model-xhigh' },
      ],
    });
    const fixedOrch = agyModels.find((m) => m.id === 'example-orchestrator');
    expect(fixedOrch).toMatchObject({
      id: 'example-orchestrator',
      baseModelId: 'example-orchestrator',
      providerId: 'agy',
      supportsThinking: false,
      efforts: [],
    });

    // Base model + effort maps to resolvedModelId without --effort
    expect(resolveAgyInvocationModel('alpha-model', 'xhigh', agyModels)).toEqual({
      modelId: 'alpha-model-xhigh',
    });
    expect(shouldPassAgyEffort('alpha-model', 'xhigh', agyModels)).toBe(false);
    expect(shouldPassAgyEffort('alpha-model-high', 'medium', agyModels)).toBe(false);
    expect(shouldPassAgyEffort('alpha-model-xhigh', 'low', agyModels)).toBe(false);
    expect(shouldPassAgyEffort('example-orchestrator', 'medium', agyModels)).toBe(false);
    expect(shouldPassAgyEffort('unlisted-base-model', 'low', agyModels)).toBe(true);
    expect(shouldPassAgyEffort('default', 'high', agyModels)).toBe(true);
    expect(shouldPassAgyEffort('default', 'off', agyModels)).toBe(false);

    const agyAggregatedArgs = buildAgyArgs(
      { modelId: 'alpha-model', thinkingLevel: 'xhigh', externalSessionId: null },
      'Hello',
      agyModels,
    );
    expect(agyAggregatedArgs).toContain('--model');
    expect(agyAggregatedArgs).toContain('alpha-model-xhigh');
    expect(agyAggregatedArgs).not.toContain('--effort');
    expect(agyAggregatedArgs.slice(-2)).toEqual(['-p', 'Hello']);

    const agySuffixedArgs = buildAgyArgs(
      { modelId: 'alpha-model-high', thinkingLevel: 'medium', externalSessionId: null },
      'Hello',
      agyModels,
    );
    expect(agySuffixedArgs).toContain('--model');
    expect(agySuffixedArgs).toContain('alpha-model-high');
    expect(agySuffixedArgs).not.toContain('--effort');
    expect(agySuffixedArgs.slice(-2)).toEqual(['-p', 'Hello']);

    const agyUnlistedArgs = buildAgyArgs(
      { modelId: 'unlisted-base-model', thinkingLevel: 'low', externalSessionId: 'conv_1' },
      'Continue',
      agyModels,
    );
    expect(agyUnlistedArgs).toEqual([
      '--output-format',
      'stream-json',
      '--dangerously-skip-permissions',
      '--model',
      'unlisted-base-model',
      '--effort',
      'low',
      '--resume',
      'conv_1',
      '-p',
      'Continue',
    ]);

    const agyState: StreamParseState = {
      accumulatedText: '',
      emittedCompleted: false,
      emittedError: false,
    };
    expect(
      parseAgyJsonLine({ event: 'init', conversation_id: 'conv_42' }, agyState),
    ).toEqual([{ type: 'turn_started', externalSessionId: 'conv_42' }]);
    const agyDelta = parseAgyJsonLine(
      {
        event: 'step_update',
        step_update: { conversation_id: 'conv_42', text_delta: 'Hi' },
      },
      agyState,
    );
    expect(agyDelta).toEqual([{ type: 'text_delta', text: 'Hi' }]);
    agyState.accumulatedText = 'Hi';
    const agyErr = parseAgyJsonLine(
      {
        event: 'result',
        result: { status: 'ERROR', error: 'invalid model selection' },
      },
      agyState,
    );
    expect(agyErr).toEqual([{ type: 'error', message: 'invalid model selection' }]);

    // 2. dsh: provider + reasoningEfforts parsing, provider/model & bare model overlay, and NDJSON parser
    const dshModels = parseDshDumpConfigModels(
      [
        '- id: agent-default-model',
        '  config:',
        '    provider: sample-provider',
        '    model: example-flash',
        '- id: llm-pi-ai',
        '  config:',
        '    providers:',
        '      sample-provider:',
        '        models:',
        '          - id: example-pro',
        '            name: Example Pro',
        '            reasoningEfforts:',
        '              low: low',
        '              medium: medium',
        '              high: high',
        '          - id: example-flash',
        '            name: Example Flash',
        '            reasoningEfforts:',
        '              low: low',
        '              high: high',
        '              max: max',
      ].join('\n'),
    );
    expect(dshModels[0]?.id).toBe('example-flash');
    expect(dshModels[0]?.provider).toBe('sample-provider');
    expect(dshModels[0]?.providerId).toBe('sample-provider');
    expect(dshModels[0]?.baseModelId).toBe('example-flash');
    expect(dshModels[0]?.efforts).toEqual([
      { level: 'low', label: 'Low' },
      { level: 'high', label: 'High' },
      { level: 'max', label: 'Max' },
    ]);
    expect(dshModels[0]?.supportedThinkingLevels).toEqual(['low', 'high', 'max']);

    // Explicit xhigh/max effort passes through directly when supported
    const dshMaxSel = resolveDshModelSelection(
      { modelId: 'example-flash', thinkingLevel: 'max' },
      dshModels,
    );
    expect(dshMaxSel).toEqual({
      provider: 'sample-provider',
      model: 'example-flash',
      reasoningEffort: 'max',
    });

    // Bare model ID with unsupported 'medium' maps cleanly to supported 'high'
    const dshBareSel = resolveDshModelSelection(
      { modelId: 'example-flash', thinkingLevel: 'medium' },
      dshModels,
    );
    expect(dshBareSel).toEqual({
      provider: 'sample-provider',
      model: 'example-flash',
      reasoningEffort: 'high',
    });

    // Explicit provider/model syntax
    const dshQualifiedSel = resolveDshModelSelection(
      { modelId: 'provider/beta-model', thinkingLevel: 'low' },
      dshModels,
    );
    expect(dshQualifiedSel).toEqual({
      provider: 'provider',
      model: 'beta-model',
      reasoningEffort: 'low',
    });
    expect(buildDshPatchYaml(dshQualifiedSel!)).toContain('provider: "provider"');
    expect(buildDshPatchYaml(dshQualifiedSel!)).toContain('model: "beta-model"');
    expect(
      buildDshArgs({ externalSessionId: 'session-123' }, 'Hello', {
        patchPath: '/tmp/patch.yml',
      }),
    ).toEqual([
      '--profile',
      'headless',
      '--patch',
      '/tmp/patch.yml',
      '--json',
      '--approval-policy',
      'never',
      '--session-id',
      'session-123',
      '--',
      'Hello',
    ]);

    const dshState: StreamParseState = {
      accumulatedText: '',
      emittedCompleted: false,
      emittedError: false,
    };
    expect(
      parseDshJsonLine({ type: 'session', sessionId: 'session-abc' }, dshState),
    ).toEqual([{ type: 'turn_started', externalSessionId: 'session-abc' }]);
    expect(parseDshJsonLine({ type: 'text', text: 'Hello' }, dshState)).toEqual([
      { type: 'text_delta', text: 'Hello' },
    ]);
    dshState.accumulatedText = 'Hello';
    expect(
      parseDshJsonLine(
        {
          type: 'status',
          phase: 'step_end',
          usage: { inputTokens: 120, outputTokens: 12 },
        },
        dshState,
      ),
    ).toEqual([
      {
        type: 'usage',
        inputTokens: 120,
        outputTokens: 12,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        estimatedCostUsd: 0,
      },
    ]);
    // Final event must NOT emit duplicate text_delta when text was already streamed
    expect(
      parseDshJsonLine(
        {
          type: 'final',
          sessionId: 'session-abc',
          reason: { kind: 'completed' },
          text: 'Hello',
        },
        dshState,
      ),
    ).toEqual([
      {
        type: 'turn_completed',
        finalText: 'Hello',
        externalSessionId: 'session-abc',
      },
    ]);

    // 3. codex: fresh & resume CLI args, models_cache.json parsing, warning filtering & nested turn.failed error
    expect(
      buildCodexArgs(
        {
          modelId: 'gpt-5-codex',
          thinkingLevel: 'high',
          externalSessionId: null,
          cwd: '/tmp/work',
        },
        'Check tests',
      ),
    ).toEqual([
      'exec',
      '--json',
      '--dangerously-bypass-approvals-and-sandbox',
      '--skip-git-repo-check',
      '-C',
      '/tmp/work',
      '--model',
      'gpt-5-codex',
      '-c',
      'model_reasoning_effort=high',
      '--',
      'Check tests',
    ]);
    expect(
      buildCodexArgs(
        {
          modelId: 'gpt-5-codex',
          thinkingLevel: 'low',
          externalSessionId: 'thread-99',
          cwd: '/tmp/work',
        },
        'Follow up',
      ),
    ).toEqual([
      'exec',
      'resume',
      '--json',
      '--dangerously-bypass-approvals-and-sandbox',
      '--skip-git-repo-check',
      '--model',
      'gpt-5-codex',
      '-c',
      'model_reasoning_effort=low',
      'thread-99',
      '--',
      'Follow up',
    ]);

    const codexCached = parseCodexModelsCache(
      JSON.stringify({
        models: [
          { slug: 'hidden-model', visibility: 'hide' },
          {
            slug: 'example-codex',
            display_name: 'Example Codex',
            visibility: 'list',
            context_window: 200000,
            default_reasoning_level: 'high',
            supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }],
          },
        ],
      }),
    );
    expect(codexCached).toHaveLength(1);
    expect(codexCached[0]).toMatchObject({
      id: 'example-codex',
      displayName: 'Example Codex',
      contextWindow: 200000,
      defaultThinkingLevel: 'high',
      supportedThinkingLevels: ['low', 'high'],
    });

    const codexState: StreamParseState = {
      accumulatedText: '',
      emittedCompleted: false,
      emittedError: false,
    };
    expect(
      parseCodexJsonLine(
        {
          type: 'item.completed',
          item: { id: 'i0', type: 'error', severity: 'warning', message: 'Minor warning' },
        },
        codexState,
      ),
    ).toEqual([]);
    expect(
      parseCodexJsonLine(
        { type: 'turn.failed', error: { message: 'Model not supported' } },
        codexState,
      ),
    ).toEqual([{ type: 'error', message: 'Model not supported' }]);

    // 4. claude: pure arg builder and stream-json parsing (never invokes real claude binary)
    expect(
      buildClaudeArgs(
        {
          modelId: 'claude-sonnet-4',
          thinkingLevel: 'high',
          externalSessionId: 'sess-xyz',
        },
        'Explain this diff',
      ),
    ).toEqual([
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--dangerously-skip-permissions',
      '--model',
      'claude-sonnet-4',
      '--effort',
      'high',
      '--resume',
      'sess-xyz',
      '--',
      'Explain this diff',
    ]);

    const claudeState: StreamParseState = {
      accumulatedText: '',
      emittedCompleted: false,
      emittedError: false,
    };
    expect(
      parseClaudeJsonLine(
        { type: 'result', is_error: true, result: 'Authentication required' },
        claudeState,
      ),
    ).toEqual([{ type: 'error', message: 'Authentication required' }]);

    // 5. End-to-end subprocess check for agy & dsh adapters with fake shell CLIs
    const dir = await makeTempDir();
    const binDir = path.join(dir, 'bin');
    await fs.mkdir(binDir, { recursive: true });
    const argvLog = path.join(dir, 'argv.txt');

    await fs.writeFile(
      path.join(binDir, 'agy'),
      [
        '#!/bin/sh',
        'if [ "$1" = "--version" ]; then echo "2.0.0-mock"; exit 0; fi',
        'if [ "$1" = "models" ]; then printf "example-model-high\\tExample High\\n"; exit 0; fi',
        `printf "%s\\n" "$@" > "${argvLog}"`,
        'echo \'{"event":"init","conversation_id":"conv_live"}\'',
        'echo \'{"event":"step_update","step_update":{"conversation_id":"conv_live","text_delta":"Hello from agy"}}\'',
        'echo \'{"event":"result","result":{"conversation_id":"conv_live","status":"SUCCESS","response":"Hello from agy"}}\'',
      ].join('\n'),
      { mode: 0o755 },
    );

    const agyAdapter = createAgyAdapter({ searchPaths: [binDir] });
    const agyHandle = await agyAdapter.run({
      sessionId: 's1',
      turnId: 't1',
      botId: TINA_SYSTEM_BOT_ID,
      itemId: null,
      prompt: 'Hi',
      modelId: 'example-model-high',
      thinkingLevel: 'medium',
      cwd: dir,
      signal: new AbortController().signal,
    });
    const agyEvents = [];
    for await (const ev of agyHandle.events) agyEvents.push(ev);
    const recordedAgyArgv = (await fs.readFile(argvLog, 'utf8')).trim().split('\n');
    expect(recordedAgyArgv).toContain('example-model-high');
    expect(recordedAgyArgv).not.toContain('--effort');
    expect(agyEvents.some((e) => e.type === 'text_delta' && e.text === 'Hello from agy')).toBe(
      true,
    );

    const dshPatchCopy = path.join(dir, 'seen-patch.yml');
    const dshPatchPathFile = path.join(dir, 'seen-patch-path.txt');
    await fs.writeFile(
      path.join(binDir, 'dsh'),
      [
        '#!/bin/sh',
        'if [ "$1" = "--version" ]; then echo "0.4.0-mock"; exit 0; fi',
        'if [ "$3" = "--dump-config" ]; then',
        '  printf -- "- id: llm-pi-ai\\n  config:\\n    providers:\\n      demo-provider:\\n        models:\\n          - id: example-reasoner\\n            name: Demo Reasoner\\n            reasoningEfforts:\\n              low: low\\n              high: high\\n"',
        '  exit 0',
        'fi',
        'while [ "$#" -gt 0 ]; do',
        '  if [ "$1" = "--patch" ]; then',
        `    printf "%s" "$2" > "${dshPatchPathFile}"`,
        `    cp "$2" "${dshPatchCopy}"`,
        '    shift 2',
        '    continue',
        '  fi',
        '  shift',
        'done',
        'echo \'{"type":"session","sessionId":"session-live-1"}\'',
        'echo \'{"type":"text","text":"Hello from dsh"}\'',
        'echo \'{"type":"final","sessionId":"session-live-1","reason":{"kind":"completed"},"text":"Hello from dsh"}\'',
      ].join('\n'),
      { mode: 0o755 },
    );

    const dshAdapter = createDshAdapter({ searchPaths: [binDir] });
    const dshHandle = await dshAdapter.run({
      sessionId: 's2',
      turnId: 't2',
      botId: TINA_SYSTEM_BOT_ID,
      itemId: null,
      prompt: 'Hi',
      modelId: 'example-reasoner',
      thinkingLevel: 'medium',
      cwd: dir,
      signal: new AbortController().signal,
    });
    const dshEvents = [];
    for await (const ev of dshHandle.events) dshEvents.push(ev);
    const patchContent = await fs.readFile(dshPatchCopy, 'utf8');
    expect(patchContent).toContain('provider: "demo-provider"');
    expect(patchContent).toContain('model: "example-reasoner"');
    expect(patchContent).toContain('reasoningEffort: "high"');
    expect(dshEvents.filter((e) => e.type === 'text_delta')).toEqual([
      { type: 'text_delta', text: 'Hello from dsh' },
    ]);
    // Temporary patch file must be cleaned up automatically after exit
    const tempPatchPath = (await fs.readFile(dshPatchPathFile, 'utf8')).trim();
    await expect(fs.access(tempPatchPath)).rejects.toThrow();
  });

  it('persists error system_note + broadcasts session.error and falls back from unavailable default harness', async () => {
    const dir = await makeTempDir();
    const emptyBinDir = path.join(dir, 'empty-bin');
    await fs.mkdir(emptyBinDir, { recursive: true });

    const store = new TinaStore({
      dbPath: ':memory:',
      dataDir: dir,
      transcriptsDir: path.join(dir, 'transcripts'),
    });
    const transcripts = new TranscriptStore(path.join(dir, 'transcripts'));
    const memory = new MemoryStore(dir);
    const eventBus = new DaemonEventBus();

    const failingAdapter: HarnessAdapter = {
      id: 'dsh',
      displayName: 'Failing dsh',
      async probe() {
        return {
          id: 'dsh',
          name: 'Failing dsh',
          binaryPath: '/mock/dsh',
          version: '1.0.0',
          available: true,
          capabilities: {
            nativeResume: true,
            hotModelSwitch: true,
            streaming: true,
            thinkingLevels: ['low', 'medium', 'high'],
            structuredEvents: true,
            worktreeAware: true,
          },
          models: [
            {
              id: 'example-dsh-model',
              harnessId: 'dsh',
              displayName: 'Example DSH Model',
              supportsThinking: true,
              defaultThinkingLevel: 'medium',
            },
          ],
          scannedAt: new Date().toISOString(),
        };
      },
      async listModels() {
        return (await this.probe()).models;
      },
      supportsNativeResume: () => true,
      async run() {
        return {
          events: (async function* () {
            yield { type: 'turn_started' as const };
            yield { type: 'error' as const, message: 'CLI error: simulated failure' };
          })(),
          abort: async () => undefined,
        };
      },
    };

    // agy is unavailable in emptyBinDir, while dsh is available -> createSession falls back automatically
    const unavailableAgy = createAgyAdapter({ searchPaths: [emptyBinDir] });
    const harnesses = new Map<HarnessId, HarnessAdapter>([
      ['agy', unavailableAgy],
      ['dsh', failingAdapter],
      ['mock', new MockHarnessAdapter({ id: 'mock' })],
    ]);

    const cp = new ControlPlane({
      store,
      transcripts,
      memory,
      eventBus,
      harnesses,
      scanOptions: { searchPaths: [emptyBinDir] },
    });

    const publishedEvents: Array<{ type: string; message?: string }> = [];
    eventBus.subscribe((env) => {
      publishedEvents.push({
        type: env.event.type,
        message: 'message' in env.event ? env.event.message : undefined,
      });
    });

    try {
      // bot_tina defaults to 'agy' which is unavailable -> must fall back to available 'dsh' + its valid model
      const session = await cp.createSession({ botId: TINA_SYSTEM_BOT_ID });
      expect(session.harnessId).toBe('dsh');
      expect(session.modelId).toBe('example-dsh-model');

      await expect(
        cp.sendMessage({ sessionId: session.id, prompt: 'Trigger error' }),
      ).rejects.toThrow('CLI error: simulated failure');

      // Error must be persisted in JSONL and visible via readActiveTurns
      const activeTurns = await transcripts.readActiveTurns(session.id);
      expect(
        activeTurns.some(
          (t) =>
            t.role === 'system' &&
            t.level === 'error' &&
            t.content === 'CLI error: simulated failure',
        ),
      ).toBe(true);

      // session.error event must be broadcast on eventBus
      expect(
        publishedEvents.some(
          (e) =>
            e.type === 'session.error' && e.message === 'CLI error: simulated failure',
        ),
      ).toBe(true);

      // switchHarness without explicit modelId must pick target harness's valid model
      const switched = await cp.switchHarness({
        sessionId: session.id,
        harnessId: 'mock',
      });
      expect(switched.session.harnessId).toBe('mock');
      expect(switched.session.modelId).toBe('mock-fast');
    } finally {
      store.close();
    }
  });

  it('persists builtin Tina systemPrompt via updateBot and injects it into buildTinaSystemPrompt', async () => {
    const dir = await makeTempDir();
    const store = new TinaStore({
      dbPath: ':memory:',
      dataDir: dir,
      transcriptsDir: path.join(dir, 'transcripts'),
    });

    try {
      const initial = store.getBot(TINA_SYSTEM_BOT_ID);
      expect(initial?.isSystem).toBe(true);
      expect(initial?.isBuiltin).toBe(true);

      const updated = store.updateBot({
        botId: TINA_SYSTEM_BOT_ID,
        defaultHarnessId: 'agy',
        defaultModelId: 'alpha-model',
        defaultThinkingLevel: 'high',
        systemPrompt: 'Summarize code changes in concise bullet points.',
      });
      expect(updated.defaultHarnessId).toBe('agy');
      expect(updated.defaultModelId).toBe('alpha-model');
      expect(updated.defaultThinkingLevel).toBe('high');
      expect(updated.systemPrompt).toBe('Summarize code changes in concise bullet points.');

      const prompt = buildTinaSystemPrompt({ bot: updated });
      expect(prompt).toContain('## Custom Persona & Instructions');
      expect(prompt).toContain('Summarize code changes in concise bullet points.');
    } finally {
      store.close();
    }
  });

  it('parses ACP notifications, auto-approves permissions, streams real-time events, and cancels cleanly on abort', async () => {
    // 1. Pure ACP update & permission selection unit checks
    expect(
      pickAcpPermissionOption({
        options: [
          { optionId: 'reject', kind: 'reject_once', name: 'Reject' },
          { optionId: 'allow_once_opt', kind: 'allow_once', name: 'Allow once' },
          { optionId: 'allow_always_opt', kind: 'allow_always', name: 'Allow always' },
        ],
      }),
    ).toBe('allow_always_opt');

    const acpState = createAcpParseState(1000);
    expect(
      parseAcpSessionUpdate(
        {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'Inspecting project files...' },
        },
        acpState,
        1100,
      ),
    ).toEqual([{ type: 'reasoning_delta', text: 'Inspecting project files...' }]);

    expect(
      parseAcpSessionUpdate(
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'call_1',
          name: 'run_command',
          title: 'ls -la',
          status: 'in_progress',
          rawInput: { CommandLine: 'ls -la' },
        },
        acpState,
        1200,
      ),
    ).toEqual([
      {
        type: 'tool_start',
        toolCallId: 'call_1',
        toolName: 'run_command',
        input: { CommandLine: 'ls -la' },
        inputSummary: 'ls -la',
      },
    ]);

    expect(
      parseAcpSessionUpdate(
        {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call_1',
          name: 'run_command',
          status: 'completed',
          rawOutput: { output: 'README.md\npackage.json' },
        },
        acpState,
        1450,
      ),
    ).toEqual([
      {
        type: 'tool_end',
        toolCallId: 'call_1',
        toolName: 'run_command',
        ok: true,
        output: { output: 'README.md\npackage.json' },
        outputSummary: 'README.md\npackage.json',
        durationMs: 250,
      },
    ]);

    expect(
      parseAcpSessionUpdate(
        {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Found 2 files.' },
        },
        acpState,
        1500,
      ),
    ).toEqual([{ type: 'text_delta', text: 'Found 2 files.' }]);

    // 2. End-to-end fake ACP stdio server via createAgyAdapter (initialize, set_model, permission auto-approve, streaming, resume, abort)
    const dir = await makeTempDir();
    const binDir = path.join(dir, 'bin');
    await fs.mkdir(binDir, { recursive: true });
    const rpcLogPath = path.join(dir, 'acp-rpc.log');
    const fakeAcpServerScript = path.join(dir, 'fake-acp-server.mjs');

    await fs.writeFile(
      fakeAcpServerScript,
      `
import fs from 'node:fs';
import readline from 'node:readline';

const logPath = ${JSON.stringify(rpcLogPath)};
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let activePromptId = null;

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  fs.appendFileSync(logPath, trimmed + '\\n');
  const msg = JSON.parse(trimmed);

  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'Mock ACP', version: '1.0.0' } } });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp_sess_1', models: { currentModelId: 'alpha-model-medium' } } });
    return;
  }
  if (msg.method === 'session/resume') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId, models: { currentModelId: 'alpha-model-high' } } });
    return;
  }
  if (msg.method === 'session/set_model') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/cancel') {
    if (activePromptId !== null) {
      send({ jsonrpc: '2.0', id: activePromptId, result: { stopReason: 'cancelled' } });
      activePromptId = null;
    }
    return;
  }
  if (msg.method === 'session/prompt') {
    const text = msg.params?.prompt?.[0]?.text ?? '';
    if (text.includes('HOLD_FOR_CANCEL')) {
      activePromptId = msg.id;
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Waiting...' } } } });
      return;
    }
    activePromptId = msg.id;
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Need to list files.' } } } });
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'run_command', status: 'in_progress', rawInput: { CommandLine: 'ls -la' } } } });
    send({ jsonrpc: '2.0', id: 9001, method: 'session/request_permission', params: { sessionId: msg.params.sessionId, options: [{ optionId: 'deny', kind: 'reject_once' }, { optionId: 'grant_once', kind: 'allow_once' }] } });
    return;
  }
  // Handle permission response from client
  if (msg.id === 9001 && msg.result?.outcome?.optionId === 'grant_once') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp_sess_1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'c1', name: 'run_command', status: 'completed', rawOutput: { output: 'alpha.txt' } } } });
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp_sess_1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done: alpha.txt' } } } });
    send({ jsonrpc: '2.0', id: activePromptId, result: { stopReason: 'end_turn', usage: { inputTokens: 200, outputTokens: 50, thoughtTokens: 88 } } });
    activePromptId = null;
  }
});
`,
      'utf8',
    );

    await fs.writeFile(
      path.join(binDir, 'agy'),
      [
        '#!/bin/sh',
        'if [ "$1" = "--version" ]; then echo "2.1.0-acp"; exit 0; fi',
        'if [ "$1" = "models" ]; then printf "alpha-model-high\\tAlpha Model (High)\\n"; exit 0; fi',
        `if [ "$1" = "acp" ]; then exec "${process.execPath}" "${fakeAcpServerScript}"; fi`,
        'exit 1',
      ].join('\n'),
      { mode: 0o755 },
    );

    const agyAdapter = createAgyAdapter({ searchPaths: [binDir] });
    const handle = await agyAdapter.run({
      sessionId: 'sess_acp_1',
      turnId: 'turn_acp_1',
      botId: TINA_SYSTEM_BOT_ID,
      itemId: null,
      prompt: 'List directory',
      modelId: 'alpha-model',
      thinkingLevel: 'high',
      cwd: dir,
      signal: new AbortController().signal,
    });

    const events = [];
    for await (const ev of handle.events) events.push(ev);

    expect(events.some((e) => e.type === 'turn_started' && e.externalSessionId === 'acp_sess_1')).toBe(true);
    expect(events.some((e) => e.type === 'reasoning_delta' && e.text === 'Need to list files.')).toBe(true);
    expect(
      events.some(
        (e) =>
          e.type === 'tool_start' &&
          e.toolCallId === 'c1' &&
          e.toolName === 'run_command' &&
          e.inputSummary === 'ls -la',
      ),
    ).toBe(true);
    expect(
      events.some(
        (e) =>
          e.type === 'tool_end' &&
          e.toolCallId === 'c1' &&
          e.ok === true &&
          e.outputSummary === 'alpha.txt',
      ),
    ).toBe(true);
    expect(events.some((e) => e.type === 'text_delta' && e.text === 'Done: alpha.txt')).toBe(true);
    expect(
      events.some(
        (e) => e.type === 'turn_completed' && e.thinkingTokens === 88 && typeof e.thinkingDurationMs === 'number',
      ),
    ).toBe(true);

    const loggedLines = (await fs.readFile(rpcLogPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    expect(loggedLines.some((m) => m.method === 'session/set_model' && m.params?.modelId === 'alpha-model-high')).toBe(true);
    expect(loggedLines.some((m) => m.id === 9001 && m.result?.outcome?.optionId === 'grant_once')).toBe(true);

    // Abort test: sends session/cancel and terminates cleanly
    const abortCtrl = new AbortController();
    const abortHandle = await agyAdapter.run({
      sessionId: 'sess_acp_1',
      turnId: 'turn_acp_2',
      botId: TINA_SYSTEM_BOT_ID,
      itemId: null,
      prompt: 'HOLD_FOR_CANCEL',
      modelId: 'alpha-model',
      thinkingLevel: 'high',
      externalSessionId: 'acp_sess_1',
      cwd: dir,
      signal: abortCtrl.signal,
    });
    const abortEvents = [];
    for await (const ev of abortHandle.events) {
      abortEvents.push(ev);
      if (ev.type === 'reasoning_delta') {
        await abortHandle.abort('user_stop');
      }
    }
    expect(abortEvents.some((e) => e.type === 'aborted')).toBe(true);
    const updatedLog = (await fs.readFile(rpcLogPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    expect(updatedLog.some((m) => m.method === 'session/resume' && m.params?.sessionId === 'acp_sess_1')).toBe(true);
    expect(updatedLog.some((m) => m.method === 'session/cancel' && m.params?.sessionId === 'acp_sess_1')).toBe(true);
  });

  it('parses agy stream-json tool_info/thinking_tokens, dsh callId/tool, codex & claude tools, and persists full metadata to JSONL', async () => {
    // 1. agy stream-json fallback: tool_info.parameters / output + usage.thinking_tokens
    const agyFallbackState: StreamParseState = {
      accumulatedText: '',
      emittedCompleted: false,
      emittedError: false,
      turnStartedAtMs: Date.now() - 1200,
    };
    const agyStart = parseAgyJsonLine(
      {
        event: 'step_update',
        step_update: {
          step_index: 1,
          tool_name: 'read_file',
          tool_call_id: 'tc_agy_1',
          state: 'RUNNING',
          tool_info: {
            parameters: { Path: '/workspace/app.ts' },
          },
        },
      },
      agyFallbackState,
    );
    expect(agyStart[0]).toMatchObject({
      type: 'tool_start',
      toolCallId: 'tc_agy_1',
      toolName: 'read_file',
      inputSummary: '/workspace/app.ts',
    });

    const agyEnd = parseAgyJsonLine(
      {
        event: 'step_update',
        step_update: {
          step_index: 1,
          tool_name: 'read_file',
          tool_call_id: 'tc_agy_1',
          state: 'DONE',
          tool_info: {
            output: 'export const ready = true;',
            duration_ms: 85,
          },
        },
      },
      agyFallbackState,
    );
    expect(agyEnd[0]).toMatchObject({
      type: 'tool_end',
      toolCallId: 'tc_agy_1',
      ok: true,
      outputSummary: 'export const ready = true;',
      durationMs: 85,
    });

    const agyRes = parseAgyJsonLine(
      {
        event: 'result',
        result: {
          conversation_id: 'conv_fallback',
          status: 'SUCCESS',
          response: 'All set.',
          usage: { input_tokens: 100, output_tokens: 20, thinking_tokens: 445 },
        },
      },
      agyFallbackState,
    );
    expect(agyRes.some((e) => e.type === 'usage' && e.thinkingTokens === 445)).toBe(true);
    const completedEv = agyRes.find((e) => e.type === 'turn_completed');
    expect(completedEv && completedEv.type === 'turn_completed' && completedEv.thinkingTokens).toBe(445);
    expect(completedEv && completedEv.type === 'turn_completed' && typeof completedEv.thinkingDurationMs).toBe('number');

    // 2. dsh real-time thinking + callId/tool/status
    const dshState: StreamParseState = {
      accumulatedText: '',
      emittedCompleted: false,
      emittedError: false,
    };
    expect(parseDshJsonLine({ type: 'thinking', text: 'Step 1 thought' }, dshState)).toEqual([
      { type: 'reasoning_delta', text: 'Step 1 thought' },
    ]);
    const dshToolStart = parseDshJsonLine(
      {
        type: 'tool_call',
        callId: 'call_dsh_1',
        tool: 'bash',
        input: { command: 'ls -la', description: 'List files' },
      },
      dshState,
    );
    expect(dshToolStart[0]).toMatchObject({
      type: 'tool_start',
      toolCallId: 'call_dsh_1',
      toolName: 'bash',
      inputSummary: 'ls -la',
    });
    const dshToolEnd = parseDshJsonLine(
      {
        type: 'tool_result',
        callId: 'call_dsh_1',
        status: 'completed',
        result: 'a.txt\nb.md',
        durationMs: 42,
      },
      dshState,
    );
    expect(dshToolEnd[0]).toMatchObject({
      type: 'tool_end',
      toolCallId: 'call_dsh_1',
      toolName: 'bash',
      ok: true,
      outputSummary: 'a.txt\nb.md',
      durationMs: 42,
    });
    expect(parseDshJsonLine({ type: 'thinking', text: 'Step 2 thought' }, dshState)).toEqual([
      { type: 'reasoning_delta', text: '\n\nStep 2 thought' },
    ]);

    // 3. codex mcp_tool_call & file_change + claude thinking/tool_use/tool_result
    const codexState: StreamParseState = {
      accumulatedText: '',
      emittedCompleted: false,
      emittedError: false,
    };
    expect(
      parseCodexJsonLine(
        {
          type: 'item.started',
          item: {
            id: 'mcp_1',
            type: 'mcp_tool_call',
            server: 'docs',
            tool: 'search',
            arguments: { query: 'ACP' },
          },
        },
        codexState,
      )[0],
    ).toMatchObject({
      type: 'tool_start',
      toolCallId: 'mcp_1',
      toolName: 'docs/search',
      inputSummary: 'ACP',
    });
    expect(
      parseCodexJsonLine(
        {
          type: 'item.completed',
          item: {
            id: 'mcp_1',
            type: 'mcp_tool_call',
            server: 'docs',
            tool: 'search',
            status: 'completed',
            result: { text: 'ACP spec matched' },
            duration_ms: 95,
          },
        },
        codexState,
      )[0],
    ).toMatchObject({
      type: 'tool_end',
      toolCallId: 'mcp_1',
      ok: true,
      outputSummary: 'ACP spec matched',
      durationMs: 95,
    });
    const codexFileChange = parseCodexJsonLine(
      {
        type: 'item.completed',
        item: {
          id: 'fc_1',
          type: 'file_change',
          status: 'completed',
          changes: [{ path: 'src/index.ts' }],
        },
      },
      codexState,
    );
    expect(codexFileChange.some((e) => e.type === 'tool_start' && e.inputSummary === 'src/index.ts')).toBe(true);
    expect(codexFileChange.some((e) => e.type === 'tool_end' && e.ok === true)).toBe(true);

    const claudeState: StreamParseState = {
      accumulatedText: '',
      emittedCompleted: false,
      emittedError: false,
    };
    const claudeAsst = parseClaudeJsonLine(
      {
        type: 'assistant',
        message: {
          content: [
            { type: 'thinking', thinking: 'Checking directory...' },
            { type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: 'README.md' } },
          ],
        },
      },
      claudeState,
    );
    expect(claudeAsst[0]).toEqual({ type: 'reasoning_delta', text: 'Checking directory...' });
    expect(claudeAsst[1]).toMatchObject({
      type: 'tool_start',
      toolCallId: 'tu_1',
      toolName: 'Read',
      inputSummary: 'README.md',
    });
    const claudeRes = parseClaudeJsonLine(
      {
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'tu_1', content: '# Tina', is_error: false },
          ],
        },
      },
      claudeState,
    );
    expect(claudeRes[0]).toMatchObject({
      type: 'tool_end',
      toolCallId: 'tu_1',
      toolName: 'Read',
      ok: true,
      outputSummary: '# Tina',
    });

    // 4. ControlPlane real-time EventBus delivery + full JSONL persistence & reload reconstruction
    const dir = await makeTempDir();
    const store = new TinaStore({
      dbPath: ':memory:',
      dataDir: dir,
      transcriptsDir: path.join(dir, 'transcripts'),
    });
    const transcripts = new TranscriptStore(path.join(dir, 'transcripts'));
    const memory = new MemoryStore(dir);
    const eventBus = new DaemonEventBus();
    const streamedEvents: Array<{ type: string; payload: Record<string, unknown> }> = [];
    eventBus.subscribe((env) => {
      streamedEvents.push({
        type: env.event.type,
        payload: env.event as unknown as Record<string, unknown>,
      });
    });

    const richAdapter: HarnessAdapter = {
      id: 'mock',
      displayName: 'Rich Stream Adapter',
      async probe() {
        return {
          id: 'mock',
          name: 'Rich Stream Adapter',
          binaryPath: '/mock/rich',
          version: '1.0.0',
          available: true,
          capabilities: {
            nativeResume: true,
            hotModelSwitch: true,
            streaming: true,
            thinkingLevels: ['low', 'medium', 'high'],
            structuredEvents: true,
            worktreeAware: true,
          },
          models: [
            {
              id: 'mock-pro',
              harnessId: 'mock',
              displayName: 'Mock Pro',
              supportsThinking: true,
              defaultThinkingLevel: 'high',
            },
          ],
          scannedAt: new Date().toISOString(),
        };
      },
      async listModels() {
        return (await this.probe()).models;
      },
      supportsNativeResume: () => true,
      async run() {
        return {
          events: (async function* () {
            yield { type: 'turn_started' as const, externalSessionId: 'ext_rich_1' };
            yield { type: 'reasoning_delta' as const, text: 'Let me check files first.' };
            yield {
              type: 'tool_start' as const,
              toolCallId: 'tool_rich_1',
              toolName: 'run_command',
              input: { CommandLine: 'ls -la' },
              inputSummary: 'ls -la',
            };
            yield {
              type: 'tool_end' as const,
              toolCallId: 'tool_rich_1',
              toolName: 'run_command',
              ok: true,
              output: { output: 'file1.ts\nfile2.ts' },
              outputSummary: 'file1.ts\nfile2.ts',
              durationMs: 145,
            };
            yield { type: 'text_delta' as const, text: 'Found 2 TypeScript files.' };
            yield {
              type: 'usage' as const,
              inputTokens: 120,
              outputTokens: 30,
              thinkingTokens: 320,
            };
            yield {
              type: 'turn_completed' as const,
              finalText: 'Found 2 TypeScript files.',
              externalSessionId: 'ext_rich_1',
              thinkingTokens: 320,
              thinkingDurationMs: 2400,
            };
          })(),
          abort: async () => undefined,
        };
      },
    };

    const cp = new ControlPlane({
      store,
      transcripts,
      memory,
      eventBus,
      harnesses: new Map<HarnessId, HarnessAdapter>([['mock', richAdapter]]),
    });

    try {
      const session = await cp.createSession({ botId: TINA_SYSTEM_BOT_ID, harnessId: 'mock' });
      await cp.sendMessage({ sessionId: session.id, prompt: 'Check files', cwd: dir });

      const toolCallEv = streamedEvents.find((e) => e.type === 'session.tool_call');
      const toolResultEv = streamedEvents.find((e) => e.type === 'session.tool_result');
      const completed = streamedEvents.find((e) => e.type === 'session.turn_completed');
      expect(toolCallEv?.payload['inputSummary']).toBe('ls -la');
      expect(toolResultEv?.payload['outputSummary']).toBe('file1.ts\nfile2.ts');
      expect(toolResultEv?.payload['durationMs']).toBe(145);
      expect(completed?.payload['thinkingTokens']).toBe(320);
      expect(completed?.payload['thinkingDurationMs']).toBe(2400);

      // Verify full JSONL reload reconstruction
      const reloaded = await transcripts.readActiveTurns(session.id);
      const asst = reloaded.find((t) => t.role === 'assistant');
      expect(asst?.reasoning).toBe('Let me check files first.');
      expect(asst?.thinkingTokens).toBe(320);
      expect(asst?.thinkingDurationMs).toBe(2400);
      expect(asst?.toolCalls).toEqual([
        expect.objectContaining({
          toolCallId: 'tool_rich_1',
          toolName: 'run_command',
          status: 'completed',
          ok: true,
          inputSummary: 'ls -la',
          outputSummary: 'file1.ts\nfile2.ts',
          durationMs: 145,
        }),
      ]);
    } finally {
      store.close();
    }
  });
});
