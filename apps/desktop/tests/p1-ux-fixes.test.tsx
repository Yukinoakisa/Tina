import { StrictMode } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TINA_SYSTEM_BOT_ID,
  type Bot,
  type DaemonEventEnvelope,
  type HarnessDescriptor,
  type RpcMethodMap,
  type RpcMethodName,
  type Session,
  type TurnStep,
} from '@tina/core';
import { App } from '../src/App.js';
import { MarkdownContent } from '../src/components/MarkdownContent.js';
import { PersistedTurnActivity } from '../src/components/TurnActivityStream.js';
import type {
  ConnectionState,
  TinaDaemonClientLike,
} from '../src/lib/daemon-client.js';

function createEmptyDbMockClient() {
  const now = '2026-12-31T08:00:00.000Z';
  const bots: Bot[] = [
    {
      id: TINA_SYSTEM_BOT_ID,
      slug: 'tina',
      name: 'Tina',
      role: 'coordinator',
      description: 'Built-in coordinator',
      avatar: null,
      defaultHarnessId: 'mock',
      defaultModelId: 'mock-fast',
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
      models: [
        {
          id: 'mock-fast',
          baseModelId: 'mock-fast',
          displayName: 'Mock Fast',
          harnessId: 'mock',
          supportsThinking: false,
          efforts: [],
        },
      ],
    },
  ];

  const sessions: Session[] = [];
  const calls: Array<{ method: string; params: unknown }> = [];

  const client: TinaDaemonClientLike = {
    httpUrl: 'http://127.0.0.1:17597',
    wsUrl: 'ws://127.0.0.1:17597/ws',
    init: vi.fn(async () => ({
      httpUrl: 'http://127.0.0.1:17597',
      wsUrl: 'ws://127.0.0.1:17597/ws',
    })),
    subscribeEvents: vi.fn((_onEvent: (env: DaemonEventEnvelope) => void, onState) => {
      onState?.('connected' as ConnectionState);
      return () => {};
    }),
    call: vi.fn(async <M extends RpcMethodName>(method: M, params?: unknown) => {
      calls.push({ method, params });
      switch (method) {
        case 'projects.list':
          return { projects: [] } as RpcMethodMap[M]['result'];
        case 'bots.list':
          return { bots: bots.map((b) => ({ ...b })) } as RpcMethodMap[M]['result'];
        case 'sessions.list':
          // Add slight async delay to exercise concurrent StrictMode mounts
          await new Promise((r) => setTimeout(r, 15));
          return { sessions: sessions.map((s) => ({ ...s })) } as RpcMethodMap[M]['result'];
        case 'sessions.create': {
          const p = params as { botId: string; title?: string };
          const created: Session = {
            id: `sess_boot_${sessions.length + 1}`,
            botId: p.botId,
            itemId: null,
            projectId: null,
            kind: 'bot_main',
            title: p.title ?? 'Tina · Main',
            harnessId: 'mock',
            modelId: 'mock-fast',
            thinkingLevel: 'medium',
            worktreePath: null,
            branchName: null,
            jsonlPath: `/data/transcripts/sess_boot_${sessions.length + 1}.jsonl`,
            parentSessionId: null,
            forkFromTurnId: null,
            externalSessionId: null,
            handoffSummary: null,
            status: 'idle',
            createdAt: now,
            updatedAt: now,
            lastActivityAt: now,
            archivedAt: null,
          };
          sessions.push(created);
          return { session: { ...created } } as RpcMethodMap[M]['result'];
        }
        case 'sessions.history':
          return {
            sessionId: (params as { sessionId: string }).sessionId,
            activeTurns: [
              {
                turnId: 'turn_link_1',
                role: 'assistant',
                content: 'Preview docs at https://example.com/docs',
                timestamp: now,
              },
            ],
          } as RpcMethodMap[M]['result'];
        case 'sessions.queueList':
          return {
            sessionId: (params as { sessionId: string }).sessionId,
            queue: [],
          } as RpcMethodMap[M]['result'];
        case 'items.list':
          return { items: [] } as RpcMethodMap[M]['result'];
        case 'approvals.list':
          return { approvals: [] } as RpcMethodMap[M]['result'];
        case 'harness.scan':
          return { harnesses } as RpcMethodMap[M]['result'];
        case 'settings.get':
          return {
            settings: { guardrails: { maxHops: 6, tokenBudget: 120000 } },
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

  return { client, calls, sessions };
}

describe('P1 #4, #5, #6, #7, #8 frontend UX & reliability fixes', () => {
  beforeEach(() => {
    window.localStorage.clear();
    delete window.tina;
  });

  it('P1 #6: deduplicates cold-start Tina · Main creation under React <StrictMode> double mount', async () => {
    const { client, calls, sessions } = createEmptyDbMockClient();

    render(
      <StrictMode>
        <App client={client} />
      </StrictMode>,
    );

    const left = await screen.findByTestId('left-sidebar');
    await waitFor(() => {
      expect(within(left).getAllByText('Tina · Main')).toHaveLength(1);
    });

    const createCalls = calls.filter((c) => c.method === 'sessions.create');
    expect(createCalls).toHaveLength(1);
    expect(sessions).toHaveLength(1);
  });

  it('P1 #4: Esc closes CommandPalette (⌘K) without leaking through to close PreviewSplitPane behind it', async () => {
    const user = userEvent.setup();
    const { client } = createEmptyDbMockClient();

    render(<App client={client} />);

    // Open PreviewSplitPane via URL chip
    const center = await screen.findByTestId('center-chat-pane');
    const urlChip = await within(center).findByRole('button', {
      name: /example\.com\/docs.*Web preview/i,
    });
    await user.click(urlChip);
    expect(await screen.findByTestId('preview-split-pane')).toBeInTheDocument();

    // Open CommandPalette with ⌘K
    fireEvent.keyDown(window, { key: 'k', metaKey: true });
    expect(await screen.findByTestId('command-palette')).toBeInTheDocument();

    // First Esc closes ONLY CommandPalette; PreviewSplitPane stays open!
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByTestId('command-palette')).not.toBeInTheDocument();
    });
    expect(screen.getByTestId('preview-split-pane')).toBeInTheDocument();

    // Second Esc (with no overlay above it) closes PreviewSplitPane
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByTestId('preview-split-pane')).not.toBeInTheDocument();
    });
  });

  it('P1 #5: renders real Shiki syntax highlighting tokens in both light and dark themes', async () => {
    const codeMd = [
      '```typescript',
      'export function greet(name: string): string {',
      '  const count = 42;',
      '  return `Hello ${name}: ${count}`;',
      '}',
      '```',
    ].join('\n');

    const { container: lightContainer } = render(
      <MarkdownContent content={codeMd} theme="light" />,
    );

    await waitFor(
      () => {
        const body = lightContainer.querySelector('[data-streamdown="code-block-body"]');
        const spans = Array.from(body?.querySelectorAll('code span') ?? []);
        const uniqueColors = new Set(
          spans
            .map((el) => {
              const s = (el as HTMLElement).style;
              return s.getPropertyValue('--sdm-c').trim() || s.color.trim();
            })
            .filter((c) => c && c !== 'inherit'),
        );
        if (uniqueColors.size < 3) {
          throw new Error(
            `Expected >=3 light colors, got ${uniqueColors.size}; html=${body?.innerHTML?.slice(0, 400)}`,
          );
        }
      },
      { timeout: 2500 },
    );

    const { container: darkContainer } = render(
      <MarkdownContent content={codeMd} theme="dark" />,
    );

    await waitFor(
      () => {
        const body = darkContainer.querySelector('[data-streamdown="code-block-body"]');
        const spans = Array.from(body?.querySelectorAll('code span') ?? []);
        const uniqueColors = new Set(
          spans
            .map((el) => {
              const s = (el as HTMLElement).style;
              return (
                s.getPropertyValue('--shiki-dark').trim() ||
                s.getPropertyValue('--sdm-c').trim() ||
                s.color.trim()
              );
            })
            .filter((c) => c && c !== 'inherit'),
        );
        if (uniqueColors.size < 3) {
          throw new Error(
            `Expected >=3 dark colors, got ${uniqueColors.size}; html=${body?.innerHTML?.slice(0, 400)}`,
          );
        }
      },
      { timeout: 2500 },
    );
  });

  it('P1 #7: blocks oversized (>20MB) attachments and rejects fake bare-filename attachments in browser mode', async () => {
    const user = userEvent.setup();
    const { client } = createEmptyDbMockClient();

    render(<App client={client} />);
    const center = await screen.findByTestId('center-chat-pane');

    // 1. Browser mode (no window.tina): clicking Attach file shows desktop-only notice, no fake chip
    await user.click(within(center).getByRole('button', { name: 'Attach file' }));
    expect(await screen.findByRole('status')).toHaveTextContent(/仅桌面端支持/);
    expect(within(center).queryByTestId('composer-attachments')).not.toBeInTheDocument();

    // 2. Browser mode drop without local path shows desktop-only notice, no fake chip
    const bareFile = new File(['hello'], 'bare.txt', { type: 'text/plain' });
    fireEvent.drop(center, {
      dataTransfer: { types: ['Files'], files: [bareFile] },
    });
    expect(await screen.findByRole('status')).toHaveTextContent(/仅桌面端支持/);
    expect(within(center).queryByTestId('composer-attachments')).not.toBeInTheDocument();

    // 3. Desktop mode with >20MB file is intercepted with 20 MB warning and NOT attached
    window.tina = {
      platform: 'darwin',
      getDaemonEndpoint: vi.fn(),
      checkDaemonHealth: vi.fn(),
      openExternal: vi.fn(),
      windowControl: vi.fn(),
      getPathForFile: (f: File) => `/tmp/${f.name}`,
      invokeRpc: vi.fn(),
      onDaemonEvent: vi.fn(() => () => undefined),
    };
    const hugeFile = new File(['x'], 'video.mov', { type: 'video/quicktime' });
    Object.defineProperty(hugeFile, 'size', { value: 25 * 1024 * 1024 });

    fireEvent.drop(center, {
      dataTransfer: { types: ['Files'], files: [hugeFile] },
    });
    expect(await screen.findByRole('status')).toHaveTextContent(/超过 20 MB 上限/);
    expect(within(center).queryByTestId('composer-attachments')).not.toBeInTheDocument();
  });

  it('P1 #8: renders interrupted tool calls with interrupted icon and label instead of a green checkmark', async () => {
    const user = userEvent.setup();
    const steps: TurnStep[] = [
      {
        id: 'step_1',
        kind: 'tools',
        status: 'interrupted',
        startedAt: '2026-12-31T08:00:00.000Z',
        endedAt: '2026-12-31T08:00:02.000Z',
        durationMs: 2000,
        toolCalls: [
          {
            toolCallId: 'tc_ok',
            toolName: 'read_file',
            status: 'completed',
            ok: true,
            inputSummary: 'README.md',
            outputSummary: '# Tina',
            durationMs: 50,
          },
          {
            toolCallId: 'tc_stopped',
            toolName: 'run_command',
            status: 'interrupted',
            inputSummary: 'sleep 60',
          },
        ],
      },
    ];

    render(
      <PersistedTurnActivity
        turnId="turn_int_1"
        turnKey="turn_int_1"
        steps={steps}
        aborted
      />,
    );

    const outer = screen.getByTestId('turn-timeline-toggle');
    expect(outer).toHaveTextContent('已中断');
    await user.click(outer);

    const toggle = screen.getByTestId('step-toggle-step_1');
    expect(toggle).toHaveTextContent('已中断');

    await user.click(toggle);

    const okCard = screen.getByTestId('tool-call-card-tc_ok');
    expect(okCard).toHaveAttribute('data-tool-status', 'completed');
    expect(within(okCard).getByTestId('tool-icon-completed-tc_ok')).toBeInTheDocument();

    const stoppedCard = screen.getByTestId('tool-call-card-tc_stopped');
    expect(stoppedCard).toHaveAttribute('data-tool-status', 'interrupted');
    expect(stoppedCard).toHaveTextContent('已中断');
    expect(
      within(stoppedCard).getByTestId('tool-icon-interrupted-tc_stopped'),
    ).toBeInTheDocument();
    expect(
      within(stoppedCard).queryByTestId('tool-icon-completed-tc_stopped'),
    ).not.toBeInTheDocument();
  });
});
