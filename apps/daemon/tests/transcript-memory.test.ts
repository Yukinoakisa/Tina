import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryStore } from '../src/storage/memory-store.js';
import { TranscriptStore } from '../src/storage/transcript-store.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tina-tm-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('TranscriptStore (append-only JSONL, rewind, fork)', () => {
  it('appends turns, rewinds non-destructively, and forks cleanly at a turn', async () => {
    const dir = await makeTempDir();
    const transcripts = new TranscriptStore(path.join(dir, 'transcripts'));

    await transcripts.append('sess_parent', {
      id: 'e1',
      sessionId: 'sess_parent',
      timestamp: '2026-12-31T00:00:00.000Z',
      type: 'turn_user',
      turnId: 'turn_1',
      content: 'Design storage layer',
    });
    await transcripts.append('sess_parent', {
      id: 'e2',
      sessionId: 'sess_parent',
      timestamp: '2026-12-31T00:00:01.000Z',
      type: 'turn_assistant',
      turnId: 'turn_1',
      content: 'Use SQLite WAL + JSONL + Markdown',
      harnessId: 'mock',
      modelId: 'mock-pro',
      thinkingLevel: 'medium',
    });
    await transcripts.append('sess_parent', {
      id: 'e3',
      sessionId: 'sess_parent',
      timestamp: '2026-12-31T00:00:02.000Z',
      type: 'turn_user',
      turnId: 'turn_2',
      content: 'Try experimental approach',
    });
    await transcripts.append('sess_parent', {
      id: 'e4',
      sessionId: 'sess_parent',
      timestamp: '2026-12-31T00:00:03.000Z',
      type: 'turn_assistant',
      turnId: 'turn_2',
      content: 'Experimental result',
      harnessId: 'mock',
      modelId: 'mock-pro',
      thinkingLevel: 'medium',
    });

    // Fork from turn_1 before rewinding
    const forkResult = await transcripts.fork({
      sourceSessionId: 'sess_parent',
      fromTurnId: 'turn_1',
      newSessionId: 'sess_child',
      botId: 'bot_tina',
      itemId: 'item_1',
    });
    expect(forkResult.copiedTurnCount).toBe(2);

    const childActive = await transcripts.readActiveTurns('sess_child');
    expect(childActive.map((t) => `${t.turnId}:${t.role}`)).toEqual([
      'turn_1:user',
      'turn_1:assistant',
    ]);

    // Rewind parent to turn_1 — audit raw events stay intact
    const afterRewind = await transcripts.rewind(
      'sess_parent',
      'turn_1',
      'Backtrack experimental approach',
    );
    expect(afterRewind.map((t) => `${t.turnId}:${t.role}`)).toEqual([
      'turn_1:user',
      'turn_1:assistant',
    ]);

    const rawParent = await transcripts.readRawEvents('sess_parent');
    expect(rawParent.some((e) => e.type === 'fork_marker')).toBe(true);
    expect(rawParent.some((e) => e.type === 'rewind_marker')).toBe(true);
    expect(rawParent.some((e) => e.type === 'turn_user' && e.turnId === 'turn_2')).toBe(
      true,
    );
  });
});

describe('MemoryStore (three-layer Markdown memory)', () => {
  it('reads, assembles, remembers with deduplication, and forgets entries across all 3 layers', async () => {
    const dir = await makeTempDir();
    const projectRoot = path.join(dir, 'sample-project');
    await fs.mkdir(projectRoot, { recursive: true });

    const memory = new MemoryStore(dir);

    await memory.write('bot_soul', 'You are a meticulous backend engineer.', {
      botSlug: 'builder',
    });

    const first = await memory.remember({
      layer: 'global',
      text: 'Prefer Warm Paper light theme by default.',
      date: '2026-12-31',
    });
    expect(first.added).toBe(true);
    expect(first.entry).toBe('- [2026-12-31] Prefer Warm Paper light theme by default.');

    // Duplicate (case & extra spaces) must be idempotently skipped
    const dup = await memory.remember({
      layer: 'global',
      text: '  prefer   warm paper light theme by default. ',
      date: '2026-12-31',
    });
    expect(dup.added).toBe(false);

    await memory.remember({
      layer: 'bot_memory',
      botSlug: 'builder',
      text: 'Always add indexes for foreign keys.',
      date: '2026-12-31',
    });
    await memory.remember({
      layer: 'project',
      projectId: 'proj_1',
      projectRoot,
      text: 'Run pnpm typecheck before pushing.',
      date: '2026-12-31',
    });

    const assembled = await memory.assembleContext({
      botSlug: 'builder',
      projectId: 'proj_1',
      projectRoot,
    });
    expect(assembled.context).toContain('# Global Memory');
    expect(assembled.context).toContain('# Bot Soul');
    expect(assembled.context).toContain('# Bot Memory');
    expect(assembled.context).toContain('# Project Context');
    expect(assembled.context).toContain('Prefer Warm Paper light theme by default.');
    expect(assembled.context).toContain('Always add indexes for foreign keys.');
    expect(assembled.context).toContain('Run pnpm typecheck before pushing.');

    const forgot = await memory.forget({
      layer: 'global',
      query: 'warm paper',
    });
    expect(forgot.removedCount).toBe(1);

    const afterForget = await memory.read('global');
    expect(afterForget.content.trim()).toBe('');
  });
});
