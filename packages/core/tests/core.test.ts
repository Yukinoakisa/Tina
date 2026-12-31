import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { describe, expect, it } from 'vitest';
import {
  SQLITE_PRAGMAS,
  createRpcError,
  createRpcSuccess,
  JsonRpcErrorCode,
  parseTranscriptJsonl,
  reconstructActiveTurns,
  resolveBotMemoryPaths,
  resolveGlobalMemoryPaths,
  resolveProjectMemoryPaths,
  schema,
  serializeTranscriptEntry,
  type TranscriptEntry,
} from '../src/index.js';

describe('@tina/core schema & primitives', () => {
  it('defines all 11 core SQLite tables with expected invariants', () => {
    expect(Object.keys(schema)).toHaveLength(11);
    expect(SQLITE_PRAGMAS).toContain('PRAGMA journal_mode = WAL;');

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
        modelId: 'claude-opus-4',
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
});
