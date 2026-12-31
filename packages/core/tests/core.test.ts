import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { describe, expect, it } from 'vitest';
import {
  buildTinaSystemPrompt,
  createRpcError,
  createRpcSuccess,
  formatCrossEngineHandoffPrompt,
  JsonRpcErrorCode,
  parseTranscriptJsonl,
  reconstructActiveTurns,
  resolveBotMemoryPaths,
  resolveGlobalMemoryPaths,
  resolveProjectMemoryPaths,
  schema,
  serializeTranscriptEntry,
  SQLITE_DDL_STATEMENTS,
  SQLITE_PRAGMAS,
  type TranscriptEntry,
} from '../src/index.js';

describe('@tina/core schema & primitives', () => {
  it('defines all 13 core SQLite tables (including item_events and settings), DDL statements, and key invariants', () => {
    expect(Object.keys(schema)).toHaveLength(13);
    expect(Object.keys(schema)).toContain('settings');
    expect(Object.keys(schema)).toContain('itemEvents');
    expect(SQLITE_PRAGMAS).toContain('PRAGMA journal_mode = WAL;');
    expect(SQLITE_DDL_STATEMENTS.length).toBeGreaterThanOrEqual(22);

    const itemEventsConfig = getTableConfig(schema.itemEvents);
    const itemEventCols = itemEventsConfig.columns.map((c) => c.name);
    expect(itemEventCols).toEqual(
      expect.arrayContaining([
        'id',
        'item_id',
        'kind',
        'author_role',
        'author_bot_id',
        'linked_session_id',
        'content',
        'metadata_json',
        'created_at',
      ]),
    );
    expect(
      itemEventsConfig.indexes.some(
        (idx) => idx.config.name === 'item_events_item_created_idx',
      ),
    ).toBe(true);

    const itemsConfig = getTableConfig(schema.items);
    const itemColumnNames = itemsConfig.columns.map((c) => c.name);
    expect(itemColumnNames).toContain('version');

    const sessionsConfig = getTableConfig(schema.sessions);
    const primaryUniqueIndex = sessionsConfig.indexes.find(
      (idx) => idx.config.name === 'sessions_primary_bot_item_uniq',
    );
    expect(primaryUniqueIndex).toBeDefined();
    expect(primaryUniqueIndex?.config.unique).toBe(true);

    const botHopsConfig = getTableConfig(schema.botHops);
    const hopItemCol = botHopsConfig.columns.find((c) => c.name === 'item_id');
    expect(hopItemCol?.notNull).toBe(true);
  });

  it('resolves three-layer Markdown memory paths cleanly', () => {
    const dataDir = '/tmp/tina-test-home';
    expect(resolveGlobalMemoryPaths(dataDir).memoryFile).toBe(
      '/tmp/tina-test-home/memory/global/MEMORY.md',
    );
    const botPaths = resolveBotMemoryPaths('tina', dataDir);
    expect(botPaths.soulFile).toBe('/tmp/tina-test-home/memory/bots/tina/SOUL.md');
    expect(botPaths.memoryFile).toBe('/tmp/tina-test-home/memory/bots/tina/MEMORY.md');

    const repoProjectPaths = resolveProjectMemoryPaths('proj-1', {
      projectRoot: '/tmp/sample-repo',
    });
    expect(repoProjectPaths.contextFile).toBe('/tmp/sample-repo/.tina/context.md');
  });

  it('reconstructs active turns across append-only rewind markers', () => {
    const entries: TranscriptEntry[] = [
      {
        id: 'e1',
        sessionId: 's1',
        timestamp: '2026-12-31T00:00:00.000Z',
        type: 'turn_user',
        turnId: 't1',
        content: 'First question',
      },
      {
        id: 'e2',
        sessionId: 's1',
        timestamp: '2026-12-31T00:00:01.000Z',
        type: 'turn_assistant',
        turnId: 't1',
        content: 'First answer',
        harnessId: 'claude',
        modelId: 'claude-opus-4-1',
        thinkingLevel: 'medium',
      },
      {
        id: 'e3',
        sessionId: 's1',
        timestamp: '2026-12-31T00:00:02.000Z',
        type: 'turn_user',
        turnId: 't2',
        content: 'Wrong branch',
      },
      {
        id: 'e4',
        sessionId: 's1',
        timestamp: '2026-12-31T00:00:03.000Z',
        type: 'rewind_marker',
        targetTurnId: 't1',
        reason: 'User rewound to t1',
      },
      {
        id: 'e5',
        sessionId: 's1',
        timestamp: '2026-12-31T00:00:04.000Z',
        type: 'turn_user',
        turnId: 't3',
        content: 'Corrected follow-up',
      },
    ];

    const raw = entries.map(serializeTranscriptEntry).join('');
    const parsed = parseTranscriptJsonl(raw);
    const active = reconstructActiveTurns(parsed);

    expect(active.map((t) => `${t.turnId}:${t.role}`)).toEqual([
      't1:user',
      't1:assistant',
      't3:user',
    ]);
  });

  it('builds valid JSON-RPC 2.0 responses', () => {
    const ok = createRpcSuccess(1, { ok: true });
    expect(ok).toEqual({ jsonrpc: '2.0', id: 1, result: { ok: true } });

    const err = createRpcError(
      2,
      JsonRpcErrorCode.OPTIMISTIC_LOCK_CONFLICT,
      'Version mismatch',
    );
    expect(err.error.code).toBe(-32002);
  });

  it('generates concise Tina coordinator system prompt with 3-layer memory and context', () => {
    const prompt = buildTinaSystemPrompt({
      bot: {
        name: 'Tina',
        slug: 'tina',
        role: 'coordinator',
        maxHops: 6,
        tokenBudget: 120_000,
      },
      project: {
        name: 'tina-ade',
        rootPath: '/tmp/tina-ade',
        defaultBranch: 'main',
      },
      item: {
        id: 'item_42',
        title: 'Build SQLite WAL store',
        status: 'in_progress',
        priority: 'high',
        summary: 'Implement 11 tables with optimistic locks',
      },
      availableSpecialists: [
        {
          id: 'bot_builder',
          slug: 'builder',
          name: 'Builder',
          description: 'TypeScript backend engineer',
        },
      ],
      memory: {
        globalMemory: '- [2026-12-31] Always run pnpm typecheck before commit.',
        botSoul: 'Calm, concise coordinator.',
        botMemory: '- [2026-12-31] Keep Needs you cards scoped to Items.',
        projectContext: 'Monorepo using pnpm workspace and Drizzle ORM.',
      },
    });

    expect(prompt).toContain('You are Tina, the built-in coordinator of Tina ADE.');
    expect(prompt).toContain('`item_id`');
    expect(prompt).toContain('Needs you');
    expect(prompt).toContain('item_42');
    expect(prompt).toContain('Always run pnpm typecheck before commit.');
    expect(prompt).toContain('Calm, concise coordinator.');
    expect(prompt).toContain('Monorepo using pnpm workspace and Drizzle ORM.');
    expect(prompt).toContain('Builder (`builder`');
    expect(prompt).toContain('Anti-Duplication Rules');
    expect(prompt).toContain('Async Delegation & Auto-Timeline Rules');
    expect(prompt).toContain('NEVER** manually call `items.addEvent` with `kind: "dispatched"`');
    expect(prompt).toContain('items.addEvent');
    expect(prompt).toContain('Local Control Plane HTTP JSON-RPC Quick Reference');
  });

  it('formats cross-engine handoff prompts with git state and turns', () => {
    const text = formatCrossEngineHandoffPrompt({
      sessionId: 'sess_1',
      previousHarnessId: 'agy',
      targetHarnessId: 'codex',
      worktreePath: '/tmp/worktree-1',
      branchName: 'feat/control-plane',
      gitStatusSummary: 'M src/server.ts',
      gitDiffStat: 'src/server.ts | 10 +++++++---',
      recentTurns: [
        {
          turnId: 't1',
          role: 'user',
          content: 'Add optimistic lock check',
          timestamp: '2026-12-31T00:00:00.000Z',
        },
      ],
      memory: {
        globalMemory: null,
        botSoul: null,
        botMemory: null,
        projectContext: null,
      },
      generatedAt: '2026-12-31T00:01:00.000Z',
    });

    expect(text).toContain('<tina_handoff from="agy" to="codex" session="sess_1">');
    expect(text).toContain('feat/control-plane');
    expect(text).toContain('M src/server.ts');
    expect(text).toContain('Add optimistic lock check');
  });

  it('preserves error-level system_note entries in reconstructActiveTurns while excluding them from handoff prompts', () => {
    const entries: TranscriptEntry[] = [
      {
        id: 'e1',
        sessionId: 's1',
        timestamp: '2026-12-31T00:00:00.000Z',
        type: 'turn_user',
        turnId: 't1',
        content: 'Hello',
      },
      {
        id: 'e2',
        sessionId: 's1',
        timestamp: '2026-12-31T00:00:01.000Z',
        type: 'system_note',
        level: 'info',
        message: 'Background info note',
      },
      {
        id: 'e3',
        sessionId: 's1',
        timestamp: '2026-12-31T00:00:02.000Z',
        type: 'system_note',
        level: 'error',
        message: 'error: invalid model selection',
      },
    ];

    const active = reconstructActiveTurns(
      parseTranscriptJsonl(entries.map(serializeTranscriptEntry).join('')),
    );
    expect(active).toHaveLength(2);
    expect(active[1]).toMatchObject({
      turnId: 'e3',
      role: 'system',
      level: 'error',
      content: 'error: invalid model selection',
    });

    const handoff = formatCrossEngineHandoffPrompt({
      sessionId: 's1',
      previousHarnessId: 'agy',
      targetHarnessId: 'dsh',
      worktreePath: null,
      branchName: null,
      gitStatusSummary: null,
      gitDiffStat: null,
      recentTurns: active,
      memory: {
        globalMemory: null,
        botSoul: null,
        botMemory: null,
        projectContext: null,
      },
      generatedAt: '2026-12-31T00:00:03.000Z',
    });
    expect(handoff).toContain('Hello');
    expect(handoff).not.toContain('invalid model selection');
  });

  it('preserves chronological multi-step turns on JSONL reload and synthesizes fallback steps for legacy transcripts', () => {
    const entries: TranscriptEntry[] = [
      // Legacy turn without persisted `steps` (reasoning + 2 tools, 1 failed)
      {
        id: 'e1',
        sessionId: 's1',
        timestamp: '2026-12-31T00:00:00.000Z',
        type: 'turn_user',
        turnId: 't_legacy',
        content: 'Check files',
      },
      {
        id: 'e2',
        sessionId: 's1',
        timestamp: '2026-12-31T00:00:01.000Z',
        type: 'tool_call',
        turnId: 't_legacy',
        toolCallId: 'tc_old_1',
        toolName: 'run_command',
        inputSummary: 'ls -la',
        rawInput: { cmd: 'ls -la' },
      },
      {
        id: 'e3',
        sessionId: 's1',
        timestamp: '2026-12-31T00:00:02.000Z',
        type: 'tool_result',
        turnId: 't_legacy',
        toolCallId: 'tc_old_1',
        toolName: 'run_command',
        ok: false,
        outputSummary: 'exit 1',
        durationMs: 120,
      },
      {
        id: 'e4',
        sessionId: 's1',
        timestamp: '2026-12-31T00:00:03.000Z',
        type: 'turn_assistant',
        turnId: 't_legacy',
        content: 'Legacy done',
        reasoning: 'Legacy thought',
        thinkingDurationMs: 650,
        harnessId: 'agy',
        modelId: 'alpha-pro',
        thinkingLevel: 'medium',
      },
      // Modern turn with 4 interleaved steps persisted directly
      {
        id: 'e5',
        sessionId: 's1',
        timestamp: '2026-12-31T00:01:00.000Z',
        type: 'turn_user',
        turnId: 't_steps',
        content: 'Inspect repo thoroughly',
      },
      {
        id: 'e6',
        sessionId: 's1',
        timestamp: '2026-12-31T00:01:05.000Z',
        type: 'turn_assistant',
        turnId: 't_steps',
        content: 'All checked.',
        reasoning: 'Round 1 thought\nRound 2 thought',
        thinkingDurationMs: 1800,
        steps: [
          {
            id: 'step_1',
            kind: 'thinking',
            content: 'Round 1 thought',
            startedAt: '2026-12-31T00:01:00.000Z',
            endedAt: '2026-12-31T00:01:00.700Z',
            durationMs: 700,
            status: 'completed',
          },
          {
            id: 'step_2',
            kind: 'tools',
            toolCalls: [
              {
                toolCallId: 'tc_1',
                toolName: 'run_command',
                status: 'completed',
                ok: true,
                inputSummary: 'ls -la',
                rawInput: { cmd: 'ls -la' },
                outputSummary: 'README.md',
                rawOutput: 'README.md',
                durationMs: 100,
              },
            ],
            startedAt: '2026-12-31T00:01:00.700Z',
            endedAt: '2026-12-31T00:01:00.800Z',
            durationMs: 100,
            status: 'completed',
          },
          {
            id: 'step_3',
            kind: 'thinking',
            content: 'Round 2 thought',
            startedAt: '2026-12-31T00:01:00.800Z',
            endedAt: '2026-12-31T00:01:01.900Z',
            durationMs: 1100,
            status: 'completed',
          },
          {
            id: 'step_4',
            kind: 'tools',
            toolCalls: [
              {
                toolCallId: 'tc_2',
                toolName: 'read_file',
                status: 'completed',
                ok: true,
                inputSummary: 'README.md',
                outputSummary: '# Tina',
                durationMs: 90,
              },
            ],
            startedAt: '2026-12-31T00:01:01.900Z',
            endedAt: '2026-12-31T00:01:02.000Z',
            durationMs: 100,
            status: 'completed',
          },
        ],
        harnessId: 'agy',
        modelId: 'alpha-pro',
        thinkingLevel: 'high',
      },
    ];

    const active = reconstructActiveTurns(
      parseTranscriptJsonl(entries.map(serializeTranscriptEntry).join('')),
    );

    const legacyTurn = active.find((t) => t.turnId === 't_legacy' && t.role === 'assistant');
    expect(legacyTurn?.steps).toHaveLength(2);
    expect(legacyTurn?.steps?.[0]).toMatchObject({
      id: 'step_1',
      kind: 'thinking',
      content: 'Legacy thought',
      durationMs: 650,
      status: 'completed',
    });
    expect(legacyTurn?.steps?.[1]).toMatchObject({
      id: 'step_2',
      kind: 'tools',
      status: 'failed',
      durationMs: 120,
    });

    const modernTurn = active.find((t) => t.turnId === 't_steps' && t.role === 'assistant');
    expect(modernTurn?.steps?.map((s) => `${s.id}:${s.kind}`)).toEqual([
      'step_1:thinking',
      'step_2:tools',
      'step_3:thinking',
      'step_4:tools',
    ]);
    expect(modernTurn?.steps?.[0]?.kind === 'thinking' && modernTurn.steps[0].content).toBe(
      'Round 1 thought',
    );
    expect(modernTurn?.steps?.[2]?.kind === 'thinking' && modernTurn.steps[2].content).toBe(
      'Round 2 thought',
    );
  });

  it('marks unfinished tool calls as interrupted (never completed) when reconstructing an aborted turn', () => {
    const entries: TranscriptEntry[] = [
      {
        id: 'e_abort_1',
        sessionId: 's_abort',
        timestamp: '2026-12-31T00:00:00.000Z',
        type: 'turn_user',
        turnId: 't_abort',
        content: 'Run long build',
      },
      {
        id: 'e_abort_2',
        sessionId: 's_abort',
        timestamp: '2026-12-31T00:00:01.000Z',
        type: 'tool_call',
        turnId: 't_abort',
        toolCallId: 'tc_running_only',
        toolName: 'run_command',
        inputSummary: 'sleep 60',
      },
      {
        id: 'e_abort_3',
        sessionId: 's_abort',
        timestamp: '2026-12-31T00:00:02.000Z',
        type: 'turn_assistant',
        turnId: 't_abort',
        content: '',
        harnessId: 'mock',
        modelId: 'mock-fast',
        thinkingLevel: 'medium',
        aborted: true,
      },
    ];

    const active = reconstructActiveTurns(
      parseTranscriptJsonl(entries.map(serializeTranscriptEntry).join('')),
    );
    const assistant = active.find((t) => t.role === 'assistant' && t.turnId === 't_abort');
    expect(assistant?.toolCalls?.[0]?.status).toBe('interrupted');
    expect(assistant?.toolCalls?.[0]?.ok).toBeUndefined();
    expect(assistant?.steps?.[0]).toMatchObject({
      kind: 'tools',
      status: 'interrupted',
    });
  });
});
