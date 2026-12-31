import { useEffect, useState } from 'react';
import { Group, Panel, Separator } from 'react-resizable-panels';
import { AnimatePresence, motion } from 'motion/react';
import type { Bot } from '@tina/core';
import type { TinaDaemonClientLike } from './lib/daemon-client.js';
import { TinaStoreProvider, useTinaStore } from './store/useTinaStore.js';
import { BotEditorModal } from './components/BotEditorModal.js';
import { CenterChatPane } from './components/CenterChatPane.js';
import { CommandPalette } from './components/CommandPalette.js';
import { AppErrorBoundary } from './components/ErrorBoundary.js';
import { LeftSidebar } from './components/LeftSidebar.js';
import { PreviewSplitPane } from './components/PreviewSplitPane.js';
import { RightItemsPane } from './components/RightItemsPane.js';
import { SettingsModal } from './components/SettingsModal.js';

function WorkbenchShell() {
  const {
    connectionState,
    sidebarCollapsed,
    setSidebarCollapsed,
    setSelectedItemId,
    commandPaletteOpen,
    setCommandPaletteOpen,
    settingsOpen,
    setSettingsOpen,
    openSettings,
    previewTabs,
    closeAllPreviews,
    toast,
    clearToast,
  } = useTinaStore();

  const [botEditorOpen, setBotEditorOpen] = useState(false);
  const [editingBot, setEditingBot] = useState<Bot | null>(null);

  const hasPreview = previewTabs.length > 0;

  // Native desktop notification click -> jump straight to the Item's right-pane thread
  useEffect(() => {
    const unsub = window.tina?.onNavigateItem?.(({ itemId }) => {
      if (itemId) {
        setSelectedItemId(itemId);
      }
    });
    return () => {
      unsub?.();
    };
  }, [setSelectedItemId]);

  // Native application menu bar actions (Settings / Command Palette / Toggle Sidebar)
  useEffect(() => {
    const unsub = window.tina?.onMenuAction?.(({ action }) => {
      if (action === 'open-settings') {
        openSettings('appearance');
      } else if (action === 'toggle-command-palette') {
        setCommandPaletteOpen((v) => !v);
      } else if (action === 'toggle-sidebar') {
        setSidebarCollapsed((v) => !v);
      }
    });
    return () => {
      unsub?.();
    };
  }, [openSettings, setCommandPaletteOpen, setSidebarCollapsed]);

  // Global keyboard shortcuts: ⌘\, ⌘K, ⌘,, and priority-ordered Esc
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCommandPaletteOpen((v) => !v);
      } else if (mod && e.key === ',') {
        e.preventDefault();
        openSettings('appearance');
      } else if (mod && e.key === '\\') {
        e.preventDefault();
        setSidebarCollapsed((v) => !v);
      } else if (e.key === 'Escape') {
        // Priority: ConfirmDialog > CommandPalette > BotEditorModal > SettingsModal > PreviewSplitPane
        const hasConfirmDialog = Boolean(
          document.querySelector(
            '[data-testid="delete-bot-confirm-dialog"], [data-testid="confirm-dialog"]',
          ),
        );
        if (hasConfirmDialog) {
          // Let Base UI Dialog dismiss only the top confirmation dialog without touching layers behind it.
          return;
        }
        if (commandPaletteOpen) {
          e.preventDefault();
          e.stopPropagation();
          setCommandPaletteOpen(false);
          return;
        }
        if (botEditorOpen) {
          e.preventDefault();
          e.stopPropagation();
          setBotEditorOpen(false);
          return;
        }
        if (settingsOpen) {
          e.preventDefault();
          e.stopPropagation();
          setSettingsOpen(false);
          return;
        }
        if (hasPreview) {
          e.preventDefault();
          closeAllPreviews();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [
    botEditorOpen,
    closeAllPreviews,
    commandPaletteOpen,
    hasPreview,
    openSettings,
    setCommandPaletteOpen,
    setSettingsOpen,
    setSidebarCollapsed,
    settingsOpen,
  ]);

  const handleOpenBotEditor = (bot: Bot | null) => {
    setEditingBot(bot);
    setBotEditorOpen(true);
  };

  const showConnectionBanner =
    connectionState === 'reconnecting' || connectionState === 'disconnected';

  return (
    <div className="relative flex h-screen w-screen flex-col overflow-hidden bg-canvas text-ink text-[13px]">
      {showConnectionBanner && (
        <div
          data-testid="daemon-connection-banner"
          role="status"
          aria-live="polite"
          className="flex shrink-0 items-center justify-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface-soft)] px-3 py-1 text-[11.5px] text-ink-secondary"
        >
          <span
            className={`h-1.5 w-1.5 rounded-full ${
              connectionState === 'reconnecting'
                ? 'bg-needs-you animate-pulse'
                : 'bg-danger'
            }`}
          />
          <span>
            {connectionState === 'reconnecting'
              ? '与后台服务断开，正在重连…'
              : '与后台服务连接已断开'}
          </span>
        </div>
      )}
      <Group
        orientation="horizontal"
        className="h-full min-h-0 w-full min-w-0 flex-1 overflow-hidden"
      >
        {/* Left Pane: Bots + Sessions + quiet bottom Settings */}
        {!sidebarCollapsed && (
          <>
            <Panel
              id="tina-left-sidebar"
              defaultSize={220}
              minSize={170}
              maxSize={320}
              className="h-full min-h-0 min-w-0 overflow-hidden"
              style={{ overflow: 'hidden', minWidth: 0, minHeight: 0 }}
            >
              <LeftSidebar onOpenBotEditor={handleOpenBotEditor} />
            </Panel>
            <Separator className="tina-resize-handle" />
          </>
        )}

        {/* Center Pane: Pure Conversation + Mainstream Bottom Composer */}
        <Panel
          id="tina-center-chat"
          minSize={280}
          className="h-full min-h-0 min-w-0 overflow-hidden"
          style={{ overflow: 'hidden', minWidth: 0, minHeight: 0 }}
        >
          <CenterChatPane />
        </Panel>

        {/* On-Demand Universal Preview Split Pane (slides in smoothly only when active) */}
        {hasPreview && (
          <>
            <Separator className="tina-resize-handle" />
            <Panel
              id="tina-preview-split"
              defaultSize={340}
              minSize={230}
              maxSize={720}
              className="h-full min-h-0 min-w-0 overflow-hidden"
              style={{ overflow: 'hidden', minWidth: 0, minHeight: 0 }}
            >
              <AnimatePresence mode="wait">
                <motion.div
                  key="preview-pane-motion"
                  initial={{ opacity: 0, x: 16 }}
                  animate={{ opacity: 1, x: 0 }}
                  exit={{ opacity: 0, x: 16 }}
                  transition={{ duration: 0.16, ease: 'easeOut' }}
                  className="h-full min-h-0 w-full min-w-0 overflow-hidden"
                >
                  <PreviewSplitPane />
                </motion.div>
              </AnimatePresence>
            </Panel>
          </>
        )}

        <Separator className="tina-resize-handle" />

        {/* Right Pane: Pure Items Board (click Item -> in-place bubble chat + Needs you cards) */}
        <Panel
          id="tina-right-items"
          defaultSize={290}
          minSize={220}
          maxSize={460}
          className="h-full min-h-0 min-w-0 overflow-hidden"
          style={{ overflow: 'hidden', minWidth: 0, minHeight: 0 }}
        >
          <RightItemsPane />
        </Panel>
      </Group>

      {/* Modals & Overlays */}
      <SettingsModal />
      <CommandPalette onOpenBotEditor={handleOpenBotEditor} />
      <BotEditorModal
        open={botEditorOpen}
        editingBot={editingBot}
        onOpenChange={setBotEditorOpen}
      />

      {/* Restrained top-center toast notification (never blocks bottom composers/send buttons) */}
      <div
        data-testid="toast-container"
        className="fixed top-4 left-1/2 -translate-x-1/2 z-50 pointer-events-none flex flex-col items-center gap-2"
      >
        <AnimatePresence>
          {toast && (
            <motion.div
              key={toast.id}
              data-testid="toast-notice"
              initial={{ opacity: 0, y: -10 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -10 }}
              transition={{ duration: 0.14 }}
              role="status"
              onClick={clearToast}
              className="pointer-events-auto max-w-[min(420px,calc(100vw-2rem))] cursor-pointer rounded-md border border-[var(--border-subtle)] bg-elevated px-3.5 py-2 text-center text-[12.5px] text-ink shadow-[var(--shadow-popover)] break-words"
            >
              {toast.message}
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  );
}

export interface AppProps {
  client?: TinaDaemonClientLike;
}

export function App({ client }: AppProps = {}) {
  return (
    <AppErrorBoundary>
      <TinaStoreProvider client={client}>
        <WorkbenchShell />
      </TinaStoreProvider>
    </AppErrorBoundary>
  );
}
