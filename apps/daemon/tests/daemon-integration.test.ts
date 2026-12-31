import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  JsonRpcErrorCode,
  TINA_SYSTEM_BOT_ID,
  type DaemonEventEnvelope,
  type HarnessAdapter,
  type HarnessId,
  type JsonRpcResponse,
} from '@tina/core';
import { loadDaemonConfig } from '../src/config.js';
import { MockHarnessAdapter } from '../src/harness/adapters.js';
import { TinaDaemon } from '../src/server.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tina-daemon-int-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

function callUnixRpc<R = unknown>(
  socketPath: string,
  method: string,
  params?: unknown,
): Promise<JsonRpcResponse<R>> {
  return new Promise((resolve, reject) => {
    const client = net.createConnection(socketPath);
    let buffer = '';
    client.setEncoding('utf8');
    client.on('connect', () => {
      client.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 'uds-1', method, params })}\n`,
      );
    });
    client.on('data', (chunk: string) => {
      buffer += chunk;
      const idx = buffer.indexOf('\n');
      if (idx !== -1) {
        const line = buffer.slice(0, idx);
        client.end();
        resolve(JSON.parse(line) as JsonRpcResponse<R>);
      }
    });
    client.on('error', reject);
  });
}

async function callHttpRpc<R = unknown>(
  baseUrl: string,
  method: string,
  params?: unknown,
  authToken?: string,
): Promise<JsonRpcResponse<R>> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (authToken) {
    headers['authorization'] = `Bearer ${authToken}`;
  }
  const res = await fetch(`${baseUrl}/rpc`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 'http-1', method, params }),
  });
  return (await res.json()) as JsonRpcResponse<R>;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('TinaDaemon end-to-end integration', () => {
  it('serves Unix Domain Socket, HTTP JSON-RPC, SSE, and WebSocket event streams', async () => {
    const dir = await makeTempDir();
    const cfg = loadDaemonConfig({
      TINA_HOME: dir,
      TINA_HTTP_PORT: '0',
    });

    const harnesses = new Map<HarnessId, HarnessAdapter>([
      ['mock', new MockHarnessAdapter({ id: 'mock' })],
    ]);
    const daemon = new TinaDaemon(cfg, { harnesses });
    await daemon.start();

    try {
      // 1. Unix Socket RPC
      const udsPing = await callUnixRpc<{ ok: boolean }>(cfg.socketPath, 'daemon.ping');
      expect('result' in udsPing && udsPing.result.ok).toBe(true);

      // 2. HTTP JSON-RPC
      const httpInfo = await callHttpRpc<{ wsUrl: string; httpUrl: string }>(
        daemon.httpTransport.baseUrl,
        'daemon.info',
        undefined,
        daemon.authToken,
      );
      expect('result' in httpInfo).toBe(true);
      const wsUrl = 'result' in httpInfo ? httpInfo.result.wsUrl : '';
      expect(wsUrl).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/ws$/);

      // 3. Connect WebSocket & SSE listeners before dispatching work
      const wsEvents: DaemonEventEnvelope[] = [];
      const ws = new WebSocket(`${wsUrl}?token=${encodeURIComponent(daemon.authToken)}`);
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString('utf8')) as {
          kind?: string;
          envelope?: DaemonEventEnvelope;
        };
        if (msg.kind === 'event' && msg.envelope) {
          wsEvents.push(msg.envelope);
        }
      });

      const sseController = new AbortController();
      const sseRes = await fetch(`${daemon.httpTransport.baseUrl}/events`, {
        headers: { authorization: `Bearer ${daemon.authToken}` },
        signal: sseController.signal,
      });
      expect(sseRes.status).toBe(200);
      const sseReader = sseRes.body?.getReader();

      // Create an item and dispatch a turn over HTTP RPC
      const createdItemRes = await callHttpRpc<{ item: { id: string; version: number } }>(
        daemon.httpTransport.baseUrl,
        'items.create',
        { title: 'Verify dual transport' },
        daemon.authToken,
      );
      expect('result' in createdItemRes).toBe(true);
      const itemId = 'result' in createdItemRes ? createdItemRes.result.item.id : '';

      const dispatchRes = await callHttpRpc<{
        session: { id: string };
        turn: { text: string };
      }>(
        daemon.httpTransport.baseUrl,
        'sessions.dispatch',
        {
          botId: TINA_SYSTEM_BOT_ID,
          itemId,
          harnessId: 'mock',
          modelId: 'mock-fast',
          prompt: 'Hello Tina',
          wait: true,
        },
        daemon.authToken,
      );
      expect('result' in dispatchRes).toBe(true);
      if ('result' in dispatchRes) {
        expect(dispatchRes.result.turn.text).toContain('Ack: Hello Tina');
      }

      // Wait briefly for SSE & WS delivery
      await new Promise((r) => setTimeout(r, 40));

      expect(wsEvents.some((e) => e.event.type === 'item.created')).toBe(true);
      expect(wsEvents.some((e) => e.event.type === 'session.delta')).toBe(true);
      expect(wsEvents.some((e) => e.event.type === 'session.turn_completed')).toBe(true);

      // Verify SSE stream received event payload
      const sseChunk = await sseReader?.read();
      const sseText = new TextDecoder().decode(sseChunk?.value);
      expect(sseText).toContain('connected');

      sseController.abort();
      ws.close();
    } finally {
      await daemon.stop();
    }
  });

  it('enforces mandatory item_id, trips cross-bot hop depth & token budget circuit breakers, and syncs Needs you approvals', async () => {
    const dir = await makeTempDir();
    const cfg = loadDaemonConfig({ TINA_HOME: dir, TINA_HTTP_PORT: '0' });
    const harnesses = new Map<HarnessId, HarnessAdapter>([
      [
        'mock',
        new MockHarnessAdapter({
          id: 'mock',
          responder: () => ({
            chunks: ['hop-ok'],
            inputTokens: 400,
            outputTokens: 200,
          }),
        }),
      ],
    ]);
    const daemon = new TinaDaemon(cfg, { harnesses });

    try {
      const botA = daemon.services.store.createBot({
        slug: 'architect',
        name: 'Architect',
        defaultHarnessId: 'mock',
        maxHops: 2,
        tokenBudget: 1500,
      });
      const botB = daemon.services.store.createBot({
        slug: 'engineer',
        name: 'Engineer',
        defaultHarnessId: 'mock',
      });
      const item = daemon.services.store.createItem({ title: 'Guardrail check' });
      const { session: fromSession } = daemon.services.store.upsertPrimarySession(
        botA.id,
        item.id,
      );

      // 1. Missing itemId must be rejected immediately
      const missingRes = await daemon.router.dispatch({
        jsonrpc: '2.0',
        id: 'hop-err',
        method: 'bots.hop',
        params: {
          itemId: '',
          fromBotId: botA.id,
          toBotId: botB.id,
          fromSessionId: fromSession.id,
          reason: 'Should fail without itemId',
        },
      });
      expect('error' in missingRes).toBe(true);
      if ('error' in missingRes) {
        expect(missingRes.error.code).toBe(JsonRpcErrorCode.INVALID_PARAMS);
      }

      // 2. Hop #1 (600 tokens) and Hop #2 (1200 tokens) succeed
      const hop1 = await daemon.services.controlPlane.hopBot({
        itemId: item.id,
        fromBotId: botA.id,
        toBotId: botB.id,
        fromSessionId: fromSession.id,
        reason: 'Step 1',
        prompt: 'Do step 1',
      });
      expect(hop1.tripped).toBe(false);

      const hop2 = await daemon.services.controlPlane.hopBot({
        itemId: item.id,
        fromBotId: botA.id,
        toBotId: botB.id,
        fromSessionId: fromSession.id,
        reason: 'Step 2',
        prompt: 'Do step 2',
      });
      expect(hop2.tripped).toBe(false);

      // 3. Hop #3 exceeds maxHops (2) -> circuit breaker trips, creates Needs you approval, sets Item status to needs_you
      const hop3 = await daemon.services.controlPlane.hopBot({
        itemId: item.id,
        fromBotId: botA.id,
        toBotId: botB.id,
        fromSessionId: fromSession.id,
        reason: 'Step 3 exceeds depth',
        prompt: 'Should be blocked',
      });
      expect(hop3.tripped).toBe(true);
      expect(hop3.hop.status).toBe('tripped');
      expect(hop3.approval?.kind).toBe('circuit_breaker');
      expect(daemon.services.store.getItem(item.id)?.status).toBe('needs_you');

      // Resolve Needs you approval -> Item returns to in_progress
      const resolved = daemon.services.controlPlane.resolveApproval({
        approvalId: hop3.approval!.id,
        selectedOptionId: 'escalate_tina',
        userNote: 'Tina will wrap up',
      });
      expect(resolved.approval.status).toBe('resolved');
      expect(resolved.item.status).toBe('in_progress');

      // 4. Token budget breaker check on a fresh item
      const budgetItem = daemon.services.store.createItem({ title: 'Budget check' });
      const { session: budgetSession } = daemon.services.store.upsertPrimarySession(
        botA.id,
        budgetItem.id,
      );
      const budgetTrip = await daemon.services.controlPlane.hopBot({
        itemId: budgetItem.id,
        fromBotId: botA.id,
        toBotId: botB.id,
        fromSessionId: budgetSession.id,
        reason: 'Large context hop',
        maxHops: 10,
        tokenBudget: 500,
        tokensHint: 900,
      });
      expect(budgetTrip.tripped).toBe(true);
      expect(budgetTrip.approval?.prompt).toContain('token budget exceeded');
      expect(daemon.services.store.getItem(budgetItem.id)?.status).toBe('needs_you');
    } finally {
      await daemon.stop();
    }
  });

  it('atomically stops a real running subprocess and leaves DB + JSONL consistent with zero orphan process', async () => {
    const dir = await makeTempDir();
    const cfg = loadDaemonConfig({ TINA_HOME: dir, TINA_HTTP_PORT: '0' });
    const subprocessAdapter = new MockHarnessAdapter({
      id: 'mock',
      spawnRealSubprocess: true,
      subprocessHoldMs: 30_000,
    });
    const harnesses = new Map<HarnessId, HarnessAdapter>([['mock', subprocessAdapter]]);
    const daemon = new TinaDaemon(cfg, { harnesses });

    try {
      const item = daemon.services.store.createItem({ title: 'Atomic stop test' });
      const { session } = daemon.services.store.upsertPrimarySession(
        TINA_SYSTEM_BOT_ID,
        item.id,
        { harnessId: 'mock', modelId: 'mock-fast' },
      );

      const events: DaemonEventEnvelope[] = [];
      const unsub = daemon.services.eventBus.subscribe((env) => events.push(env));

      // Launch turn in background (spawns a real Node child process)
      const turnPromise = daemon.services.controlPlane.executeTurn({
        session,
        prompt: 'Long running job',
        cwd: dir,
      });

      // Wait until worker is running and has a real OS PID
      let runningWorkerPid: number | null = null;
      let workerId: string | null = null;
      for (let i = 0; i < 40; i += 1) {
        const workers = daemon.services.store.listWorkers({ sessionId: session.id });
        if (workers[0]?.pid) {
          runningWorkerPid = workers[0].pid;
          workerId = workers[0].id;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }

      expect(runningWorkerPid).not.toBeNull();
      expect(isProcessAlive(runningWorkerPid!)).toBe(true);

      // Atomically stop the session
      const stopRes = await daemon.services.controlPlane.stopSession(
        session.id,
        'user_clicked_stop',
      );
      expect(stopRes.stopped).toBe(true);
      expect(stopRes.workerIds).toContain(workerId);

      const turnResult = await turnPromise;
      expect(turnResult.aborted).toBe(true);

      // Verify OS child process is truly terminated
      await new Promise((r) => setTimeout(r, 50));
      expect(isProcessAlive(runningWorkerPid!)).toBe(false);

      // Verify DB consistency
      const workerAfter = daemon.services.store.getWorker(workerId!);
      expect(workerAfter?.status).toBe('cancelled');
      expect(workerAfter?.finishedAt).not.toBeNull();

      const sessionAfter = daemon.services.store.getSession(session.id);
      expect(sessionAfter?.status).toBe('aborted');

      // Verify JSONL consistency & broadcast events
      const rawEvents = await daemon.services.transcripts.readRawEvents(session.id);
      expect(
        rawEvents.some(
          (e) => e.type === 'system_note' && e.message.includes('cancelled'),
        ),
      ).toBe(true);
      expect(
        rawEvents.some((e) => e.type === 'turn_assistant' && e.aborted === true),
      ).toBe(true);
      expect(events.some((e) => e.event.type === 'session.aborted')).toBe(true);

      unsub();
    } finally {
      await daemon.stop();
    }
  });

  it('atomically stops an active running process and releases run locks before sessions.delete removes the session', async () => {
    const dir = await makeTempDir();
    const cfg = loadDaemonConfig({ TINA_HOME: dir, TINA_HTTP_PORT: '0' });
    const subprocessAdapter = new MockHarnessAdapter({
      id: 'mock',
      spawnRealSubprocess: true,
      subprocessHoldMs: 30_000,
    });
    const harnesses = new Map<HarnessId, HarnessAdapter>([['mock', subprocessAdapter]]);
    const daemon = new TinaDaemon(cfg, { harnesses });
    await daemon.start();

    try {
      const createdRes = await callHttpRpc<{ session: { id: string } }>(
        daemon.httpTransport.baseUrl,
        'sessions.create',
        {
          botId: TINA_SYSTEM_BOT_ID,
          kind: 'bot_main',
          title: 'Running session to delete',
          harnessId: 'mock',
          modelId: 'mock-fast',
        },
        daemon.authToken,
      );
      expect('result' in createdRes).toBe(true);
      const sessionId = 'result' in createdRes ? createdRes.result.session.id : '';
      const session = daemon.services.store.getSession(sessionId)!;

      const events: DaemonEventEnvelope[] = [];
      const unsub = daemon.services.eventBus.subscribe((env) => events.push(env));

      const turnPromise = daemon.services.controlPlane.executeTurn({
        session,
        prompt: 'Long running turn before delete',
        cwd: dir,
      });

      let runningWorkerPid: number | null = null;
      for (let i = 0; i < 40; i += 1) {
        const workers = daemon.services.store.listWorkers({ sessionId });
        if (workers[0]?.pid) {
          runningWorkerPid = workers[0].pid;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }

      expect(runningWorkerPid).not.toBeNull();
      expect(isProcessAlive(runningWorkerPid!)).toBe(true);
      expect(daemon.services.controlPlane.hasActiveRun(sessionId)).toBe(true);

      // Delete the running session via RPC -> must atomically stop child process tree, release lock, then delete row
      const deleteRes = await callHttpRpc<{ deleted: boolean }>(
        daemon.httpTransport.baseUrl,
        'sessions.delete',
        { sessionId },
        daemon.authToken,
      );
      expect('result' in deleteRes && deleteRes.result.deleted).toBe(true);

      const turnResult = await turnPromise;
      expect(turnResult.aborted).toBe(true);

      await new Promise((r) => setTimeout(r, 50));
      expect(isProcessAlive(runningWorkerPid!)).toBe(false);
      expect(daemon.services.controlPlane.hasActiveRun(sessionId)).toBe(false);
      expect(daemon.services.store.getSession(sessionId)).toBeNull();
      expect(daemon.services.store.listWorkers({ sessionId })).toHaveLength(0);
      expect(
        events.some(
          (e) =>
            e.event.type === 'session.aborted' &&
            e.event.sessionId === sessionId &&
            e.event.reason === 'session_deleted',
        ),
      ).toBe(true);

      // Archived sessions reject sessions.send with CONFLICT to stay strictly read-only
      const archivedSession = daemon.services.store.createSession({
        botId: TINA_SYSTEM_BOT_ID,
        kind: 'bot_main',
        title: 'Historical archived session',
        harnessId: 'mock',
        modelId: 'mock-fast',
      });
      daemon.services.store.updateSession({
        sessionId: archivedSession.id,
        status: 'archived',
      });
      const sendArchivedRes = await callHttpRpc(
        daemon.httpTransport.baseUrl,
        'sessions.send',
        {
          sessionId: archivedSession.id,
          prompt: 'Should be rejected',
        },
        daemon.authToken,
      );
      expect('error' in sendArchivedRes).toBe(true);
      if ('error' in sendArchivedRes) {
        expect(sendArchivedRes.error.code).toBe(
          JsonRpcErrorCode.OPTIMISTIC_LOCK_CONFLICT,
        );
        expect(sendArchivedRes.error.message).toContain('archived');
      }

      unsub();
    } finally {
      await daemon.stop();
    }
  });
});
