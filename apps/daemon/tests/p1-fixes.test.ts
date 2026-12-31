import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  JsonRpcErrorCode,
  reconstructActiveTurns,
  TINA_SYSTEM_BOT_ID,
  type HarnessAdapter,
  type HarnessDescriptor,
  type HarnessId,
  type HarnessRunHandle,
  type HarnessRunInput,
  type HarnessStreamEvent,
} from '@tina/core';
import { loadDaemonConfig } from '../src/config.js';
import { MockHarnessAdapter } from '../src/harness/adapters.js';
import { TinaDaemon } from '../src/server.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'tina-p1-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

class SlowToolHarnessAdapter implements HarnessAdapter {
  readonly id: HarnessId = 'mock';
  readonly displayName = 'Slow Tool Harness';

  async probe(): Promise<HarnessDescriptor> {
    return {
      id: this.id,
      name: this.displayName,
      binaryPath: '/mock/bin/slow-tool',
      version: '1.0.0',
      available: true,
      capabilities: {
        nativeResume: false,
        hotModelSwitch: false,
        streaming: true,
        thinkingLevels: ['medium'],
        structuredEvents: true,
        worktreeAware: false,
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
        id: 'mock-tool',
        displayName: 'Mock Tool',
        harnessId: this.id,
        supportsThinking: true,
      },
    ];
  }

  async run(input: HarnessRunInput): Promise<HarnessRunHandle> {
    let aborted = false;
    let releaseWait: (() => void) | null = null;

    async function* stream(): AsyncGenerator<HarnessStreamEvent> {
      yield { type: 'turn_started', externalSessionId: 'ext_p1_slow' };
      yield { type: 'reasoning_delta', text: 'Inspecting project files...' };
      yield {
        type: 'tool_start',
        toolCallId: 'tc_done_1',
        toolName: 'read_file',
        inputSummary: 'README.md',
      };
      yield {
        type: 'tool_end',
        toolCallId: 'tc_done_1',
        toolName: 'read_file',
        ok: true,
        outputSummary: '# Tina',
        durationMs: 25,
      };
      yield {
        type: 'tool_start',
        toolCallId: 'tc_hanging_2',
        toolName: 'run_command',
        inputSummary: 'sleep 60',
      };

      await new Promise<void>((resolve) => {
        releaseWait = resolve;
        if (aborted || input.signal?.aborted) {
          resolve();
          return;
        }
        input.signal?.addEventListener('abort', () => resolve(), { once: true });
      });

      yield { type: 'aborted', reason: 'user_stop' };
    }

    return {
      events: stream(),
      async abort() {
        aborted = true;
        releaseWait?.();
      },
    };
  }
}

describe('P1 #6, #7, #8 backend guarantees', () => {
  it('deduplicates concurrent cold-start Tina · Main creation so an empty DB yields strictly 1 session', async () => {
    const dir = await makeTempDir();
    const cfg = loadDaemonConfig({ TINA_DATA_DIR: dir, TINA_HTTP_PORT: '0' });
    const daemon = new TinaDaemon(cfg, {
      harnesses: new Map<HarnessId, HarnessAdapter>([
        ['mock', new MockHarnessAdapter({ id: 'mock' })],
      ]),
    });

    try {
      const [s1, s2, s3] = await Promise.all([
        daemon.services.controlPlane.createSession({
          botId: TINA_SYSTEM_BOT_ID,
          kind: 'bot_main',
          title: 'Tina · Main',
          harnessId: 'mock',
          modelId: 'mock-fast',
        }),
        daemon.services.controlPlane.createSession({
          botId: TINA_SYSTEM_BOT_ID,
          kind: 'bot_main',
          title: 'Tina · Main',
          harnessId: 'mock',
          modelId: 'mock-fast',
        }),
        daemon.services.controlPlane.createSession({
          botId: TINA_SYSTEM_BOT_ID,
          kind: 'bot_main',
          title: 'Tina · Main',
          harnessId: 'mock',
          modelId: 'mock-fast',
        }),
      ]);

      expect(s1.id).toBe(s2.id);
      expect(s2.id).toBe(s3.id);

      const allMain = daemon.services.store.listSessions({
        botId: TINA_SYSTEM_BOT_ID,
        kind: 'bot_main',
      });
      expect(allMain).toHaveLength(1);
      expect(allMain[0]?.title).toBe('Tina · Main');
    } finally {
      await daemon.stop();
    }
  });

  it('validates attachment paths in sessions.send (rejects missing, relative, directory, restricted, and >20MB files)', async () => {
    const dir = await makeTempDir();
    const cfg = loadDaemonConfig({ TINA_DATA_DIR: dir, TINA_HTTP_PORT: '0' });
    const daemon = new TinaDaemon(cfg, {
      harnesses: new Map<HarnessId, HarnessAdapter>([
        ['mock', new MockHarnessAdapter({ id: 'mock' })],
      ]),
    });

    try {
      const session = daemon.services.store.createSession({
        botId: TINA_SYSTEM_BOT_ID,
        kind: 'bot_main',
        title: 'Attachment Validation',
        harnessId: 'mock',
        modelId: 'mock-fast',
      });

      const validFile = path.join(dir, 'notes.txt');
      await fs.writeFile(validFile, 'valid attachment body', 'utf8');

      const oversizedFile = path.join(dir, 'huge.bin');
      await fs.writeFile(oversizedFile, Buffer.alloc(21 * 1024 * 1024));

      // 1. Bare relative filename rejected
      const relRes = await daemon.router.dispatch({
        jsonrpc: '2.0',
        id: 'att-1',
        method: 'sessions.send',
        params: {
          sessionId: session.id,
          prompt: 'Check this file',
          attachments: [{ path: 'notes.txt' }],
        },
      });
      expect('error' in relRes).toBe(true);
      if ('error' in relRes) {
        expect(relRes.error.code).toBe(JsonRpcErrorCode.INVALID_PARAMS);
      }

      // 2. Non-existent absolute file rejected
      const missingRes = await daemon.router.dispatch({
        jsonrpc: '2.0',
        id: 'att-2',
        method: 'sessions.send',
        params: {
          sessionId: session.id,
          prompt: 'Check missing file',
          attachments: [{ path: path.join(dir, 'does-not-exist.txt') }],
        },
      });
      expect('error' in missingRes).toBe(true);
      if ('error' in missingRes) {
        expect(missingRes.error.code).toBe(JsonRpcErrorCode.INVALID_PARAMS);
      }

      // 3. Directory path rejected
      const dirRes = await daemon.router.dispatch({
        jsonrpc: '2.0',
        id: 'att-3',
        method: 'sessions.send',
        params: {
          sessionId: session.id,
          prompt: 'Check directory',
          attachments: [{ path: dir }],
        },
      });
      expect('error' in dirRes).toBe(true);
      if ('error' in dirRes) {
        expect(dirRes.error.code).toBe(JsonRpcErrorCode.INVALID_PARAMS);
      }

      // 4. Restricted /etc/hosts rejected with FORBIDDEN
      const restrictedRes = await daemon.router.dispatch({
        jsonrpc: '2.0',
        id: 'att-4',
        method: 'sessions.send',
        params: {
          sessionId: session.id,
          prompt: 'Read hosts',
          attachments: [{ path: '/etc/hosts' }],
        },
      });
      expect('error' in restrictedRes).toBe(true);
      if ('error' in restrictedRes) {
        expect(restrictedRes.error.code).toBe(JsonRpcErrorCode.FORBIDDEN);
      }

      // 5. >20MB file rejected
      const hugeRes = await daemon.router.dispatch({
        jsonrpc: '2.0',
        id: 'att-5',
        method: 'sessions.send',
        params: {
          sessionId: session.id,
          prompt: 'Attach huge binary',
          attachments: [{ path: oversizedFile }],
        },
      });
      expect('error' in hugeRes).toBe(true);
      if ('error' in hugeRes) {
        expect(hugeRes.error.code).toBe(JsonRpcErrorCode.INVALID_PARAMS);
      }

      // 6. Existing readable regular file <=20MB succeeds
      const okRes = await daemon.router.dispatch({
        jsonrpc: '2.0',
        id: 'att-6',
        method: 'sessions.send',
        params: {
          sessionId: session.id,
          prompt: 'Inspect valid file',
          attachments: [{ path: validFile }],
        },
      });
      expect('result' in okRes).toBe(true);
    } finally {
      await daemon.stop();
    }
  });

  it('persists unfinished tool calls as interrupted (never completed) when user clicks Stop mid-execution', async () => {
    const dir = await makeTempDir();
    const cfg = loadDaemonConfig({ TINA_DATA_DIR: dir, TINA_HTTP_PORT: '0' });
    const daemon = new TinaDaemon(cfg, {
      harnesses: new Map<HarnessId, HarnessAdapter>([
        ['mock', new SlowToolHarnessAdapter()],
      ]),
    });

    try {
      const session = daemon.services.store.createSession({
        botId: TINA_SYSTEM_BOT_ID,
        kind: 'bot_main',
        title: 'Interrupted Tool Test',
        harnessId: 'mock',
        modelId: 'mock-tool',
      });

      let sawHangingTool = false;
      const unsub = daemon.services.eventBus.subscribe((env) => {
        if (
          env.event.type === 'session.tool_call' &&
          env.event.toolCallId === 'tc_hanging_2'
        ) {
          sawHangingTool = true;
        }
      });

      const sendPromise = daemon.services.controlPlane.sendMessage({
        sessionId: session.id,
        prompt: 'Run tools then stop',
      });

      const deadline = Date.now() + 3000;
      while (!sawHangingTool && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(sawHangingTool).toBe(true);

      await daemon.services.controlPlane.stopSession(session.id, 'user_stop');
      const result = await sendPromise;
      unsub();

      expect(result.turn?.aborted).toBe(true);

      // Verify persisted JSONL + reconstructActiveTurns mark tc_done_1=completed and tc_hanging_2=interrupted
      const rawEntries = await daemon.services.transcripts.readRawEvents(session.id);
      const reconstructed = reconstructActiveTurns(rawEntries);
      const assistantTurn = reconstructed.find((t) => t.role === 'assistant');
      expect(assistantTurn).toBeDefined();
      expect(assistantTurn?.aborted).toBe(true);

      const tc1 = assistantTurn?.toolCalls?.find((c) => c.toolCallId === 'tc_done_1');
      const tc2 = assistantTurn?.toolCalls?.find((c) => c.toolCallId === 'tc_hanging_2');
      expect(tc1?.status).toBe('completed');
      expect(tc2?.status).toBe('interrupted');
      expect(tc2?.ok).toBeUndefined();

      const toolsStep = assistantTurn?.steps?.find((s) => s.kind === 'tools');
      expect(toolsStep).toBeDefined();
      expect(toolsStep?.status).toBe('interrupted');
      if (toolsStep?.kind === 'tools') {
        const stepTc2 = toolsStep.toolCalls.find((c) => c.toolCallId === 'tc_hanging_2');
        expect(stepTc2?.status).toBe('interrupted');
      }
    } finally {
      await daemon.stop();
    }
  });
});
