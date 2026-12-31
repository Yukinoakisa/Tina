import fs from 'node:fs/promises';
import path from 'node:path';
import {
  parseTranscriptJsonl,
  reconstructActiveTurns,
  serializeTranscriptEntry,
  TinaError,
  type ForkMarkerEntry,
  type RewindMarkerEntry,
  type SessionHeaderEntry,
  type TranscriptEntry,
  type TranscriptTurnSummary,
} from '@tina/core';
import { makeId } from './sqlite-store.js';

/**
 * Append-only JSONL transcript engine with per-session serialized atomic writes,
 * non-destructive rewind markers, and turn-level fork cloning.
 */
export class TranscriptStore {
  private readonly writeQueues = new Map<string, Promise<void>>();

  constructor(private readonly transcriptsDir: string) {}

  getFilePath(sessionId: string): string {
    return path.join(this.transcriptsDir, `${sessionId}.jsonl`);
  }

  async append(sessionId: string, entry: TranscriptEntry): Promise<void> {
    const filePath = this.getFilePath(sessionId);
    const line = serializeTranscriptEntry(entry);

    const prev = this.writeQueues.get(sessionId) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(async () => {
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        await fs.appendFile(filePath, line, 'utf8');
      });

    this.writeQueues.set(sessionId, next);
    await next;
  }

  async readRawEvents(sessionId: string): Promise<TranscriptEntry[]> {
    const pending = this.writeQueues.get(sessionId);
    if (pending) {
      await pending.catch(() => undefined);
    }

    const filePath = this.getFilePath(sessionId);
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      return parseTranscriptJsonl(raw);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      throw err;
    }
  }

  async readActiveTurns(sessionId: string): Promise<TranscriptTurnSummary[]> {
    const entries = await this.readRawEvents(sessionId);
    return reconstructActiveTurns(entries);
  }

  async rewind(
    sessionId: string,
    targetTurnId: string,
    reason?: string,
  ): Promise<TranscriptTurnSummary[]> {
    const active = await this.readActiveTurns(sessionId);
    const exists = active.some((turn) => turn.turnId === targetTurnId);
    if (!exists) {
      throw new TinaError(
        'NOT_FOUND',
        `Turn ${targetTurnId} not found in active history of session ${sessionId}`,
      );
    }

    const marker: RewindMarkerEntry = {
      id: makeId('evt'),
      sessionId,
      timestamp: new Date().toISOString(),
      type: 'rewind_marker',
      targetTurnId,
      ...(reason ? { reason } : {}),
    };

    await this.append(sessionId, marker);
    return this.readActiveTurns(sessionId);
  }

  async fork(input: {
    sourceSessionId: string;
    fromTurnId: string;
    newSessionId: string;
    botId: string;
    itemId: string | null;
  }): Promise<{ copiedTurnCount: number; childFilePath: string }> {
    const raw = await this.readRawEvents(input.sourceSessionId);
    const activeEntries = extractActiveTurnEntries(raw);

    let cutIndex = -1;
    for (let i = activeEntries.length - 1; i >= 0; i -= 1) {
      const entry = activeEntries[i];
      if (
        entry &&
        (entry.type === 'turn_user' || entry.type === 'turn_assistant') &&
        entry.turnId === input.fromTurnId
      ) {
        cutIndex = i;
        break;
      }
    }

    if (cutIndex === -1) {
      throw new TinaError(
        'NOT_FOUND',
        `Fork point turn ${input.fromTurnId} not found in active history of session ${input.sourceSessionId}`,
      );
    }

    const sliced = activeEntries.slice(0, cutIndex + 1);
    const now = new Date().toISOString();

    const forkMarker: ForkMarkerEntry = {
      id: makeId('evt'),
      sessionId: input.sourceSessionId,
      timestamp: now,
      type: 'fork_marker',
      fromTurnId: input.fromTurnId,
      childSessionId: input.newSessionId,
    };
    await this.append(input.sourceSessionId, forkMarker);

    const header: SessionHeaderEntry = {
      id: makeId('evt'),
      sessionId: input.newSessionId,
      timestamp: now,
      type: 'session_header',
      botId: input.botId,
      itemId: input.itemId,
      parentSessionId: input.sourceSessionId,
      forkFromTurnId: input.fromTurnId,
    };
    await this.append(input.newSessionId, header);

    for (const entry of sliced) {
      const cloned: TranscriptEntry = {
        ...entry,
        id: makeId('evt'),
        sessionId: input.newSessionId,
      };
      await this.append(input.newSessionId, cloned);
    }

    return {
      copiedTurnCount: sliced.length,
      childFilePath: this.getFilePath(input.newSessionId),
    };
  }
}

function extractActiveTurnEntries(
  entries: readonly TranscriptEntry[],
): TranscriptEntry[] {
  const active: TranscriptEntry[] = [];

  for (const entry of entries) {
    if (
      entry.type === 'turn_user' ||
      entry.type === 'turn_assistant' ||
      entry.type === 'tool_call' ||
      entry.type === 'tool_result'
    ) {
      active.push(entry);
    } else if (entry.type === 'rewind_marker') {
      let cutIndex = -1;
      for (let i = active.length - 1; i >= 0; i -= 1) {
        const current = active[i];
        if (current && 'turnId' in current && current.turnId === entry.targetTurnId) {
          cutIndex = i;
          break;
        }
      }
      if (cutIndex >= 0) {
        active.splice(cutIndex + 1);
      }
    }
  }

  return active;
}
