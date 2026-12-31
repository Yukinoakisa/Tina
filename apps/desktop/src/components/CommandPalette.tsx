import { useEffect, useMemo, useState } from 'react';
import { Command } from 'cmdk';
import {
  Bot as BotIcon,
  CheckSquare,
  MessageSquare,
  Moon,
  Palette,
  Plus,
  Search,
  Settings,
  Sun,
} from 'lucide-react';
import type { Bot } from '@tina/core';
import { useImeGuard } from '../lib/ime-guard.js';
import { useTinaStore } from '../store/useTinaStore.js';

interface CommandPaletteProps {
  onOpenBotEditor?: (bot: Bot | null) => void;
}

export function CommandPalette({ onOpenBotEditor }: CommandPaletteProps) {
  const {
    commandPaletteOpen,
    setCommandPaletteOpen,
    bots,
    sessions,
    items,
    theme,
    setTheme,
    accent,
    setAccent,
    setActiveSessionId,
    setSelectedItemId,
    selectBot,
    openSettings,
  } = useTinaStore();

  const paletteIme = useImeGuard();
  const [search, setSearch] = useState('');

  useEffect(() => {
    if (!commandPaletteOpen) {
      setSearch('');
    }
  }, [commandPaletteOpen]);

  const queryTerms = useMemo(
    () => search.trim().toLowerCase().split(/\s+/).filter(Boolean),
    [search],
  );

  const orderedSessions = useMemo(() => {
    const sorted = [...sessions].sort((a, b) => {
      const aArchived = a.status === 'archived' ? 1 : 0;
      const bArchived = b.status === 'archived' ? 1 : 0;
      if (aArchived !== bArchived) return aArchived - bArchived;
      return b.updatedAt.localeCompare(a.updatedAt);
    });
    const filtered =
      queryTerms.length === 0
        ? sorted
        : sorted.filter((session) => {
            const haystack = `session ${session.title ?? ''} ${session.id}`.toLowerCase();
            return queryTerms.every((term) => haystack.includes(term));
          });
    return filtered.slice(0, 12);
  }, [sessions, queryTerms]);

  const filteredItems = useMemo(() => {
    const matched =
      queryTerms.length === 0
        ? items
        : items.filter((item) => {
            const haystack = `item ${item.title} ${item.status} ${item.id}`.toLowerCase();
            return queryTerms.every((term) => haystack.includes(term));
          });
    return matched.slice(0, 12);
  }, [items, queryTerms]);

  if (!commandPaletteOpen) return null;

  const close = () => setCommandPaletteOpen(false);

  return (
    <div
      data-testid="command-palette"
      className="fixed inset-0 z-50 flex items-start justify-center bg-[var(--scrim)] pt-[14vh] backdrop-blur-[2px]"
      onClick={close}
    >
      <div
        className="w-[min(560px,92vw)] overflow-hidden rounded-[14px] bg-elevated text-ink shadow-[var(--shadow-popover)]"
        onClick={(e) => e.stopPropagation()}
      >
        <Command label="Command Palette">
          <div className="flex items-center gap-2.5 px-4 py-3">
            <Search size={16} strokeWidth={1.5} className="shrink-0 text-ink-muted" />
            <Command.Input
              autoFocus
              value={search}
              onValueChange={setSearch}
              onCompositionStart={paletteIme.onCompositionStart}
              onCompositionEnd={paletteIme.onCompositionEnd}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && paletteIme.isComposing(e)) {
                  e.stopPropagation();
                }
              }}
              placeholder="切换机器人、跳转会话或待办、调整外观…"
              className="w-full min-w-0 bg-transparent text-[13.5px] text-ink placeholder:text-ink-muted focus:outline-none"
            />
            <span className="tina-kbd shrink-0">Esc</span>
          </div>
          <div className="tina-inset-divider" />

          <Command.List className="max-h-[340px] overflow-y-auto p-2 space-y-2">
            <Command.Empty className="py-8 text-center text-[12.5px] text-ink-muted">
              未找到匹配的命令
            </Command.Empty>

            <Command.Group
              heading="机器人"
              className="[&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-[11px] [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-ink-muted"
            >
              <Command.Item
                value="new bot create specialist bot 新建机器人"
                data-testid="command-palette-new-bot"
                onSelect={() => {
                  close();
                  onOpenBotEditor?.(null);
                }}
                className="flex cursor-pointer items-center gap-2.5 rounded-sm px-2.5 py-2 text-[13px] text-ink-secondary aria-selected:bg-[var(--bg-active)] aria-selected:text-ink"
              >
                <Plus size={15} strokeWidth={1.5} className="shrink-0" />
                <span className="min-w-0 truncate">新建机器人</span>
                <span className="ml-auto shrink-0 text-[11px] text-ink-muted">
                  创建专家角色
                </span>
              </Command.Item>

              {bots.map((bot) => (
                <Command.Item
                  key={bot.id}
                  value={`bot ${bot.name} ${bot.slug}`}
                  onSelect={() => {
                    void selectBot(bot.id);
                    close();
                  }}
                  className="flex cursor-pointer items-center gap-2.5 rounded-sm px-2.5 py-2 text-[13px] text-ink-secondary aria-selected:bg-[var(--bg-active)] aria-selected:text-ink"
                >
                  <BotIcon size={15} strokeWidth={1.5} className="shrink-0" />
                  <span className="min-w-0 truncate">{bot.name}</span>
                  <span className="ml-auto shrink-0 text-[11px] text-ink-muted">
                    {bot.role === 'coordinator' ? '总管' : '专家'}
                  </span>
                </Command.Item>
              ))}
            </Command.Group>

            {orderedSessions.length > 0 && (
              <Command.Group
                heading="会话"
                className="[&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-[11px] [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-ink-muted"
              >
                {orderedSessions.map((session) => (
                  <Command.Item
                    key={session.id}
                    value={`session ${session.title ?? ''} ${session.id}`}
                    onSelect={() => {
                      setActiveSessionId(session.id);
                      close();
                    }}
                    className="flex min-w-0 cursor-pointer items-center gap-2.5 rounded-sm px-2.5 py-2 text-[13px] text-ink-secondary aria-selected:bg-[var(--bg-active)] aria-selected:text-ink"
                  >
                    <MessageSquare size={15} strokeWidth={1.5} className="shrink-0" />
                    <span className="min-w-0 flex-1 truncate">{session.title ?? session.id}</span>
                    {session.status === 'archived' && (
                      <span className="ml-auto shrink-0 rounded-xs bg-[var(--bg-surface-soft)] px-1.5 py-0.5 text-[10px] text-ink-muted">
                        已归档
                      </span>
                    )}
                  </Command.Item>
                ))}
              </Command.Group>
            )}

            {filteredItems.length > 0 && (
              <Command.Group
                heading="待办"
                className="[&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-[11px] [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-ink-muted"
              >
                {filteredItems.map((item) => (
                  <Command.Item
                    key={item.id}
                    value={`item ${item.title} ${item.status} ${item.id}`}
                    onSelect={() => {
                      setSelectedItemId(item.id);
                      close();
                    }}
                    className="flex min-w-0 cursor-pointer items-center gap-2.5 rounded-sm px-2.5 py-2 text-[13px] text-ink-secondary aria-selected:bg-[var(--bg-active)] aria-selected:text-ink"
                  >
                    <CheckSquare size={15} strokeWidth={1.5} className="shrink-0" />
                    <span className="min-w-0 flex-1 truncate">{item.title}</span>
                    <span className="ml-auto shrink-0 text-[11px] text-ink-muted">
                      {item.status === 'needs_you'
                        ? '需要你'
                        : item.status === 'in_progress'
                          ? '进行中'
                          : item.status === 'waiting'
                            ? '等待中'
                            : item.status === 'failed'
                              ? '异常失败'
                              : item.status === 'cancelled'
                                ? '已取消'
                                : '已完成'}
                    </span>
                  </Command.Item>
                ))}
              </Command.Group>
            )}

            <Command.Group
              heading="偏好设置"
              className="[&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-[11px] [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-ink-muted"
            >
              <Command.Item
                value="toggle theme light dark warm paper graphite 切换主题 浅色 深色"
                onSelect={() => {
                  setTheme(theme === 'dark' ? 'light' : 'dark');
                  close();
                }}
                className="flex cursor-pointer items-center gap-2.5 rounded-sm px-2.5 py-2 text-[13px] text-ink-secondary aria-selected:bg-[var(--bg-active)] aria-selected:text-ink"
              >
                {theme === 'dark' ? (
                  <Sun size={15} strokeWidth={1.5} className="shrink-0" />
                ) : (
                  <Moon size={15} strokeWidth={1.5} className="shrink-0" />
                )}
                <span className="min-w-0 truncate">
                  切换至{theme === 'dark' ? '暖纸浅色 (Warm Paper)' : '石墨深色 (Graphite)'}
                </span>
              </Command.Item>

              <Command.Item
                value="switch accent slate blue terracotta 切换强调色 岩板蓝 陶土橙"
                onSelect={() => {
                  setAccent(accent === 'slate' ? 'terracotta' : 'slate');
                  close();
                }}
                className="flex cursor-pointer items-center gap-2.5 rounded-sm px-2.5 py-2 text-[13px] text-ink-secondary aria-selected:bg-[var(--bg-active)] aria-selected:text-ink"
              >
                <Palette size={15} strokeWidth={1.5} className="shrink-0" />
                <span className="min-w-0 truncate">
                  切换强调色为{accent === 'slate' ? '陶土橙 (Terracotta)' : '岩板蓝 (Slate Blue)'}
                </span>
              </Command.Item>

              <Command.Item
                value="open settings preferences 打开设置"
                onSelect={() => {
                  close();
                  openSettings('appearance');
                }}
                className="flex cursor-pointer items-center gap-2.5 rounded-sm px-2.5 py-2 text-[13px] text-ink-secondary aria-selected:bg-[var(--bg-active)] aria-selected:text-ink"
              >
                <Settings size={15} strokeWidth={1.5} className="shrink-0" />
                <span className="min-w-0 truncate">打开设置</span>
              </Command.Item>
            </Command.Group>
          </Command.List>
        </Command>
      </div>
    </div>
  );
}
