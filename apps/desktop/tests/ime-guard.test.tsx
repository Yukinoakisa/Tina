import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TINA_SYSTEM_BOT_ID,
  type Bot,
  type HarnessDescriptor,
  type Item,
  type RpcMethodMap,
  type RpcMethodName,
  type Session,
} from '@tina/core';
import { App } from '../src/App.js';
import type {
  ConnectionState,
  TinaDaemonClientLike,
} from '../src/lib/daemon-client.js';
import { isImeEventComposing } from '../src/lib/ime-guard.js';

function createImeMockClient() {
  const now = '2026-12-31T08:00:00.000Z';
  const calls: Array<{ method: string; params: unknown }> = [];

  const bots: Bot[] = [
    {
      id: TINA_SYSTEM_BOT_ID,
      slug: 'tina',
      name: 'Tina',
      role: 'coordinator',
      description: 'Built-in coordinator',
      avatar: null,
      defaultHarnessId: 'mock',
      defaultModelId: 'mock-basic',
      defaultThinkingLevel: 'medium',
      soulPath: '/data/memory/bots/tina/SOUL.md',
      memoryPath: '/data/memory/bots/tina/MEMORY.md',
      maxHops: 6,
      tokenBudget: 120000,
      isSystem: true,
      isBuiltin: true,
      createdAt: now,
      updatedAt: now,
    },
  ];

  const harnesses: HarnessDescriptor[] = [
    {
      id: 'mock',
      name: 'Mock',
      available: true,
      version: '1.0.0',
      binaryPath: '/usr/local/bin/mock',
      capabilities: {
        nativeResume: true,
        hotModelSwitch: true,
        streaming: true,
        thinkingLevels: ['medium'],
        structuredEvents: true,
        worktreeAware: true,
      },
      models: [
        {
          id: 'mock-basic',
          baseModelId: 'mock-basic',
          displayName: 'Mock Basic',
          harnessId: 'mock',
          supportsThinking: false,
          efforts: [],
        },
      ],
      scannedAt: now,
    },
  ];

  const sessions: Session[] = [
    {
      id: 'sess_ime_main',
      botId: TINA_SYSTEM_BOT_ID,
      itemId: null,
      projectId: null,
      kind: 'bot_main',
      title: 'Tina · Main',
      harnessId: 'mock',
      modelId: 'mock-basic',
      thinkingLevel: 'medium',
      worktreePath: '/workspace/tina',
      branchName: 'main',
      jsonlPath: '/data/transcripts/sess_ime_main.jsonl',
      parentSessionId: null,
      forkFromTurnId: null,
      externalSessionId: null,
      handoffSummary: null,
      status: 'idle',
      createdAt: now,
      updatedAt: now,
      lastActivityAt: now,
      archivedAt: null,
    },
  ];

  const items: Item[] = [
    {
      id: 'item_ime_1',
      projectId: null,
      title: 'IME Test Item',
      summary: 'Verify IME Enter handling in Item thread',
      status: 'in_progress',
      priority: 'normal',
      ownerBotId: TINA_SYSTEM_BOT_ID,
      assigneeBotId: TINA_SYSTEM_BOT_ID,
      parentItemId: null,
      sourceChannel: null,
      sourceRef: null,
      version: 1,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    },
  ];

  const client: TinaDaemonClientLike = {
    httpUrl: 'http://127.0.0.1:17599',
    wsUrl: 'ws://127.0.0.1:17599/ws',
    init: vi.fn(async () => ({
      httpUrl: 'http://127.0.0.1:17599',
      wsUrl: 'ws://127.0.0.1:17599/ws',
    })),
    subscribeEvents: vi.fn((_onEvent, onState) => {
      onState?.('connected' as ConnectionState);
      return () => undefined;
    }),
    call: vi.fn(async <M extends RpcMethodName>(method: M, params?: unknown) => {
      calls.push({ method, params });
      switch (method) {
        case 'projects.list':
          return { projects: [] } as RpcMethodMap[M]['result'];
        case 'bots.list':
          return { bots } as RpcMethodMap[M]['result'];
        case 'sessions.list':
          return { sessions } as RpcMethodMap[M]['result'];
        case 'sessions.history':
          return {
            sessionId: (params as { sessionId: string }).sessionId,
            activeTurns: [],
          } as RpcMethodMap[M]['result'];
        case 'items.events': {
          const { itemId } = params as { itemId: string };
          return {
            item: items.find((i) => i.id === itemId) ?? items[0]!,
            events: [],
            approvals: [],
          } as RpcMethodMap[M]['result'];
        }
        case 'items.comment': {
          const { itemId, content } = params as { itemId: string; content: string };
          return {
            item: items.find((i) => i.id === itemId) ?? items[0]!,
            event: {
              id: `ievt_${Date.now()}`,
              itemId,
              kind: 'owner_comment',
              authorRole: 'owner',
              authorBotId: null,
              linkedSessionId: null,
              content,
              metadata: null,
              createdAt: now,
            },
            wakeTriggered: true,
          } as RpcMethodMap[M]['result'];
        }
        case 'items.list':
          return { items } as RpcMethodMap[M]['result'];
        case 'items.create': {
          const p = params as { title: string };
          const created: Item = {
            ...items[0]!,
            id: `item_${items.length + 1}`,
            title: p.title,
          };
          items.push(created);
          return { item: created } as RpcMethodMap[M]['result'];
        }
        case 'approvals.list':
          return { approvals: [] } as RpcMethodMap[M]['result'];
        case 'harness.scan':
          return { harnesses } as RpcMethodMap[M]['result'];
        case 'settings.get':
          return {
            settings: { guardrails: { maxHops: 6, tokenBudget: 120000 } },
          } as RpcMethodMap[M]['result'];
        case 'sessions.send':
          return {
            session: sessions[0]!,
            turn: {
              turnId: 'turn_ok',
              workerId: 'wrk_ok',
              text: 'Ack',
              aborted: false,
            },
          } as RpcMethodMap[M]['result'];
        case 'sessions.dispatch':
          return {
            session: {
              ...sessions[0]!,
              id: 'sess_ime_item',
              itemId: 'item_ime_1',
              kind: 'item_primary',
            },
            created: true,
            turn: {
              turnId: 'turn_item_ok',
              workerId: 'wrk_item_ok',
              text: 'Item Ack',
              aborted: false,
            },
          } as RpcMethodMap[M]['result'];
        case 'usage.summary':
          return {
            totalInputTokens: 0,
            totalOutputTokens: 0,
            totalTokens: 0,
            totalCostUsd: 0,
            entries: [],
          } as RpcMethodMap[M]['result'];
        case 'cronJobs.list':
          return { jobs: [] } as RpcMethodMap[M]['result'];
        case 'channels.list':
          return { channels: [] } as RpcMethodMap[M]['result'];
        case 'filterRules.list':
          return { filterRules: [] } as RpcMethodMap[M]['result'];
        case 'ingress.stats':
          return {
            stats: {
              received: 0,
              blocked: 0,
              deduped: 0,
              merged: 0,
              passed: 0,
              ignored: 0,
              updatedItem: 0,
              createdItem: 0,
              byChannel: [],
            },
          } as RpcMethodMap[M]['result'];
        case 'ingress.recent':
          return { results: [] } as RpcMethodMap[M]['result'];
        default:
          return {} as RpcMethodMap[M]['result'];
      }
    }) as TinaDaemonClientLike['call'],
  };

  return { client, calls };
}

function dispatchKeyDown(
  target: HTMLElement,
  opts: {
    key?: string;
    shiftKey?: boolean;
    isComposing?: boolean;
    keyCode?: number;
  },
) {
  const event = new KeyboardEvent('keydown', {
    key: opts.key ?? 'Enter',
    shiftKey: opts.shiftKey ?? false,
    isComposing: opts.isComposing ?? false,
    bubbles: true,
    cancelable: true,
  });
  if (opts.keyCode !== undefined) {
    Object.defineProperty(event, 'keyCode', { value: opts.keyCode });
    Object.defineProperty(event, 'which', { value: opts.keyCode });
  }
  fireEvent(target, event);
  return event;
}

describe('macOS Chinese IME Enter guard across CenterChatPane & RightItemsPane', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('detects native isComposing, keyCode 229, and Process key in isImeEventComposing', () => {
    expect(isImeEventComposing({ key: 'Enter', nativeEvent: { isComposing: true } })).toBe(true);
    expect(isImeEventComposing({ key: 'Enter', keyCode: 229 })).toBe(true);
    expect(isImeEventComposing({ key: 'Enter', nativeEvent: { keyCode: 229 } })).toBe(true);
    expect(isImeEventComposing({ key: 'Process', nativeEvent: { isComposing: false } })).toBe(true);
    expect(isImeEventComposing({ key: 'Enter', keyCode: 13, nativeEvent: { isComposing: false, keyCode: 13 } })).toBe(false);
  });

  it('blocks IME Enter commit in CenterChatPane (isComposing, keyCode 229, compositionStart->Enter->End, and post-compositionEnd window) while keeping Shift+Enter and normal Enter working', async () => {
    const { client, calls } = createImeMockClient();
    render(<App client={client} />);

    const composer = await screen.findByLabelText('Message composer');
    fireEvent.change(composer, { target: { value: 'bot' } });

    const countSends = () => calls.filter((c) => c.method === 'sessions.send').length;

    // 1. nativeEvent.isComposing === true
    dispatchKeyDown(composer, { key: 'Enter', isComposing: true, keyCode: 13 });
    expect(countSends()).toBe(0);

    // 2. keyCode === 229 (Chromium IME composition keyCode)
    dispatchKeyDown(composer, { key: 'Enter', isComposing: false, keyCode: 229 });
    expect(countSends()).toBe(0);

    // 3. compositionStart -> keydown(Enter) -> compositionEnd
    fireEvent.compositionStart(composer);
    dispatchKeyDown(composer, { key: 'Enter', isComposing: false, keyCode: 13 });
    expect(countSends()).toBe(0);
    fireEvent.compositionEnd(composer, { data: 'bot' });

    // 4. macOS Chromium/Electron boundary: confirming Enter arrives right after compositionEnd (<50ms)
    dispatchKeyDown(composer, { key: 'Enter', isComposing: false, keyCode: 13 });
    expect(countSends()).toBe(0);

    // 5. Shift+Enter never sends
    await new Promise((r) => setTimeout(r, 65));
    dispatchKeyDown(composer, { key: 'Enter', shiftKey: true, isComposing: false, keyCode: 13 });
    expect(countSends()).toBe(0);

    // 6. Normal Enter after composition window sends cleanly
    dispatchKeyDown(composer, { key: 'Enter', isComposing: false, keyCode: 13 });
    await waitFor(() => {
      expect(countSends()).toBe(1);
    });
  });

  it('blocks IME Enter commit in RightItemsPane (Item reply composer AND New Item title input) and submits only on normal Enter', async () => {
    const { client, calls } = createImeMockClient();
    render(<App client={client} />);

    // First verify New Item input IME guard
    const newItemBtn = await screen.findByLabelText('New Item');
    fireEvent.click(newItemBtn);
    const titleInput = await screen.findByPlaceholderText('New item title...');
    fireEvent.change(titleInput, { target: { value: 'bot task' } });

    const countCreates = () => calls.filter((c) => c.method === 'items.create').length;

    fireEvent.compositionStart(titleInput);
    dispatchKeyDown(titleInput, { key: 'Enter', isComposing: true, keyCode: 229 });
    fireEvent.compositionEnd(titleInput, { data: 'bot' });
    // Confirming Enter right after compositionEnd must NOT create item
    dispatchKeyDown(titleInput, { key: 'Enter', isComposing: false, keyCode: 13 });
    expect(countCreates()).toBe(0);

    await new Promise((r) => setTimeout(r, 65));
    dispatchKeyDown(titleInput, { key: 'Enter', isComposing: false, keyCode: 13 });
    await waitFor(() => {
      expect(countCreates()).toBe(1);
    });

    // Now open Item detail thread and verify Item comment composer IME guard
    const itemCard = await screen.findByText('IME Test Item');
    fireEvent.click(itemCard);

    const itemComposer = await screen.findByLabelText('对这个待办留言或下达调整指令');
    fireEvent.change(itemComposer, { target: { value: 'bot reply' } });

    const countComments = () => calls.filter((c) => c.method === 'items.comment').length;

    // 1. isComposing: true
    dispatchKeyDown(itemComposer, { key: 'Enter', isComposing: true, keyCode: 13 });
    expect(countComments()).toBe(0);

    // 2. keyCode: 229
    dispatchKeyDown(itemComposer, { key: 'Enter', isComposing: false, keyCode: 229 });
    expect(countComments()).toBe(0);

    // 3. compositionStart -> keydown(Enter) -> compositionEnd -> immediate confirming Enter
    fireEvent.compositionStart(itemComposer);
    dispatchKeyDown(itemComposer, { key: 'Enter', isComposing: false, keyCode: 13 });
    expect(countComments()).toBe(0);
    fireEvent.compositionEnd(itemComposer, { data: 'bot' });
    dispatchKeyDown(itemComposer, { key: 'Enter', isComposing: false, keyCode: 13 });
    expect(countComments()).toBe(0);

    // 4. Normal Enter after composition window submits cleanly via items.comment
    await new Promise((r) => setTimeout(r, 65));
    dispatchKeyDown(itemComposer, { key: 'Enter', isComposing: false, keyCode: 13 });
    await waitFor(() => {
      expect(countComments()).toBe(1);
    });
  });
});
