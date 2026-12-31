import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TINA_SYSTEM_BOT_ID,
  type Bot,
  type HarnessDescriptor,
  type Item,
  type ItemEvent,
  type PreviewFileResult,
  type RpcMethodMap,
  type RpcMethodName,
  type Session,
  type TranscriptTurnSummary,
} from '@tina/core';
import { App } from '../src/App.js';
import {
  parseFileUrlToLocalPath,
  toLocalFileUrl,
} from '../src/components/MarkdownContent.js';
import type {
  ConnectionState,
  TinaDaemonClientLike,
} from '../src/lib/daemon-client.js';

function createMarkdownRoutingMockClient() {
  const now = '2026-12-31T10:00:00.000Z';

  const bots: Bot[] = [
    {
      id: TINA_SYSTEM_BOT_ID,
      slug: 'tina',
      name: 'Tina',
      role: 'coordinator',
      description: 'Built-in coordinator',
      avatar: null,
      defaultHarnessId: 'mock',
      defaultModelId: 'mock-pro',
      defaultThinkingLevel: 'high',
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
        thinkingLevels: ['low', 'medium', 'high'],
        structuredEvents: true,
        worktreeAware: true,
      },
      models: [
        {
          id: 'mock-pro',
          baseModelId: 'mock-pro',
          displayName: 'Mock Pro',
          harnessId: 'mock',
          supportsThinking: true,
          efforts: [{ level: 'high', label: 'High' }],
        },
      ],
      scannedAt: now,
    },
  ];

  const items: Item[] = [
    {
      id: 'item_md_1',
      projectId: null,
      title: 'Deliver hello-world page',
      summary: 'Verify third-pane Markdown & link routing',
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

  const sessions: Session[] = [
    {
      id: 'sess_md_main',
      botId: TINA_SYSTEM_BOT_ID,
      itemId: null,
      projectId: null,
      kind: 'bot_main',
      title: 'Tina · Main',
      harnessId: 'mock',
      modelId: 'mock-pro',
      thinkingLevel: 'high',
      worktreePath: null,
      branchName: null,
      jsonlPath: '/data/transcripts/sess_md_main.jsonl',
      parentSessionId: null,
      forkFromTurnId: null,
      externalSessionId: null,
      status: 'idle',
      createdAt: now,
      updatedAt: now,
      lastActivityAt: now,
    },
    {
      id: 'sess_md_item',
      botId: TINA_SYSTEM_BOT_ID,
      itemId: 'item_md_1',
      projectId: null,
      kind: 'item_primary',
      title: 'Item · Deliver hello-world page',
      harnessId: 'mock',
      modelId: 'mock-pro',
      thinkingLevel: 'high',
      worktreePath: null,
      branchName: null,
      jsonlPath: '/data/transcripts/sess_md_item.jsonl',
      parentSessionId: null,
      forkFromTurnId: null,
      externalSessionId: null,
      status: 'idle',
      createdAt: now,
      updatedAt: now,
      lastActivityAt: now,
    },
  ];

  const itemMarkdown = [
    '## 交付总结',
    '',
    '已完成 **Hello World 页面**，包含核心模块 `index.html`：',
    '',
    '- 页面预览：[hello-world.html](file:///workspace/%E4%BA%A4%E4%BB%98/hello-world.html)',
    '- 参考文档：[MDN Web Docs](https://developer.mozilla.org/en-US/)',
    '',
    '| 文件名 | 类型 | 状态 | 说明 |',
    '| :--- | :--- | :---: | :--- |',
    '| `hello-world.html` | HTML5 | 完成 | 交互式欢迎页面 |',
  ].join('\n');

  const centerMarkdown = [
    '请查看交付文件 [hello-world.html](file:///workspace/%E4%BA%A4%E4%BB%98/hello-world.html) 或访问 [Example Docs](https://example.com/docs)。',
  ].join('\n');

  const turnsBySession: Record<string, TranscriptTurnSummary[]> = {
    sess_md_main: [
      {
        turnId: 'turn_center_links',
        role: 'assistant',
        content: centerMarkdown,
        timestamp: now,
      },
    ],
  };

  const itemEventsByItem: Record<string, ItemEvent[]> = {
    item_md_1: [
      {
        id: 'ievt_md_1',
        itemId: 'item_md_1',
        kind: 'deliverable',
        authorRole: 'tina',
        authorBotId: TINA_SYSTEM_BOT_ID,
        linkedSessionId: 'sess_md_item',
        content: itemMarkdown,
        metadata: null,
        createdAt: now,
      },
    ],
  };

  const previewReadCalls: Array<{ path: string; sessionId?: string }> = [];

  const client: TinaDaemonClientLike = {
    httpUrl: 'http://127.0.0.1:17610',
    wsUrl: 'ws://127.0.0.1:17610/ws',
    init: vi.fn(async () => ({
      httpUrl: 'http://127.0.0.1:17610',
      wsUrl: 'ws://127.0.0.1:17610/ws',
    })),
    subscribeEvents: vi.fn((_onEvent, onState) => {
      onState?.('connected' as ConnectionState);
      return () => undefined;
    }),
    call: vi.fn(async <M extends RpcMethodName>(method: M, params?: unknown) => {
      switch (method) {
        case 'projects.list':
          return { projects: [] } as RpcMethodMap[M]['result'];
        case 'bots.list':
          return { bots } as RpcMethodMap[M]['result'];
        case 'sessions.list':
          return { sessions } as RpcMethodMap[M]['result'];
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
          return { items } as RpcMethodMap[M]['result'];
        case 'items.events': {
          const { itemId } = params as { itemId: string };
          return {
            item: items.find((i) => i.id === itemId) ?? items[0]!,
            events: [...(itemEventsByItem[itemId] ?? [])],
            approvals: [],
          } as RpcMethodMap[M]['result'];
        }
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
          const p = params as { path: string; sessionId?: string };
          previewReadCalls.push(p);
          const result: PreviewFileResult = {
            path: p.path,
            name: 'hello-world.html',
            mimeType: 'text/html',
            language: 'html',
            isBinary: false,
            sizeBytes: 128,
            content: '<!doctype html><html><body><h1>Hello Tina!</h1></body></html>',
          };
          return result as RpcMethodMap[M]['result'];
        }
        default:
          return {} as RpcMethodMap[M]['result'];
      }
    }) as TinaDaemonClientLike['call'],
  };

  return { client, previewReadCalls };
}

describe('Third-pane Markdown rendering, unified link routing, and HTML preview', () => {
  const originalTina = window.tina;

  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    window.tina = originalTina;
    vi.restoreAllMocks();
  });

  it('decodes file:// URLs with URL-encoded UTF-8 paths and line fragments cleanly', () => {
    expect(
      parseFileUrlToLocalPath('file:///workspace/%E4%BA%A4%E4%BB%98/hello-world.html'),
    ).toBe('/workspace/交付/hello-world.html');
    expect(parseFileUrlToLocalPath('file:///repo/src/app.ts#L10-L25')).toBe(
      '/repo/src/app.ts',
    );
    expect(parseFileUrlToLocalPath('https://example.com')).toBeNull();
    expect(toLocalFileUrl('/workspace/交付/hello-world.html')).toBe(
      'file:///workspace/%E4%BA%A4%E4%BB%98/hello-world.html',
    );
  });

  it('renders full Markdown in RightItemsPane, opens https:// via openExternal, and opens file:// HTML in PreviewSplitPane with preview/source toggle', async () => {
    const user = userEvent.setup();
    const openExternal = vi.fn(async () => true);
    window.tina = {
      platform: 'darwin',
      getDaemonEndpoint: vi.fn(),
      checkDaemonHealth: vi.fn(),
      openExternal,
      windowControl: vi.fn(),
      pickFiles: vi.fn(),
      saveClipboardImage: vi.fn(),
      getPathForFile: vi.fn(),
      invokeRpc: vi.fn(),
      onDaemonEvent: vi.fn(() => () => undefined),
      onNavigateItem: vi.fn(() => () => undefined),
    };

    const { client, previewReadCalls } = createMarkdownRoutingMockClient();
    render(<App client={client} />);

    // 1. Center pane: clicking https:// link opens system browser directly (no PreviewSplitPane)
    const center = await screen.findByTestId('center-chat-pane');
    const centerExtLink = await within(center).findByRole('link', {
      name: 'Example Docs',
    });
    expect(centerExtLink).toHaveAttribute('data-link-kind', 'external');
    await user.click(centerExtLink);
    expect(openExternal).toHaveBeenCalledWith('https://example.com/docs');
    expect(screen.queryByTestId('preview-split-pane')).not.toBeInTheDocument();

    // 2. RightItemsPane: open Item and verify full Markdown rendering (heading, bold, code, list, table)
    const right = screen.getByTestId('right-items-pane');
    await user.click(within(right).getByText('Deliver hello-world page'));

    const itemThread = await within(right).findByTestId('item-detail-thread');
    const heading = await within(itemThread).findByRole('heading', {
      level: 2,
      name: '交付总结',
    });
    expect(heading).toBeInTheDocument();
    // Verify Markdown bubble stays strictly width-constrained and renders Markdown elements
    const assistantBubble = heading.closest('[data-role="tina"]') as HTMLElement;
    expect(assistantBubble).toHaveClass('min-w-0', 'overflow-hidden');
    expect(within(assistantBubble).getByText('Hello World 页面')).toBeInTheDocument();
    expect(within(assistantBubble).getByText('index.html').tagName.toLowerCase()).toBe('code');
    expect(within(assistantBubble).getByTestId('markdown-table-scroll')).toBeInTheDocument();

    // 3. Clicking https:// inside RightItemsPane opens default browser via openExternal
    const itemExtLink = within(itemThread).getByRole('link', { name: 'MDN Web Docs' });
    await user.click(itemExtLink);
    expect(openExternal).toHaveBeenCalledWith('https://developer.mozilla.org/en-US/');
    expect(screen.queryByTestId('preview-split-pane')).not.toBeInTheDocument();

    // 4. Clicking file:// link inside RightItemsPane opens PreviewSplitPane with decoded local path
    const itemFileLink = within(itemThread).getByRole('link', {
      name: 'hello-world.html',
    });
    expect(itemFileLink).toHaveAttribute('data-link-kind', 'file');
    expect(itemFileLink).toHaveAttribute(
      'data-file-path',
      '/workspace/交付/hello-world.html',
    );
    await user.click(itemFileLink);

    const previewPane = await screen.findByTestId('preview-split-pane');
    await waitFor(() => {
      expect(previewReadCalls.length).toBeGreaterThanOrEqual(1);
    });
    expect(previewReadCalls[0]).toEqual({
      path: '/workspace/交付/hello-world.html',
      sessionId: 'sess_md_item',
    });
    expect(previewReadCalls[0]).not.toHaveProperty('baseDir');

    // 5. HTML Preview defaults to sandboxed web preview iframe, toggles to source, and opens externally
    const iframe = await within(previewPane).findByTestId('html-preview-iframe');
    expect(iframe).toHaveAttribute('sandbox', 'allow-scripts allow-forms');
    expect(iframe).toHaveAttribute(
      'srcdoc',
      '<!doctype html><html><body><h1>Hello Tina!</h1></body></html>',
    );

    // Switch to source view
    await user.click(within(previewPane).getByTestId('html-view-source-btn'));
    await waitFor(() => {
      expect(within(previewPane).queryByTestId('html-preview-iframe')).not.toBeInTheDocument();
      expect(previewPane).toHaveTextContent('Hello Tina!');
    });

    // Switch back to web preview
    await user.click(within(previewPane).getByTestId('html-view-preview-btn'));
    expect(await within(previewPane).findByTestId('html-preview-iframe')).toBeInTheDocument();

    // Click "在默认浏览器打开" -> invokes openExternal with file:// URL
    await user.click(within(previewPane).getByTestId('html-open-external-btn'));
    expect(openExternal).toHaveBeenCalledWith(
      'file:///workspace/%E4%BA%A4%E4%BB%98/hello-world.html',
    );
  });

  it('falls back to window.open for external links when window.tina bridge is unavailable', async () => {
    const user = userEvent.setup();
    window.tina = undefined;
    const windowOpenSpy = vi.spyOn(window, 'open').mockImplementation(() => null);

    const { client } = createMarkdownRoutingMockClient();
    render(<App client={client} />);

    const center = await screen.findByTestId('center-chat-pane');
    const centerExtLink = await within(center).findByRole('link', {
      name: 'Example Docs',
    });
    await user.click(centerExtLink);
    expect(windowOpenSpy).toHaveBeenCalledWith(
      'https://example.com/docs',
      '_blank',
      'noopener,noreferrer',
    );
  });
});
