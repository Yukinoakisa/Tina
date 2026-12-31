import { useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  PanelLeftClose,
  Pencil,
  Plus,
  Search,
  Settings,
  SquarePen,
  Trash2,
} from 'lucide-react';
import { TINA_SYSTEM_BOT_ID, type Bot } from '@tina/core';
import { useTinaStore } from '../store/useTinaStore.js';

interface LeftSidebarProps {
  onOpenBotEditor: (bot: Bot | null) => void;
}

export function LeftSidebar({ onOpenBotEditor }: LeftSidebarProps) {
  const {
    bots,
    sessions,
    items,
    activeSessionId,
    setActiveSessionId,
    setSidebarCollapsed,
    openSettings,
    setCommandPaletteOpen,
    createSession,
    deleteSession,
    streamingBySessionId,
  } = useTinaStore();

  const [collapsedBots, setCollapsedBots] = useState<Record<string, boolean>>({});

  const sortedBots = useMemo(() => {
    return [...bots].sort((a, b) => {
      if (a.isSystem || a.id === TINA_SYSTEM_BOT_ID) return -1;
      if (b.isSystem || b.id === TINA_SYSTEM_BOT_ID) return 1;
      return a.name.localeCompare(b.name);
    });
  }, [bots]);

  // Show active Bot-level & forked sessions in the left sidebar; keep Item threads dedicated to the right pane.
  const sidebarSessionsByBot = useMemo(() => {
    const map = new Map<string, typeof sessions>();
    for (const s of sessions) {
      if (s.kind === 'item_primary' && s.botId === TINA_SYSTEM_BOT_ID) {
        continue;
      }
      if (s.status === 'archived' && s.id !== activeSessionId) {
        continue;
      }
      const list = map.get(s.botId) ?? [];
      list.push(s);
      map.set(s.botId, list);
    }
    return map;
  }, [sessions, activeSessionId]);

  const needsYouItemIds = useMemo(
    () => new Set(items.filter((i) => i.status === 'needs_you').map((i) => i.id)),
    [items],
  );

  const toggleBotCollapse = (botId: string) => {
    setCollapsedBots((prev) => ({ ...prev, [botId]: !prev[botId] }));
  };

  return (
    <aside
      data-testid="left-sidebar"
      className="flex h-full w-full flex-col bg-sidebar text-ink select-none"
    >
      {/* Top minimal bar */}
      <div className="tina-drag-region flex h-[var(--titlebar-h)] shrink-0 items-center justify-between px-3">
        <span className="pl-1 text-[13px] font-semibold tracking-tight text-ink">
          Tina
        </span>
        <div className="tina-no-drag flex items-center gap-1">
          <button
            type="button"
            onClick={() => void createSession(TINA_SYSTEM_BOT_ID)}
            title="New session"
            aria-label="New session"
            className="flex h-7 w-7 items-center justify-center rounded-sm text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink transition-colors"
          >
            <SquarePen size={16} strokeWidth={1.5} />
          </button>
          <button
            type="button"
            onClick={() => setSidebarCollapsed(true)}
            title="Collapse sidebar (⌘\)"
            aria-label="Collapse sidebar"
            className="flex h-7 w-7 items-center justify-center rounded-sm text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink transition-colors"
          >
            <PanelLeftClose size={16} strokeWidth={1.5} />
          </button>
        </div>
      </div>

      {/* Quick search / Command Palette trigger */}
      <div className="px-2.5 pb-2.5 pt-0.5 flex items-center gap-1.5 shrink-0">
        <button
          type="button"
          onClick={() => setCommandPaletteOpen(true)}
          aria-label="Open command palette"
          className="flex h-[30px] flex-1 items-center justify-between rounded-sm bg-[var(--bg-surface-soft)] px-2.5 text-[12px] text-ink-muted hover:bg-[var(--bg-hover)] hover:text-ink-secondary transition-colors"
        >
          <span className="flex items-center gap-1.5">
            <Search size={14} strokeWidth={1.5} />
            <span>Search...</span>
          </span>
          <span className="tina-kbd">⌘K</span>
        </button>
        <button
          type="button"
          onClick={() => onOpenBotEditor(null)}
          title="New specialist Bot"
          aria-label="New Bot"
          className="flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-sm bg-[var(--bg-surface-soft)] text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink transition-colors"
        >
          <Plus size={16} strokeWidth={1.5} />
        </button>
      </div>

      {/* Bots & per-Bot isolated sessions */}
      <nav
        aria-label="Bots and sessions"
        className="flex-1 overflow-y-auto px-2 pb-3 space-y-3"
      >
        {sortedBots.map((bot) => {
          const botSessions = sidebarSessionsByBot.get(bot.id) ?? [];
          const isCollapsed = collapsedBots[bot.id] ?? false;
          const isLead = bot.isSystem || bot.id === TINA_SYSTEM_BOT_ID;
          const hasRunningSession = botSessions.some(
            (s) => s.status === 'streaming' || Boolean(streamingBySessionId[s.id]?.active),
          );

          return (
            <div key={bot.id} className="space-y-0.5">
              <div className="group flex h-7 items-center justify-between rounded-sm px-2 hover:bg-[var(--bg-hover)] transition-colors">
                <button
                  type="button"
                  onClick={() => toggleBotCollapse(bot.id)}
                  className="flex min-w-0 flex-1 items-center gap-2 text-left text-[12.5px] font-medium text-ink-secondary group-hover:text-ink"
                >
                  <span
                    className={`relative flex h-5 w-5 shrink-0 items-center justify-center rounded-[5px] text-[10.5px] font-semibold ${
                      isLead
                        ? 'bg-[var(--action-primary-bg)] text-[var(--action-primary-fg)]'
                        : 'bg-[var(--bg-active)] text-ink'
                    }`}
                  >
                    {bot.name.slice(0, 1).toUpperCase()}
                    {hasRunningSession && (
                      <span
                        className="absolute -bottom-0.5 -right-0.5 h-1.5 w-1.5 rounded-full bg-running"
                        title="Running"
                      />
                    )}
                  </span>
                  <span className="truncate">{bot.name}</span>
                  {isLead && (
                    <span className="text-[11px] font-normal text-ink-muted">
                      Lead
                    </span>
                  )}
                </button>

                <div className="flex items-center gap-0.5">
                  <button
                    type="button"
                    onClick={() => void createSession(bot.id)}
                    title={`New session with ${bot.name}`}
                    aria-label={`New session with ${bot.name}`}
                    className="opacity-0 group-hover:opacity-100 flex h-5 w-5 items-center justify-center rounded-xs text-ink-muted hover:bg-[var(--bg-active)] hover:text-ink transition-opacity"
                  >
                    <Plus size={14} strokeWidth={1.5} />
                  </button>
                  <button
                    type="button"
                    onClick={() => onOpenBotEditor(bot)}
                    title={`Edit ${bot.name}`}
                    aria-label={`Edit ${bot.name}`}
                    className="opacity-0 group-hover:opacity-100 flex h-5 w-5 items-center justify-center rounded-xs text-ink-muted hover:bg-[var(--bg-active)] hover:text-ink transition-opacity"
                  >
                    <Pencil size={13} strokeWidth={1.5} />
                  </button>
                  <button
                    type="button"
                    onClick={() => toggleBotCollapse(bot.id)}
                    aria-label={isCollapsed ? `Expand ${bot.name}` : `Collapse ${bot.name}`}
                    className="flex h-5 w-5 items-center justify-center text-ink-muted"
                  >
                    {isCollapsed ? (
                      <ChevronRight size={14} strokeWidth={1.5} />
                    ) : (
                      <ChevronDown size={14} strokeWidth={1.5} />
                    )}
                  </button>
                </div>
              </div>

              {!isCollapsed && (
                <div className="space-y-0.5">
                  {botSessions.length === 0 ? (
                    <button
                      type="button"
                      onClick={() => void createSession(bot.id)}
                      className="flex h-[28px] w-full items-center rounded-sm pl-7 pr-2 text-left text-[12px] text-ink-muted hover:bg-[var(--bg-hover)] hover:text-ink-secondary transition-colors"
                    >
                      Start a session...
                    </button>
                  ) : (
                    botSessions.map((session) => {
                      const isActive = session.id === activeSessionId;
                      const isStreaming =
                        session.status === 'streaming' ||
                        Boolean(streamingBySessionId[session.id]?.active);
                      const hasNeedsYou =
                        session.itemId !== null && needsYouItemIds.has(session.itemId);

                      return (
                        <div
                          key={session.id}
                          className={`group relative flex h-[29px] items-center justify-between gap-1.5 rounded-sm pl-7 pr-1.5 text-[13px] transition-colors ${
                            isActive
                              ? 'bg-[var(--bg-active)] font-medium text-ink'
                              : 'text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink'
                          }`}
                        >
                          {isActive && (
                            <span className="absolute left-3 top-1/2 h-3 w-[3px] -translate-y-1/2 rounded-full bg-accent" />
                          )}
                          <button
                            type="button"
                            onClick={() => setActiveSessionId(session.id)}
                            className="min-w-0 flex-1 truncate text-left"
                          >
                            {session.title || session.id}
                          </button>

                          <div className="flex shrink-0 items-center gap-1">
                            {isStreaming && (
                              <span
                                className="h-1.5 w-1.5 rounded-full bg-running"
                                title="Generating"
                              />
                            )}
                            {hasNeedsYou && !isStreaming && (
                              <span
                                className="h-1.5 w-1.5 rounded-full bg-needs-you group-hover:hidden"
                                title="Needs you"
                              />
                            )}
                            {botSessions.length > 1 && (
                              <button
                                type="button"
                                onClick={() => void deleteSession(session.id)}
                                title="Delete session"
                                aria-label={`Delete session ${session.title || session.id}`}
                                className="hidden group-hover:inline-flex h-5 w-5 items-center justify-center rounded-xs text-ink-muted hover:bg-[var(--bg-active)] hover:text-ink"
                              >
                                <Trash2 size={13} strokeWidth={1.5} />
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              )}
            </div>
          );
        })}
      </nav>

      {/* Inset hairline + quiet bottom Settings entry */}
      <div className="tina-inset-divider" />
      <div className="p-2 shrink-0">
        <button
          type="button"
          onClick={() => openSettings('appearance')}
          aria-label="Settings"
          className="flex h-8 w-full items-center justify-between rounded-sm px-2.5 text-[13px] text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink transition-colors"
        >
          <span className="flex items-center gap-2">
            <Settings size={16} strokeWidth={1.5} />
            <span>Settings</span>
          </span>
          <span className="tina-kbd">⌘,</span>
        </button>
      </div>
    </aside>
  );
}
