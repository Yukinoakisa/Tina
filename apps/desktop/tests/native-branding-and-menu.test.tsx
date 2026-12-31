import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MenuItemConstructorOptions } from 'electron';
import {
  TINA_SYSTEM_BOT_ID,
  type Bot,
  type DaemonEventEnvelope,
  type HarnessDescriptor,
  type RpcMethodMap,
  type RpcMethodName,
  type Session,
} from '@tina/core';
import {
  buildDesktopMenuTemplate,
  type DesktopMenuAction,
} from '../electron/menu.js';
import { App } from '../src/App.js';
import type { TinaMenuAction } from '../src/env.d.js';
import type {
  ConnectionState,
  TinaDaemonClientLike,
} from '../src/lib/daemon-client.js';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(TESTS_DIR, '..');

function createMockClient(): TinaDaemonClientLike {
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
  const sessions: Session[] = [
    {
      id: 'sess_main_menu',
      botId: TINA_SYSTEM_BOT_ID,
      itemId: null,
      projectId: null,
      kind: 'bot_main',
      title: 'Tina · 主会话',
      harnessId: 'mock',
      modelId: 'mock-fast',
      thinkingLevel: 'medium',
      worktreePath: null,
      branchName: null,
      jsonlPath: '/data/transcripts/sess_main_menu.jsonl',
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

  return {
    httpUrl: 'http://127.0.0.1:17695',
    wsUrl: 'ws://127.0.0.1:17695/ws',
    init: vi.fn(async () => ({
      httpUrl: 'http://127.0.0.1:17695',
      wsUrl: 'ws://127.0.0.1:17695/ws',
    })),
    subscribeEvents: vi.fn(
      (_onEvent: (env: DaemonEventEnvelope) => void, onState?: (s: ConnectionState) => void) => {
        onState?.('connected');
        return () => {};
      },
    ),
    call: vi.fn(async <M extends RpcMethodName>(method: M, params?: unknown) => {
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
}

function getSubmenu(menu: MenuItemConstructorOptions | undefined): MenuItemConstructorOptions[] {
  return Array.isArray(menu?.submenu) ? menu.submenu : [];
}

describe('macOS desktop branding, icons, and native Chinese menu bar', () => {
  afterEach(() => {
    delete window.tina;
  });

  it('ships minimalist Tina SVG, multi-resolution PNGs, and macOS .icns assets', () => {
    const assetsDir = path.join(DESKTOP_ROOT, 'assets');
    const expectedFiles = [
      'icon.svg',
      'icon.png',
      'icon-16.png',
      'icon-32.png',
      'icon-64.png',
      'icon-128.png',
      'icon-256.png',
      'icon-512.png',
      'icon-1024.png',
      'icon.icns',
    ];
    for (const fileName of expectedFiles) {
      const fullPath = path.join(assetsDir, fileName);
      expect(fs.existsSync(fullPath), `Missing icon asset: ${fileName}`).toBe(true);
      expect(fs.statSync(fullPath).size).toBeGreaterThan(0);
    }

    const svg = fs.readFileSync(path.join(assetsDir, 'icon.svg'), 'utf8');
    expect(svg).toContain('#2563EB');
    expect(svg).toContain('#FCFBF8');
  });

  it('builds the complete macOS Chinese application menu with native Edit roles and action callbacks', () => {
    const dispatched: DesktopMenuAction[] = [];
    const template = buildDesktopMenuTemplate({
      platform: 'darwin',
      appName: 'Tina',
      onAction: (action) => dispatched.push(action),
    });

    expect(template.map((m) => m.label)).toEqual(['Tina', '编辑', '视图', '窗口']);

    const [tinaMenu, editMenu, viewMenu, windowMenu] = template;
    const tinaItems = getSubmenu(tinaMenu);
    const editItems = getSubmenu(editMenu);
    const viewItems = getSubmenu(viewMenu);
    const windowItems = getSubmenu(windowMenu);

    // Tina app menu
    expect(tinaItems.find((i) => i.role === 'about')?.label).toBe('关于 Tina');
    const settingsItem = tinaItems.find((i) => i.label === '设置…');
    expect(settingsItem?.accelerator).toBe('CommandOrControl+,');
    expect(tinaItems.find((i) => i.role === 'hide')?.accelerator).toBe('Command+H');
    expect(tinaItems.find((i) => i.role === 'quit')?.accelerator).toBe('Command+Q');

    // Edit menu preserves standard OS roles for ⌘Z/⌘X/⌘C/⌘V/⌘A in packaged builds
    expect(
      editItems.filter((i) => i.type !== 'separator').map((i) => [i.label, i.role]),
    ).toEqual([
      ['撤销', 'undo'],
      ['重做', 'redo'],
      ['剪切', 'cut'],
      ['复制', 'copy'],
      ['粘贴', 'paste'],
      ['全选', 'selectAll'],
    ]);

    // View menu
    const toggleSidebarItem = viewItems.find((i) => i.label === '切换侧边栏');
    const commandPaletteItem = viewItems.find((i) => i.label === '命令面板');
    expect(toggleSidebarItem?.accelerator).toBe('CommandOrControl+\\');
    expect(commandPaletteItem?.accelerator).toBe('CommandOrControl+K');
    expect(viewItems.find((i) => i.role === 'resetZoom')?.label).toBe('实际大小');
    expect(viewItems.find((i) => i.role === 'zoomIn')?.label).toBe('放大');
    expect(viewItems.find((i) => i.role === 'zoomOut')?.label).toBe('缩小');
    expect(viewItems.find((i) => i.role === 'toggleDevTools')?.label).toBe('开发者工具');

    // Window menu
    expect(
      windowItems.filter((i) => i.type !== 'separator').map((i) => [i.label, i.role]),
    ).toEqual([
      ['最小化', 'minimize'],
      ['缩放', 'zoom'],
      ['关闭', 'close'],
    ]);

    // Trigger custom menu actions safely
    settingsItem?.click?.({} as never, undefined, {} as never);
    commandPaletteItem?.click?.({} as never, undefined, {} as never);
    toggleSidebarItem?.click?.({} as never, undefined, {} as never);
    expect(dispatched).toEqual([
      'open-settings',
      'toggle-command-palette',
      'toggle-sidebar',
    ]);
  });

  it('wires preload onMenuAction to open Settings, toggle Command Palette, and toggle Sidebar in App', async () => {
    let menuListener: ((payload: { action: TinaMenuAction }) => void) | null = null;
    const unsubscribeSpy = vi.fn();

    window.tina = {
      platform: 'darwin',
      getDaemonEndpoint: vi.fn(),
      checkDaemonHealth: vi.fn(),
      openExternal: vi.fn(async () => true),
      windowControl: vi.fn(async () => true),
      invokeRpc: vi.fn(),
      onDaemonEvent: vi.fn(() => () => {}),
      onMenuAction: vi.fn((listener) => {
        menuListener = listener;
        return unsubscribeSpy;
      }),
    };

    const client = createMockClient();
    const { unmount } = render(<App client={client} />);

    await waitFor(() => {
      expect(screen.getByTestId('left-sidebar')).toBeInTheDocument();
    });
    expect(menuListener).not.toBeNull();

    // 1. Toggle Sidebar via native menu action
    act(() => {
      menuListener?.({ action: 'toggle-sidebar' });
    });
    await waitFor(() => {
      expect(screen.queryByTestId('left-sidebar')).not.toBeInTheDocument();
    });
    act(() => {
      menuListener?.({ action: 'toggle-sidebar' });
    });
    await waitFor(() => {
      expect(screen.getByTestId('left-sidebar')).toBeInTheDocument();
    });

    // 2. Toggle Command Palette via native menu action
    act(() => {
      menuListener?.({ action: 'toggle-command-palette' });
    });
    await waitFor(() => {
      expect(screen.getByTestId('command-palette')).toBeInTheDocument();
    });
    act(() => {
      menuListener?.({ action: 'toggle-command-palette' });
    });
    await waitFor(() => {
      expect(screen.queryByTestId('command-palette')).not.toBeInTheDocument();
    });

    // 3. Open Settings via native menu action
    act(() => {
      menuListener?.({ action: 'open-settings' });
    });
    await waitFor(() => {
      expect(screen.getByTestId('settings-modal')).toBeInTheDocument();
    });

    unmount();
    expect(unsubscribeSpy).toHaveBeenCalledTimes(1);
  });
});
