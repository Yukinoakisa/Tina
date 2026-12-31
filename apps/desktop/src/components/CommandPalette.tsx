import { Command } from 'cmdk';
import {
  Bot as BotIcon,
  CheckSquare,
  MessageSquare,
  Moon,
  Palette,
  Search,
  Settings,
  Sun,
} from 'lucide-react';
import { useTinaStore } from '../store/useTinaStore.js';

export function CommandPalette() {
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
    createSession,
    openSettings,
  } = useTinaStore();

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
            <Search size={16} strokeWidth={1.5} className="text-ink-muted" />
            <Command.Input
              autoFocus
              placeholder="Switch Bot, jump to session or Item, change theme..."
              className="w-full bg-transparent text-[13.5px] text-ink placeholder:text-ink-muted focus:outline-none"
            />
            <span className="tina-kbd">Esc</span>
          </div>
          <div className="tina-inset-divider" />

          <Command.List className="max-h-[340px] overflow-y-auto p-2 space-y-2">
            <Command.Empty className="py-8 text-center text-[12.5px] text-ink-muted">
              No matching commands.
            </Command.Empty>

            <Command.Group
              heading="Bots"
              className="[&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-[11px] [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-ink-muted"
            >
              {bots.map((bot) => (
                <Command.Item
                  key={bot.id}
                  value={`bot ${bot.name} ${bot.slug}`}
                  onSelect={() => {
                    const existing = sessions.find(
                      (s) => s.botId === bot.id && s.kind !== 'item_primary',
                    );
                    if (existing) {
                      setActiveSessionId(existing.id);
                    } else {
                      void createSession(bot.id);
                    }
                    close();
                  }}
                  className="flex cursor-pointer items-center gap-2.5 rounded-sm px-2.5 py-2 text-[13px] text-ink-secondary aria-selected:bg-[var(--bg-active)] aria-selected:text-ink"
                >
                  <BotIcon size={15} strokeWidth={1.5} />
                  <span>{bot.name}</span>
                  <span className="ml-auto text-[11px] text-ink-muted">{bot.role}</span>
                </Command.Item>
              ))}
            </Command.Group>

            {sessions.length > 0 && (
              <Command.Group
                heading="Sessions"
                className="[&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-[11px] [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-ink-muted"
              >
                {sessions.slice(0, 12).map((session) => (
                  <Command.Item
                    key={session.id}
                    value={`session ${session.title ?? session.id}`}
                    onSelect={() => {
                      setActiveSessionId(session.id);
                      close();
                    }}
                    className="flex cursor-pointer items-center gap-2.5 rounded-sm px-2.5 py-2 text-[13px] text-ink-secondary aria-selected:bg-[var(--bg-active)] aria-selected:text-ink"
                  >
                    <MessageSquare size={15} strokeWidth={1.5} />
                    <span className="truncate">{session.title ?? session.id}</span>
                  </Command.Item>
                ))}
              </Command.Group>
            )}

            {items.length > 0 && (
              <Command.Group
                heading="Items"
                className="[&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-[11px] [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-ink-muted"
              >
                {items.slice(0, 12).map((item) => (
                  <Command.Item
                    key={item.id}
                    value={`item ${item.title} ${item.status}`}
                    onSelect={() => {
                      setSelectedItemId(item.id);
                      close();
                    }}
                    className="flex cursor-pointer items-center gap-2.5 rounded-sm px-2.5 py-2 text-[13px] text-ink-secondary aria-selected:bg-[var(--bg-active)] aria-selected:text-ink"
                  >
                    <CheckSquare size={15} strokeWidth={1.5} />
                    <span className="truncate">{item.title}</span>
                    <span className="ml-auto text-[11px] text-ink-muted">
                      {item.status}
                    </span>
                  </Command.Item>
                ))}
              </Command.Group>
            )}

            <Command.Group
              heading="Preferences"
              className="[&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-[11px] [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-ink-muted"
            >
              <Command.Item
                value="toggle theme light dark warm paper graphite"
                onSelect={() => {
                  setTheme(theme === 'dark' ? 'light' : 'dark');
                  close();
                }}
                className="flex cursor-pointer items-center gap-2.5 rounded-sm px-2.5 py-2 text-[13px] text-ink-secondary aria-selected:bg-[var(--bg-active)] aria-selected:text-ink"
              >
                {theme === 'dark' ? (
                  <Sun size={15} strokeWidth={1.5} />
                ) : (
                  <Moon size={15} strokeWidth={1.5} />
                )}
                <span>
                  Switch to {theme === 'dark' ? 'Warm Paper (Light)' : 'Graphite (Dark)'}
                </span>
              </Command.Item>

              <Command.Item
                value="switch accent slate blue terracotta"
                onSelect={() => {
                  setAccent(accent === 'slate' ? 'terracotta' : 'slate');
                  close();
                }}
                className="flex cursor-pointer items-center gap-2.5 rounded-sm px-2.5 py-2 text-[13px] text-ink-secondary aria-selected:bg-[var(--bg-active)] aria-selected:text-ink"
              >
                <Palette size={15} strokeWidth={1.5} />
                <span>
                  Switch accent to {accent === 'slate' ? 'Terracotta' : 'Slate Blue'}
                </span>
              </Command.Item>

              <Command.Item
                value="open settings preferences"
                onSelect={() => {
                  close();
                  openSettings('appearance');
                }}
                className="flex cursor-pointer items-center gap-2.5 rounded-sm px-2.5 py-2 text-[13px] text-ink-secondary aria-selected:bg-[var(--bg-active)] aria-selected:text-ink"
              >
                <Settings size={15} strokeWidth={1.5} />
                <span>Open Settings</span>
              </Command.Item>
            </Command.Group>
          </Command.List>
        </Command>
      </div>
    </div>
  );
}
