import { useEffect, useState } from 'react';
import { Switch } from '@base-ui/react/switch';
import {
  ArrowLeft,
  ArrowUp,
  FileCode2,
  GitCompareArrows,
  Globe,
  Moon,
  Plus,
  Settings,
  Sun,
  X,
} from 'lucide-react';
import type {
  AccentPalette,
  ItemStatus,
  PreviewTarget,
  ThemeMode,
} from '@tina/core';

interface DemoItem {
  id: string;
  title: string;
  status: ItemStatus;
  summary: string;
  needsDecision?: {
    prompt: string;
    options: string[];
  };
}

const DEMO_ITEMS: DemoItem[] = [
  {
    id: 'item-1',
    title: 'Implement SQLite WAL migration runner',
    status: 'needs_you',
    summary: 'Waiting for confirmation on backup retention policy',
    needsDecision: {
      prompt: 'Keep 7 daily WAL snapshots before pruning?',
      options: ['Keep 7 snapshots', 'Keep 3 snapshots'],
    },
  },
  {
    id: 'item-2',
    title: 'Wire Unix Socket transport in daemon',
    status: 'in_progress',
    summary: 'NDJSON framing and RPC dispatch ready for M2 tests',
  },
  {
    id: 'item-3',
    title: 'Verify Tailwind v4 Warm Paper tokens',
    status: 'done',
    summary: 'Light default + Graphite dark + accent palettes verified',
  },
];

export function App() {
  const [theme, setTheme] = useState<ThemeMode>('light');
  const [accent, setAccent] = useState<AccentPalette>('slate');
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
  const [previewTarget, setPreviewTarget] = useState<PreviewTarget | null>(null);
  const [draft, setDraft] = useState('');

  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle('dark', theme === 'dark');
    root.dataset['accent'] = accent;
  }, [theme, accent]);

  const activeItem = DEMO_ITEMS.find((item) => item.id === selectedItemId) ?? null;

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-canvas text-ink text-[13px]">
      {/* Left Pane: Bots & Sessions + quiet bottom Settings */}
      <aside className="flex w-[var(--sidebar-w)] shrink-0 flex-col bg-sidebar select-none">
        <div className="flex h-[var(--titlebar-h)] items-center justify-between px-3 pt-1">
          <span className="text-[13px] font-semibold tracking-tight text-ink">
            Tina
          </span>
          <button
            type="button"
            className="flex h-6 w-6 items-center justify-center rounded-sm text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink transition-colors"
            title="New session"
          >
            <Plus size={15} strokeWidth={1.5} />
          </button>
        </div>

        <nav className="flex-1 overflow-y-auto px-2 py-2 space-y-4">
          <div>
            <div className="px-2 pb-1 text-[11px] font-medium text-ink-muted">
              Coordinator
            </div>
            <button
              type="button"
              className="flex w-full items-center gap-2 rounded-sm bg-[var(--bg-active)] px-2 py-1.5 text-left font-medium text-ink"
            >
              <span className="h-2 w-2 rounded-full bg-accent" />
              <span className="truncate">Tina · Main</span>
            </button>
          </div>

          <div>
            <div className="px-2 pb-1 text-[11px] font-medium text-ink-muted">
              Specialists
            </div>
            <div className="space-y-0.5 text-ink-secondary">
              <div className="flex items-center justify-between rounded-sm px-2 py-1.5 hover:bg-[var(--bg-hover)]">
                <span className="truncate">Builder · sqlite-wal</span>
                <span className="h-1.5 w-1.5 rounded-full bg-running" />
              </div>
              <div className="flex items-center justify-between rounded-sm px-2 py-1.5 hover:bg-[var(--bg-hover)]">
                <span className="truncate">Reviewer · rpc-contract</span>
              </div>
            </div>
          </div>
        </nav>

        <div className="tina-inset-divider" />
        <div className="flex items-center justify-between px-3 py-2.5">
          <button
            type="button"
            className="flex items-center gap-2 rounded-sm px-1.5 py-1 text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink transition-colors"
          >
            <Settings size={15} strokeWidth={1.5} />
            <span>Settings</span>
          </button>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setAccent(accent === 'slate' ? 'terracotta' : 'slate')}
              className="h-4 w-4 rounded-full bg-accent transition-transform active:scale-95"
              title={`Switch accent (${accent})`}
            />
            <Switch.Root
              checked={theme === 'dark'}
              onCheckedChange={(checked) => setTheme(checked ? 'dark' : 'light')}
              aria-label="Toggle dark theme"
              className="flex h-6 w-6 items-center justify-center rounded-sm text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink transition-colors"
            >
              {theme === 'dark' ? (
                <Sun size={14} strokeWidth={1.5} />
              ) : (
                <Moon size={14} strokeWidth={1.5} />
              )}
            </Switch.Root>
          </div>
        </div>
      </aside>

      {/* Center Pane: Pure Conversation + Bottom Composer */}
      <main className="flex min-w-[420px] flex-1 flex-col bg-canvas">
        <header className="flex h-[var(--titlebar-h)] items-center justify-between px-6">
          <span className="text-[13px] font-medium text-ink-secondary">
            Tina · Workspace
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() =>
                setPreviewTarget({
                  kind: 'diff',
                  sessionId: 'sess-main',
                  scope: 'worktree',
                  title: 'Working tree diff',
                })
              }
              className="flex items-center gap-1 rounded-sm px-2 py-1 text-[12px] text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink transition-colors"
            >
              <GitCompareArrows size={14} strokeWidth={1.5} />
              <span className="tabular-nums">+142 -18</span>
            </button>
            <button
              type="button"
              onClick={() =>
                setPreviewTarget({
                  kind: 'file',
                  path: 'docs/ARCHITECTURE.md',
                  title: 'ARCHITECTURE.md',
                })
              }
              className="flex items-center gap-1 rounded-sm px-2 py-1 text-[12px] text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink transition-colors"
            >
              <FileCode2 size={14} strokeWidth={1.5} />
              <span>File</span>
            </button>
            <button
              type="button"
              onClick={() =>
                setPreviewTarget({
                  kind: 'url',
                  url: 'https://github.com/Yukinoakisa/Tina',
                  title: 'GitHub Repository',
                })
              }
              className="flex items-center gap-1 rounded-sm px-2 py-1 text-[12px] text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink transition-colors"
            >
              <Globe size={14} strokeWidth={1.5} />
              <span>URL</span>
            </button>
          </div>
        </header>

        <div className="flex-1 overflow-y-auto px-6 py-6">
          <div className="mx-auto max-w-[var(--chat-max-w)] space-y-5">
            <div className="ml-auto max-w-[80%] rounded-md bg-surface px-4 py-3 text-[14px] leading-[1.65] shadow-[var(--shadow-card)]">
              Initialize the Tina ADE monorepo with SQLite WAL schema and Warm Paper UI tokens.
            </div>

            <div className="space-y-2 text-[14px] leading-[1.65] text-ink">
              <p>
                Workspace scaffold is active. Specialist sessions remain isolated per{' '}
                <code className="rounded-xs bg-[var(--bg-surface-soft)] px-1.5 py-0.5 font-mono text-[12.5px]">
                  (bot_id, item_id)
                </code>{' '}
                while decisions surface exclusively inside each Item thread on the right.
              </p>
            </div>
          </div>
        </div>

        {/* Bottom Composer */}
        <div className="px-6 pb-4">
          <div className="mx-auto max-w-[var(--chat-max-w)] rounded-lg bg-surface p-2.5 shadow-[var(--shadow-composer)]">
            <textarea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              rows={2}
              placeholder="Message Tina..."
              className="w-full resize-none bg-transparent px-1.5 py-1 text-[14px] leading-[1.6] text-ink placeholder:text-ink-muted focus:outline-none"
            />
            <div className="flex items-center justify-between pt-1.5">
              <div className="flex items-center gap-1.5 text-[12px] text-ink-secondary">
                <span className="rounded-sm px-2 py-1 hover:bg-[var(--bg-hover)]">
                  claude · Opus 4
                </span>
                <span className="rounded-sm px-2 py-1 hover:bg-[var(--bg-hover)]">
                  Thinking: Medium
                </span>
              </div>
              <button
                type="button"
                disabled={draft.trim().length === 0}
                className="flex h-7 w-7 items-center justify-center rounded-sm bg-[var(--action-primary-bg)] text-[var(--action-primary-fg)] disabled:opacity-35 transition-opacity"
                aria-label="Send message"
              >
                <ArrowUp size={15} strokeWidth={1.75} />
              </button>
            </div>
          </div>
        </div>
      </main>

      {/* On-Demand Preview Split Pane (hidden unless a diff/file/url target is active) */}
      {previewTarget && (
        <section className="flex w-[var(--preview-pane-w)] shrink-0 flex-col bg-surface shadow-[var(--shadow-card)]">
          <header className="flex h-[var(--titlebar-h)] items-center justify-between px-4">
            <span className="truncate text-[13px] font-medium text-ink">
              {previewTarget.title ?? previewTarget.kind.toUpperCase()}
            </span>
            <button
              type="button"
              onClick={() => setPreviewTarget(null)}
              className="flex h-6 w-6 items-center justify-center rounded-sm text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink"
              aria-label="Close preview"
            >
              <X size={15} strokeWidth={1.5} />
            </button>
          </header>
          <div className="tina-inset-divider" />
          <div className="flex-1 overflow-auto p-4 font-mono text-[12.5px] text-ink-secondary">
            Preview target: {JSON.stringify(previewTarget, null, 2)}
          </div>
        </section>
      )}

      {/* Right Pane: Pure Items Board (click an Item to enter its in-place chat + Needs you card) */}
      <aside className="flex w-[var(--right-items-w)] shrink-0 flex-col bg-right">
        <header className="flex h-[var(--titlebar-h)] items-center justify-between px-4">
          {activeItem ? (
            <button
              type="button"
              onClick={() => setSelectedItemId(null)}
              className="flex items-center gap-1.5 text-[13px] font-medium text-ink-secondary hover:text-ink"
            >
              <ArrowLeft size={14} strokeWidth={1.5} />
              <span className="truncate">{activeItem.title}</span>
            </button>
          ) : (
            <span className="text-[13px] font-semibold text-ink">Items</span>
          )}
        </header>

        <div className="flex-1 overflow-y-auto px-3 py-2 space-y-2.5">
          {activeItem ? (
            <div className="space-y-3">
              <div className="rounded-md bg-[var(--bg-bubble-ai)] p-3 text-[13px] leading-relaxed text-ink shadow-[var(--shadow-card)]">
                {activeItem.summary}
              </div>

              {activeItem.needsDecision && (
                <div className="rounded-md bg-surface p-3 shadow-[var(--shadow-card)] border-l-2 border-needs-you space-y-2.5">
                  <div className="text-[11px] font-medium text-needs-you">
                    Needs you
                  </div>
                  <p className="text-[13px] text-ink">
                    {activeItem.needsDecision.prompt}
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {activeItem.needsDecision.options.map((opt, idx) => (
                      <button
                        key={opt}
                        type="button"
                        className={
                          idx === 0
                            ? 'rounded-sm bg-[var(--action-primary-bg)] px-2.5 py-1 text-[12px] font-medium text-[var(--action-primary-fg)]'
                            : 'rounded-sm bg-[var(--bg-surface-soft)] px-2.5 py-1 text-[12px] text-ink-secondary hover:bg-[var(--bg-hover)]'
                        }
                      >
                        {opt}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          ) : (
            DEMO_ITEMS.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setSelectedItemId(item.id)}
                className="w-full rounded-md bg-surface p-3 text-left shadow-[var(--shadow-card)] hover:bg-[var(--bg-elevated)] transition-colors space-y-1"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-medium text-ink">{item.title}</span>
                  <span
                    className={
                      item.status === 'needs_you'
                        ? 'shrink-0 rounded-xs bg-[var(--status-needs-you-soft)] px-1.5 py-0.5 text-[11px] font-medium text-needs-you'
                        : item.status === 'in_progress'
                          ? 'shrink-0 rounded-xs bg-[var(--status-running-soft)] px-1.5 py-0.5 text-[11px] font-medium text-running'
                          : 'shrink-0 rounded-xs bg-[var(--status-done-soft)] px-1.5 py-0.5 text-[11px] font-medium text-done'
                    }
                  >
                    {item.status === 'needs_you'
                      ? 'Needs you'
                      : item.status === 'in_progress'
                        ? 'In progress'
                        : 'Done'}
                  </span>
                </div>
                <p className="line-clamp-2 text-[12px] text-ink-secondary">
                  {item.summary}
                </p>
              </button>
            ))
          )}
        </div>
      </aside>
    </div>
  );
}
