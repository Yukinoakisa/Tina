import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TINA_SYSTEM_BOT_ID,
  type Bot,
  type HarnessDescriptor,
  type PreviewDiffResult,
  type PreviewFileResult,
  type RpcMethodMap,
  type RpcMethodName,
  type Session,
  type TranscriptTurnSummary,
} from '@tina/core';
import { App } from '../src/App.js';
import {
  MarkdownContent,
  serializeHtmlTableToMarkdown,
} from '../src/components/MarkdownContent.js';
import { extractPreviewChips } from '../src/lib/content-parser.js';
import type {
  ConnectionState,
  TinaDaemonClientLike,
} from '../src/lib/daemon-client.js';

function createBatch3AMockClient(sessionCount = 16) {
  const now = '2026-12-31T10:00:00.000Z';

  const bots: Bot[] = [
    {
      id: TINA_SYSTEM_BOT_ID,
      slug: 'tina',
      name: 'Tina',
      role: 'coordinator',
      description: 'Built-in coordinator',
      avatar: null,
      defaultHarnessId: 'agy',
      defaultModelId: 'pro-5',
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
      id: 'agy',
      name: 'AGY',
      available: true,
      version: '1.0.0',
      binaryPath: '/usr/local/bin/agy',
      capabilities: {
        nativeResume: true,
        hotModelSwitch: true,
        streaming: true,
        thinkingLevels: ['minimal', 'low', 'medium', 'high', 'xhigh'],
        structuredEvents: true,
        worktreeAware: true,
      },
      models: [
        {
          id: 'pro-5',
          baseModelId: 'pro-5',
          displayName: 'Pro Five-Tier',
          harnessId: 'agy',
          supportsThinking: true,
          efforts: [
            { level: 'minimal', label: 'Min' },
            { level: 'low', label: 'Low' },
            { level: 'medium', label: 'Med' },
            { level: 'high', label: 'High' },
            { level: 'xhigh', label: 'Max' },
          ],
        },
      ],
      scannedAt: now,
    },
  ];

  const sessions: Session[] = Array.from({ length: sessionCount }, (_, idx) => {
    const num = idx + 1;
    const padded = String(num).padStart(2, '0');
    const updatedAt = `2026-12-31T10:${String(59 - idx).padStart(2, '0')}:00.000Z`;
    return {
      id: `sess_${padded}`,
      botId: TINA_SYSTEM_BOT_ID,
      itemId: null,
      projectId: null,
      kind: 'bot_main',
      title:
        num === 1
          ? 'Tina · Main'
          : num === 2
            ? 'SuperLongSessionTitleWithoutSpacesToVerifyIconNeverSquishesInCommandPalette_0123456789'
            : num === 15
              ? 'Archived-Deep-Target-Needle-15'
              : `Session #${padded}`,
      harnessId: 'agy',
      modelId: 'pro-5',
      thinkingLevel: 'medium',
      worktreePath: '/workspace/tina',
      branchName: 'main',
      jsonlPath: `/data/transcripts/sess_${padded}.jsonl`,
      parentSessionId: null,
      forkFromTurnId: null,
      externalSessionId: null,
      status: 'idle',
      createdAt: updatedAt,
      updatedAt,
      lastActivityAt: updatedAt,
    };
  });

  const turnsBySession: Record<string, TranscriptTurnSummary[]> = {
    sess_01: [
      {
        turnId: 'turn_preview_links',
        role: 'assistant',
        content: [
          'Check files `src/a.ts`, `src/b.ts`, `src/c.ts`, `src/d.ts`, and `diff:worktree`.',
          'Also visit https://example.com/very/long/unbroken/path/segment/for/wrapping/check',
        ].join('\n\n'),
        timestamp: now,
      },
    ],
  };

  const calls: Array<{ method: string; params: unknown }> = [];

  const client: TinaDaemonClientLike = {
    httpUrl: 'http://127.0.0.1:17631',
    wsUrl: 'ws://127.0.0.1:17631/ws',
    init: vi.fn(async () => ({
      httpUrl: 'http://127.0.0.1:17631',
      wsUrl: 'ws://127.0.0.1:17631/ws',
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
          return { bots: bots.map((b) => ({ ...b })) } as RpcMethodMap[M]['result'];
        case 'sessions.list':
          return { sessions: sessions.map((s) => ({ ...s })) } as RpcMethodMap[M]['result'];
        case 'sessions.update': {
          const p = params as { sessionId: string; title?: string };
          const target = sessions.find((s) => s.id === p.sessionId);
          if (!target) throw new Error('Not found');
          if (typeof p.title === 'string') {
            target.title = p.title.trim();
          }
          return { session: { ...target } } as RpcMethodMap[M]['result'];
        }
        case 'sessions.history': {
          const { sessionId } = params as { sessionId: string };
          return {
            sessionId,
            activeTurns: [...(turnsBySession[sessionId] ?? [])],
          } as RpcMethodMap[M]['result'];
        }
        case 'sessions.queueList': {
          const { sessionId } = params as { sessionId: string };
          return { sessionId, queue: [] } as RpcMethodMap[M]['result'];
        }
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
        case 'preview.readFile': {
          const p = params as { path: string };
          const result: PreviewFileResult = {
            path: p.path,
            name: p.path.split('/').pop() ?? p.path,
            mimeType: 'text/typescript',
            language: 'typescript',
            isBinary: false,
            sizeBytes: 42,
            content: `export const file = '${p.path}';\n`,
          };
          return result as RpcMethodMap[M]['result'];
        }
        case 'preview.readDiff': {
          const result: PreviewDiffResult = {
            worktreePath: '/workspace/tina',
            branchName: 'main',
            isGitRepo: true,
            mode: 'worktree',
            commitSha: null,
            filesChanged: 2,
            additions: 14,
            deletions: 3,
            totalAdditions: 14,
            totalDeletions: 3,
            files: [
              {
                path: 'src/a.ts',
                status: 'modified',
                additions: 14,
                deletions: 3,
                patch: 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n',
              },
            ],
            unifiedDiff:
              'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n',
          };
          return result as RpcMethodMap[M]['result'];
        }
        default:
          return {} as RpcMethodMap[M]['result'];
      }
    }) as TinaDaemonClientLike['call'],
  };

  return { client, calls, sessions };
}

describe('P2 Batch 3A UI polish', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('[P2 #25] strips fenced code blocks and inline code before extracting URL preview chips', () => {
    const content = [
      'Real reference: https://docs.example.com/guide',
      '',
      'Inline snippet: `https://inline.example.com/ignore-me`',
      '',
      '```ts',
      'const endpoint = "https://fenced-backtick.example.com/api";',
      '```',
      '',
      '~~~bash',
      'curl https://fenced-tilde.example.com/health',
      '~~~',
    ].join('\n');

    const chips = extractPreviewChips({
      content,
      sessionId: 'sess_1',
    });

    const urlChips = chips.filter((c) => c.target.kind === 'url');
    expect(urlChips).toHaveLength(1);
    expect(urlChips[0]?.target.kind === 'url' && urlChips[0].target.url).toBe(
      'https://docs.example.com/guide',
    );
  });

  it('[P2 #21 + B3] positions table MD/CSV toolbar outside table scroll box and preserves alignment and inline code backticks when copying MD', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const md = [
      '| 字段 | 对齐方式 | 示例 | 数值 |',
      '| :--- | :---: | :--- | ---: |',
      '| `id` | 居中 | 使用 `npm run dev` 启动 | 42 |',
    ].join('\n');

    render(<MarkdownContent content={md} theme="light" />);

    const wrapper = screen.getByTestId('markdown-table-wrapper');
    const toolbar = within(wrapper).getByTestId('markdown-table-toolbar');
    const scrollBox = within(wrapper).getByTestId('markdown-table-scroll');

    // Toolbar is outside the table scroll container (no overlap with header row)
    expect(scrollBox.contains(toolbar)).toBe(false);
    expect(toolbar.className).not.toContain('absolute');

    // Direct helper check & click check preserve alignments + inline code backticks
    const table = within(scrollBox).getByRole('table') as HTMLTableElement;
    const serialized = serializeHtmlTableToMarkdown(table);
    expect(serialized).toContain('| :--- | :---: | :--- | ---: |');
    expect(serialized).toContain('`id`');
    expect(serialized).toContain('`npm run dev`');

    await user.click(within(wrapper).getByTestId('markdown-table-copy-md'));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(serialized);
    });
  });

  it('[P2 #20 + #22 + #23 + #28] protects send button with shrink-0, finds sessions beyond #12 in CommandPalette, supports IME-safe inline rename, and auto-scrolls preview tabs with tooltips & nowrap diff stats', async () => {
    const user = userEvent.setup();
    const { client, calls } = createBatch3AMockClient(16);
    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;

    render(<App client={client} />);

    // [P2 #20] Send button keeps shrink-0 alongside 5-tier thinking depth selector
    const sendBtn = await screen.findByTestId('send-message-btn');
    expect(sendBtn.className).toContain('shrink-0');
    const thinkingControl = screen.getByTestId('thinking-depth-control');
    expect(within(thinkingControl).getAllByRole('button')).toHaveLength(5);

    // [P2 #23] Inline session rename in LeftSidebar with IME guard + Enter save
    const renameBtn = await screen.findByTestId('rename-session-btn-sess_01');
    await user.click(renameBtn);
    const renameInput = screen.getByTestId('rename-session-input-sess_01');

    // Enter during IME composition must not submit
    fireEvent.compositionStart(renameInput);
    fireEvent.change(renameInput, { target: { value: '重构计划' } });
    fireEvent.keyDown(renameInput, { key: 'Enter', isComposing: true });
    expect(calls.some((c) => c.method === 'sessions.update')).toBe(false);

    // End composition then wait past macOS 50ms post-composition guard window before pressing Enter
    fireEvent.compositionEnd(renameInput);
    await new Promise((r) => setTimeout(r, 70));
    fireEvent.keyDown(renameInput, { key: 'Enter' });

    await waitFor(() => {
      const updateCall = calls.find((c) => c.method === 'sessions.update');
      expect(updateCall).toBeDefined();
      expect(updateCall?.params).toEqual({
        sessionId: 'sess_01',
        title: '重构计划',
      });
    });

    // [P2 #22 + #23] Open CommandPalette: icon has shrink-0 and session #15 is searchable
    await user.click(screen.getByLabelText('Open command palette'));
    const palette = await screen.findByTestId('command-palette');

    // Verify long session title row icon has shrink-0
    const longTitleSpan = within(palette).getByText(
      /SuperLongSessionTitleWithoutSpaces/,
    );
    const longTitleRow = longTitleSpan.closest('[cmdk-item]') as HTMLElement;
    expect(longTitleRow.querySelector('svg')?.getAttribute('class')).toContain('shrink-0');

    // Search for session #15 which is beyond the first 12 sessions
    const searchInput = within(palette).getByPlaceholderText(/Switch Bot/);
    await user.type(searchInput, 'Needle-15');
    expect(
      await within(palette).findByText('Archived-Deep-Target-Needle-15'),
    ).toBeInTheDocument();

    // Close palette
    fireEvent.keyDown(window, { key: 'Escape' });

    // [P2 #28] Open 5 preview tabs (4 files + 1 diff) -> scrollIntoView called, tooltips present, diff stats nowrap, switching session keeps preview open
    await user.click(screen.getByRole('button', { name: /a\.ts/ }));
    await user.click(screen.getByRole('button', { name: /b\.ts/ }));
    await user.click(screen.getByRole('button', { name: /c\.ts/ }));
    await user.click(screen.getByRole('button', { name: /d\.ts/ }));
    await user.click(screen.getByRole('button', { name: /Working tree diff/ }));

    const previewPane = await screen.findByTestId('preview-split-pane');
    const tabs = within(previewPane).getAllByRole('tab');
    expect(tabs).toHaveLength(5);
    expect(tabs[0]).toHaveAttribute('title', 'src/a.ts');
    expect(scrollSpy).toHaveBeenCalled();

    const diffStats = await within(previewPane).findByTestId('preview-diff-stats');
    expect(diffStats.className).toContain('whitespace-nowrap');
    expect(diffStats.className).toContain('shrink-0');

    // Switching sessions keeps PreviewSplitPane open (decoupled)
    await user.click(screen.getByRole('button', { name: 'Session #03' }));
    expect(screen.getByTestId('preview-split-pane')).toBeInTheDocument();
  });
});
