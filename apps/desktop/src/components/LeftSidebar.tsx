import { useEffect, useMemo, useRef, useState } from 'react';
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
import { useImeGuard } from '../lib/ime-guard.js';
import { isCronSession, useTinaStore } from '../store/useTinaStore.js';
import { ConfirmDialog } from './ConfirmDialog.js';

interface LeftSidebarProps {
  onOpenBotEditor: (bot: Bot | null) => void;
}

export function LeftSidebar({ onOpenBotEditor }: LeftSidebarProps) {
  const {
    bots,
    sessions,
    items,
    cronJobs,
    activeSessionId,
    setActiveSessionId,
    setSidebarCollapsed,
    openSettings,
    setCommandPaletteOpen,
    createSession,
    renameSession,
    deleteSession,
    deleteBot,
    streamingBySessionId,
  } = useTinaStore();

  const [collapsedBots, setCollapsedBots] = useState<Record<string, boolean>>({});
  const [pendingDeleteBot, setPendingDeleteBot] = useState<Bot | null>(null);
  const [deletingBot, setDeletingBot] = useState(false);
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState('');
  const renameSettledRef = useRef(false);
  const renameIme = useImeGuard();

  const startRenameSession = (sessionId: string, currentTitle: string) => {
    renameSettledRef.current = false;
    setEditingSessionId(sessionId);
    setEditingTitle(currentTitle);
  };

  const cancelRenameSession = () => {
    renameSettledRef.current = true;
    setEditingSessionId(null);
    setEditingTitle('');
  };

  const commitRenameSession = async (sessionId: string, originalTitle: string) => {
    if (renameSettledRef.current) return;
    renameSettledRef.current = true;
    const trimmed = editingTitle.trim();
    setEditingSessionId(null);
    setEditingTitle('');
    if (!trimmed || trimmed === originalTitle.trim()) {
      return;
    }
    await renameSession(sessionId, trimmed);
  };

  // Automatically expand the owning Bot in the sidebar whenever activeSessionId jumps to one of its sessions.
  useEffect(() => {
    if (!activeSessionId) return;
    const active = sessions.find((s) => s.id === activeSessionId);
    if (!active) return;
    setCollapsedBots((prev) =>
      prev[active.botId] ? { ...prev, [active.botId]: false } : prev,
    );
  }, [activeSessionId, sessions]);

  const handleConfirmDeleteBot = async () => {
    if (!pendingDeleteBot || deletingBot) return;
    setDeletingBot(true);
    try {
      await deleteBot(pendingDeleteBot.id);
      setPendingDeleteBot(null);
    } finally {
      setDeletingBot(false);
    }
  };

  const sortedBots = useMemo(() => {
    return [...bots].sort((a, b) => {
      const aLead = Boolean(a.isSystem || a.isBuiltin || a.id === TINA_SYSTEM_BOT_ID);
      const bLead = Boolean(b.isSystem || b.isBuiltin || b.id === TINA_SYSTEM_BOT_ID);
      if (aLead && !bLead) return -1;
      if (!aLead && bLead) return 1;
      return a.name.localeCompare(b.name);
    });
  }, [bots]);

  const cronSessionIds = useMemo(() => {
    const set = new Set<string>();
    for (const job of cronJobs) {
      if (job.lastSessionId) set.add(job.lastSessionId);
    }
    return set;
  }, [cronJobs]);

  // Show Bot-level & forked sessions in the left sidebar (excluding Cron direct sessions and Tina item_primary sessions).
  const sidebarSessionsByBot = useMemo(() => {
    const map = new Map<string, typeof sessions>();
    for (const s of sessions) {
      if (s.kind === 'item_primary' && s.botId === TINA_SYSTEM_BOT_ID) {
        continue;
      }
      if (isCronSession(s, cronSessionIds)) {
        continue;
      }
      const list = map.get(s.botId) ?? [];
      list.push(s);
      map.set(s.botId, list);
    }
    for (const [botId, list] of map.entries()) {
      list.sort((a, b) => {
        const aArchived = a.status === 'archived' ? 1 : 0;
        const bArchived = b.status === 'archived' ? 1 : 0;
        if (aArchived !== bArchived) return aArchived - bArchived;
        return b.updatedAt.localeCompare(a.updatedAt);
      });
      map.set(botId, list);
    }
    return map;
  }, [sessions, cronSessionIds]);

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
      className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-sidebar text-ink select-none"
    >
      {/* Dedicated macOS hiddenInset traffic-light safe area (zero overlap with red/yellow/green buttons) */}
      <div
        data-testid="traffic-light-safe-area"
        className="tina-drag-region h-[38px] w-full shrink-0"
      />

      {/* Top minimal bar with single clear New Session action + Collapse */}
      <div className="tina-drag-region flex h-8 shrink-0 items-center justify-between px-3">
        <span
          data-testid="sidebar-brand-title"
          className="text-[13.5px] font-semibold tracking-tight text-ink"
        >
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

      {/* Full-width Quick Search / Command Palette trigger (no duplicate + button) */}
      <div className="px-2.5 pb-2.5 pt-1.5 shrink-0">
        <button
          type="button"
          onClick={() => setCommandPaletteOpen(true)}
          aria-label="Open command palette"
          className="flex h-[30px] w-full items-center justify-between rounded-sm bg-[var(--bg-surface-soft)] px-2.5 text-[12px] text-ink-muted hover:bg-[var(--bg-hover)] hover:text-ink-secondary transition-colors"
        >
          <span className="flex items-center gap-1.5">
            <Search size={14} strokeWidth={1.5} />
            <span>Search...</span>
          </span>
          <span className="tina-kbd">⌘K</span>
        </button>
      </div>

      {/* Bots & per-Bot isolated sessions */}
      <nav
        aria-label="Bots and sessions"
        className="flex-1 min-h-0 min-w-0 overflow-y-auto overflow-x-hidden tina-scroll-gutter px-2 pb-3 space-y-3"
      >
        {sortedBots.map((bot) => {
          const botSessions = sidebarSessionsByBot.get(bot.id) ?? [];
          const isCollapsed = collapsedBots[bot.id] ?? false;
          const isLead = Boolean(
            bot.isSystem || bot.isBuiltin || bot.id === TINA_SYSTEM_BOT_ID,
          );
          const hasRunningSession = botSessions.some(
            (s) => s.status === 'streaming' || Boolean(streamingBySessionId[s.id]?.active),
          );

          return (
            <div key={bot.id} data-testid={`sidebar-bot-${bot.slug}`} className="space-y-0.5">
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
                  {!isLead && (
                    <>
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
                        onClick={() => setPendingDeleteBot(bot)}
                        title={`Delete ${bot.name}`}
                        aria-label={`Delete ${bot.name}`}
                        className="opacity-0 group-hover:opacity-100 flex h-5 w-5 items-center justify-center rounded-xs text-ink-muted hover:bg-[var(--bg-active)] hover:text-danger transition-opacity"
                      >
                        <Trash2 size={13} strokeWidth={1.5} />
                      </button>
                    </>
                  )}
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
                      const isArchived = session.status === 'archived';
                      const isStreaming =
                        session.status === 'streaming' ||
                        Boolean(streamingBySessionId[session.id]?.active);
                      const hasNeedsYou =
                        session.itemId !== null && needsYouItemIds.has(session.itemId);

                      const isEditing = editingSessionId === session.id;
                      const currentLabel = session.title || session.id;

                      return (
                        <div
                          key={session.id}
                          className={`group relative flex h-[29px] items-center justify-between gap-1.5 rounded-sm pl-7 pr-1.5 text-[13px] transition-colors ${
                            isActive
                              ? 'bg-[var(--bg-active)] font-medium text-ink'
                              : isArchived
                                ? 'text-ink-muted hover:bg-[var(--bg-hover)] hover:text-ink-secondary'
                                : 'text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink'
                          }`}
                        >
                          {isActive && (
                            <span className="absolute left-3 top-1/2 h-3 w-[3px] -translate-y-1/2 rounded-full bg-accent" />
                          )}
                          {isEditing ? (
                            <input
                              type="text"
                              autoFocus
                              data-testid={`rename-session-input-${session.id}`}
                              aria-label="重命名会话"
                              value={editingTitle}
                              onChange={(e) => setEditingTitle(e.target.value)}
                              onCompositionStart={renameIme.onCompositionStart}
                              onCompositionEnd={renameIme.onCompositionEnd}
                              onKeyDown={(e) => {
                                if (e.key === 'Escape') {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  cancelRenameSession();
                                  return;
                                }
                                if (renameIme.shouldSubmitOnEnter(e, { allowShift: true })) {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  void commitRenameSession(session.id, currentLabel);
                                }
                              }}
                              onBlur={() => {
                                void commitRenameSession(session.id, currentLabel);
                              }}
                              className="min-w-0 flex-1 rounded-xs border border-accent bg-surface px-1.5 py-0.5 text-[12.5px] font-normal text-ink focus:outline-none"
                            />
                          ) : (
                            <>
                              <button
                                type="button"
                                onClick={() => setActiveSessionId(session.id)}
                                onDoubleClick={() => startRenameSession(session.id, currentLabel)}
                                title={currentLabel}
                                className="min-w-0 flex-1 truncate text-left"
                              >
                                {currentLabel}
                              </button>

                              <div className="flex shrink-0 items-center gap-0.5">
                                {isArchived && !isStreaming && (
                                  <span className="rounded-xs bg-[var(--bg-surface-soft)] px-1 py-0.5 text-[10px] text-ink-muted group-hover:hidden">
                                    Archived
                                  </span>
                                )}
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
                                <button
                                  type="button"
                                  data-testid={`rename-session-btn-${session.id}`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    startRenameSession(session.id, currentLabel);
                                  }}
                                  title="重命名会话"
                                  aria-label={`Rename session ${currentLabel}`}
                                  className="hidden group-hover:inline-flex h-5 w-5 items-center justify-center rounded-xs text-ink-muted hover:bg-[var(--bg-active)] hover:text-ink"
                                >
                                  <Pencil size={12} strokeWidth={1.5} />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void deleteSession(session.id)}
                                  title="Delete session"
                                  aria-label={`Delete session ${currentLabel}`}
                                  className="hidden group-hover:inline-flex h-5 w-5 items-center justify-center rounded-xs text-ink-muted hover:bg-[var(--bg-active)] hover:text-ink"
                                >
                                  <Trash2 size={13} strokeWidth={1.5} />
                                </button>
                              </div>
                            </>
                          )}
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

      {/* Quiet New Bot entry below Bot list, above Settings */}
      <div className="px-2 pb-1.5 pt-1 shrink-0">
        <button
          type="button"
          data-testid="sidebar-new-bot-btn"
          onClick={() => onOpenBotEditor(null)}
          aria-label="New Bot"
          className="flex h-8 w-full items-center gap-2 rounded-sm px-2.5 text-[13px] text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink transition-colors"
        >
          <Plus size={15} strokeWidth={1.5} />
          <span>New Bot</span>
        </button>
      </div>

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

      <ConfirmDialog
        open={pendingDeleteBot !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !deletingBot) {
            setPendingDeleteBot(null);
          }
        }}
        title={pendingDeleteBot ? `删除机器人 · ${pendingDeleteBot.name}` : '删除机器人'}
        description="删除该机器人将立即停止其正在运行的任务并删除关联会话，确定继续吗？"
        confirmLabel="确认删除"
        cancelLabel="取消"
        destructive
        loading={deletingBot}
        testId="delete-bot-confirm-dialog"
        confirmTestId="confirm-delete-bot-btn"
        cancelTestId="cancel-delete-bot-btn"
        onConfirm={handleConfirmDeleteBot}
      />
    </aside>
  );
}
