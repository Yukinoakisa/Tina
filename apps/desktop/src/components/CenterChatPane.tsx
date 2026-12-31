import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Popover } from '@base-ui/react/popover';
import {
  AlertCircle,
  ArrowUp,
  BookmarkPlus,
  Brain,
  Check,
  ChevronDown,
  FileCode2,
  GitBranch,
  GitCompareArrows,
  Globe,
  Link2,
  PanelLeftOpen,
  Paperclip,
  Plus,
  RotateCcw,
  RotateCw,
  Search,
  Square,
  Wrench,
  X,
} from 'lucide-react';
import { TINA_SYSTEM_BOT_ID, type HarnessId, type ThinkingLevel } from '@tina/core';
import { extractPreviewChips, type MessagePreviewChip } from '../lib/content-parser.js';
import { useTinaStore } from '../store/useTinaStore.js';
import { MarkdownContent } from './MarkdownContent.js';

const THINKING_LEVELS: Array<{ value: ThinkingLevel; label: string }> = [
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
];

export function CenterChatPane() {
  const {
    theme,
    activeSession,
    activeBot,
    selectedItem,
    sidebarCollapsed,
    setSidebarCollapsed,
    turnsBySessionId,
    streamingBySessionId,
    harnesses,
    sendMessage,
    stopSession,
    rolloverSession,
    forkSession,
    rewindSession,
    rememberRedline,
    switchSessionModel,
    switchSessionHarness,
    openPreview,
  } = useTinaStore();

  const [draft, setDraft] = useState('');
  const [attachments, setAttachments] = useState<Array<{ path: string; mimeType?: string }>>([]);
  const [attachmentInputOpen, setAttachmentInputOpen] = useState(false);
  const [attachmentPath, setAttachmentPath] = useState('');
  const [modelPopoverOpen, setModelPopoverOpen] = useState(false);
  const [modelSearch, setModelSearch] = useState('');
  const [syncWithSelectedItem, setSyncWithSelectedItem] = useState(true);
  const [expandedReasoning, setExpandedReasoning] = useState<Record<string, boolean>>({});
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});
  const [focusedComposer, setFocusedComposer] = useState(false);
  const [rollingOver, setRollingOver] = useState(false);

  const isTinaHomeSession =
    activeSession !== null &&
    activeSession.botId === TINA_SYSTEM_BOT_ID &&
    activeSession.kind === 'bot_main' &&
    activeSession.status !== 'archived';

  const handleRollover = async () => {
    if (!activeSession || isStreaming || rollingOver) return;
    setRollingOver(true);
    try {
      await rolloverSession(activeSession.id);
    } finally {
      setRollingOver(false);
    }
  };

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const turns = activeSession ? turnsBySessionId[activeSession.id] ?? [] : [];
  const streaming = activeSession ? streamingBySessionId[activeSession.id] : undefined;
  const isStreaming =
    Boolean(streaming?.active) || activeSession?.status === 'streaming';

  // Auto-grow composer textarea up to 200px
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [draft]);

  // Auto-scroll to bottom on new turns or streaming deltas
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [turns.length, streaming?.text]);

  const currentHarnessId = (activeSession?.harnessId ?? 'mock') as HarnessId;
  const currentModelId = activeSession?.modelId ?? 'default';
  const currentThinking: ThinkingLevel =
    activeSession?.thinkingLevel && activeSession.thinkingLevel !== 'off'
      ? activeSession.thinkingLevel
      : 'medium';

  const currentHarnessName = useMemo(() => {
    const found = harnesses.find((h) => h.id === currentHarnessId);
    return found?.id ?? currentHarnessId;
  }, [harnesses, currentHarnessId]);

  const currentModelLabel = useMemo(() => {
    for (const h of harnesses) {
      if (h.id !== currentHarnessId) continue;
      const m = h.models.find((x) => x.id === currentModelId);
      if (m) return m.displayName;
    }
    return currentModelId;
  }, [harnesses, currentHarnessId, currentModelId]);

  const filteredHarnesses = useMemo(() => {
    const q = modelSearch.trim().toLowerCase();
    return harnesses
      .map((h) => ({
        ...h,
        models: q
          ? h.models.filter(
              (m) =>
                m.id.toLowerCase().includes(q) ||
                m.displayName.toLowerCase().includes(q) ||
                h.name.toLowerCase().includes(q) ||
                String(h.id).toLowerCase().includes(q),
            )
          : h.models,
      }))
      .filter((h) => h.models.length > 0);
  }, [harnesses, modelSearch]);

  const handleSend = async () => {
    if (!activeSession || isStreaming) return;
    const trimmed = draft.trim();
    if (!trimmed) return;

    const linkedItemId =
      selectedItem && syncWithSelectedItem ? selectedItem.id : null;

    setDraft('');
    const outgoingAttachments = attachments;
    setAttachments([]);

    await sendMessage({
      sessionId: activeSession.id,
      prompt: trimmed,
      linkedItemId,
      attachments: outgoingAttachments.length > 0 ? outgoingAttachments : undefined,
      harnessId: currentHarnessId,
      modelId: currentModelId,
      thinkingLevel: currentThinking,
    });
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void handleSend();
    }
  };

  const handleSelectModel = async (harnessId: HarnessId, modelId: string) => {
    if (!activeSession) return;
    setModelPopoverOpen(false);
    setModelSearch('');
    if (harnessId !== activeSession.harnessId) {
      await switchSessionHarness(activeSession.id, harnessId, modelId, currentThinking);
    } else {
      await switchSessionModel(activeSession.id, modelId, currentThinking);
    }
  };

  const handleSelectThinking = async (level: ThinkingLevel) => {
    if (!activeSession) return;
    await switchSessionModel(activeSession.id, currentModelId, level);
  };

  const handleAddAttachment = () => {
    const trimmed = attachmentPath.trim();
    if (!trimmed) return;
    setAttachments((prev) =>
      prev.some((a) => a.path === trimmed) ? prev : [...prev, { path: trimmed }],
    );
    setAttachmentPath('');
    setAttachmentInputOpen(false);
  };

  const renderPreviewChipIcon = (chip: MessagePreviewChip) => {
    if (chip.target.kind === 'diff') {
      return <GitCompareArrows size={14} strokeWidth={1.5} className="text-accent" />;
    }
    if (chip.target.kind === 'file') {
      return <FileCode2 size={14} strokeWidth={1.5} className="text-ink-secondary" />;
    }
    return <Globe size={14} strokeWidth={1.5} className="text-ink-secondary" />;
  };

  return (
    <main
      data-testid="center-chat-pane"
      className="flex h-full min-w-0 flex-1 flex-col bg-canvas"
    >
      {/* Ultra-minimal top header: Bot / Session title only (no monitor bars, no model dropdown) */}
      <header className="tina-drag-region flex h-[var(--titlebar-h)] shrink-0 items-center justify-between px-5">
        <div className="tina-no-drag flex min-w-0 items-center gap-2">
          {sidebarCollapsed && (
            <button
              type="button"
              onClick={() => setSidebarCollapsed(false)}
              aria-label="Expand sidebar"
              title="Expand sidebar (⌘\)"
              className="flex h-7 w-7 items-center justify-center rounded-sm text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink transition-colors"
            >
              <PanelLeftOpen size={16} strokeWidth={1.5} />
            </button>
          )}
          <span className="text-[12.5px] font-medium text-ink-muted shrink-0">
            {activeBot?.name ?? 'Tina'}
          </span>
          <span className="text-[12px] text-ink-muted/50">/</span>
          <h1 className="truncate text-[13.5px] font-medium tracking-tight text-ink">
            {activeSession?.title ?? 'Workspace'}
          </h1>
        </div>

        {isTinaHomeSession && (
          <div className="tina-no-drag flex shrink-0 items-center">
            <button
              type="button"
              onClick={() => void handleRollover()}
              disabled={isStreaming || rollingOver}
              aria-label="Rollover session"
              title="Archive current Home session and start fresh with active Items context"
              className="inline-flex h-7 items-center gap-1.5 rounded-sm px-2 text-[12px] text-ink-muted hover:bg-[var(--bg-hover)] hover:text-ink disabled:opacity-40 transition-colors"
            >
              <RotateCw
                size={13}
                strokeWidth={1.5}
                className={rollingOver ? 'animate-spin' : ''}
              />
              <span>Rollover</span>
            </button>
          </div>
        )}
      </header>

      {/* Pure Conversation Stream (max 720px centered) */}
      <div
        ref={scrollRef}
        className="flex-1 overflow-y-auto px-6 py-4 select-text"
      >
        <div className="mx-auto flex max-w-[var(--chat-max-w)] flex-col gap-5 pb-4">
          {activeSession?.handoffSummary && (
            <div
              data-testid="rollover-handoff-banner"
              className="rounded-md bg-[var(--bg-surface-soft)] px-3.5 py-2.5 text-[12px] leading-relaxed text-ink-secondary whitespace-pre-wrap"
            >
              {activeSession.handoffSummary}
            </div>
          )}

          {turns.length === 0 && !streaming && (
            <div className="py-16 text-center space-y-2">
              <p className="text-[15px] font-medium text-ink">
                {activeBot?.name ?? 'Tina'} is ready
              </p>
              <p className="text-[13px] text-ink-muted">
                Start a conversation, reference a file or diff, or open an Item on the right.
              </p>
            </div>
          )}

          {turns.map((turn, idx) => {
            const key = `${turn.turnId}-${turn.role}-${idx}`;
            const chips = activeSession
              ? extractPreviewChips({
                  content: turn.content,
                  sessionId: activeSession.id,
                  turnId: turn.turnId,
                  worktreePath: activeSession.worktreePath,
                  commitSha: turn.commitSha,
                  diffSummary: turn.diffSummary,
                  attachments: turn.attachments,
                })
              : [];

            if (turn.role === 'system') {
              const isError = turn.level === 'error';
              return (
                <div
                  key={key}
                  role={isError ? 'alert' : 'status'}
                  data-testid={isError ? 'session-error-note' : 'session-system-note'}
                  data-level={turn.level ?? 'info'}
                  className={`flex items-start gap-2.5 rounded-md border-l-2 px-3.5 py-2.5 text-[12.5px] leading-relaxed ${
                    isError
                      ? 'border-danger bg-[var(--status-error-soft)] text-danger'
                      : 'border-accent bg-[var(--bg-surface-soft)] text-ink-secondary'
                  }`}
                >
                  <AlertCircle size={15} strokeWidth={1.75} className="mt-0.5 shrink-0" />
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="text-[11.5px] font-semibold tracking-tight">
                      {isError ? 'Execution error' : 'System notice'}
                    </div>
                    <p className="whitespace-pre-wrap break-words font-mono text-[12px] leading-relaxed">
                      {turn.content}
                    </p>
                  </div>
                </div>
              );
            }

            if (turn.role === 'user') {
              return (
                <div key={key} className="group flex flex-col items-end gap-1.5">
                  <div className="max-w-[78%] rounded-[14px] rounded-br-[4px] bg-[var(--bg-bubble-user)] px-4 py-2.5 text-[14px] leading-[1.65] text-ink whitespace-pre-wrap">
                    {turn.content}
                  </div>
                  {chips.length > 0 && (
                    <div className="flex max-w-[78%] flex-wrap justify-end gap-1.5">
                      {chips.map((chip) => (
                        <button
                          key={chip.id}
                          type="button"
                          onClick={() => openPreview(chip.target, chip.inlinePatch)}
                          className="inline-flex items-center gap-1.5 rounded-sm bg-surface px-2.5 py-1 text-[12px] text-ink-secondary shadow-[var(--shadow-card)] hover:text-ink transition-colors"
                        >
                          {renderPreviewChipIcon(chip)}
                          <span className="max-w-[200px] truncate">{chip.label}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              );
            }

            const isReasoningOpen = expandedReasoning[key] ?? false;
            const isToolsOpen = expandedTools[key] ?? false;
            const toolCount = turn.toolCalls?.length ?? 0;

            return (
              <article
                key={key}
                data-testid={`assistant-turn-${turn.turnId}`}
                className="group flex flex-col gap-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-[12px] text-ink-muted">
                    <span className="font-medium text-ink-secondary">
                      {activeBot?.name ?? 'Tina'}
                    </span>
                    {turn.modelId && (
                      <span className="font-mono text-[11px]">{turn.modelId}</span>
                    )}
                    {turn.aborted && (
                      <span className="rounded-xs bg-[var(--status-error-soft)] px-1.5 py-0.5 text-[11px] text-danger">
                        Stopped
                      </span>
                    )}
                  </div>

                  {/* Lightweight hover action bar: Fork / Rewind / Remember */}
                  {activeSession && (
                    <div className="opacity-0 group-hover:opacity-100 focus-within:opacity-100 flex items-center gap-1 transition-opacity">
                      <button
                        type="button"
                        onClick={() => void forkSession(activeSession.id, turn.turnId)}
                        title="Fork from this turn"
                        className="inline-flex items-center gap-1 rounded-xs px-1.5 py-0.5 text-[11px] text-ink-muted hover:bg-[var(--bg-hover)] hover:text-ink"
                      >
                        <GitBranch size={13} strokeWidth={1.5} />
                        <span>Fork</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => void rewindSession(activeSession.id, turn.turnId)}
                        title="Rewind to this turn"
                        className="inline-flex items-center gap-1 rounded-xs px-1.5 py-0.5 text-[11px] text-ink-muted hover:bg-[var(--bg-hover)] hover:text-ink"
                      >
                        <RotateCcw size={13} strokeWidth={1.5} />
                        <span>Rewind</span>
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          void rememberRedline({
                            layer: 'bot_memory',
                            botSlug: activeBot?.slug ?? 'tina',
                            text: turn.content.slice(0, 240),
                          })
                        }
                        title="Remember as redline"
                        className="inline-flex items-center gap-1 rounded-xs px-1.5 py-0.5 text-[11px] text-ink-muted hover:bg-[var(--bg-hover)] hover:text-ink"
                      >
                        <BookmarkPlus size={13} strokeWidth={1.5} />
                        <span>Remember</span>
                      </button>
                    </div>
                  )}
                </div>

                {/* Collapsible compact 1-line thinking & tool-call capsules */}
                {(turn.reasoning || toolCount > 0) && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {turn.reasoning && (
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedReasoning((p) => ({ ...p, [key]: !isReasoningOpen }))
                        }
                        className="inline-flex items-center gap-1.5 rounded-sm bg-[var(--bg-surface-soft)] px-2.5 py-1 text-[12px] text-ink-muted hover:bg-[var(--bg-hover)] hover:text-ink-secondary transition-colors"
                      >
                        <Brain size={13} strokeWidth={1.5} />
                        <span>Thought process</span>
                        <ChevronDown
                          size={12}
                          strokeWidth={1.5}
                          className={`transition-transform ${isReasoningOpen ? 'rotate-180' : ''}`}
                        />
                      </button>
                    )}

                    {toolCount > 0 && (
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedTools((p) => ({ ...p, [key]: !isToolsOpen }))
                        }
                        className="inline-flex items-center gap-1.5 rounded-sm bg-[var(--bg-surface-soft)] px-2.5 py-1 text-[12px] text-ink-muted hover:bg-[var(--bg-hover)] hover:text-ink-secondary transition-colors"
                      >
                        <Wrench size={13} strokeWidth={1.5} />
                        <span className="tabular-nums">
                          Ran {toolCount} {toolCount === 1 ? 'tool' : 'tools'}
                        </span>
                        <ChevronDown
                          size={12}
                          strokeWidth={1.5}
                          className={`transition-transform ${isToolsOpen ? 'rotate-180' : ''}`}
                        />
                      </button>
                    )}
                  </div>
                )}

                {isReasoningOpen && turn.reasoning && (
                  <div className="rounded-md bg-[var(--bg-surface-soft)] px-3.5 py-2.5 text-[12.5px] leading-relaxed text-ink-secondary whitespace-pre-wrap">
                    {turn.reasoning}
                  </div>
                )}

                {isToolsOpen && turn.toolCalls && (
                  <div className="space-y-1.5 rounded-md bg-[var(--bg-surface-soft)] p-3 text-[12px] font-mono text-ink-secondary">
                    {turn.toolCalls.map((tc) => (
                      <div key={tc.toolCallId} className="flex items-start justify-between gap-2">
                        <span className="text-ink">{tc.toolName}</span>
                        <span className="truncate text-ink-muted">
                          {tc.outputSummary ?? tc.inputSummary ?? (tc.ok === false ? 'failed' : 'ok')}
                        </span>
                      </div>
                    ))}
                  </div>
                )}

                {/* Borderless, bubbleless AI Markdown body */}
                <MarkdownContent content={turn.content} theme={theme} />

                {/* Interactive Diff / File / URL cards that slide out the Preview Split Pane */}
                {chips.length > 0 && (
                  <div className="flex flex-wrap gap-2 pt-1">
                    {chips.map((chip) => (
                      <button
                        key={chip.id}
                        type="button"
                        data-testid={chip.diffStats ? `diff-summary-chip-${turn.turnId}` : undefined}
                        onClick={() => openPreview(chip.target, chip.inlinePatch)}
                        className="inline-flex items-center gap-2 rounded-md bg-surface px-3 py-1.5 text-left text-[12.5px] text-ink shadow-[var(--shadow-card)] hover:bg-[var(--bg-elevated)] transition-colors"
                      >
                        {renderPreviewChipIcon(chip)}
                        <span
                          className={`max-w-[220px] truncate font-medium ${
                            chip.diffStats ? 'font-mono text-[12px] tabular-nums' : ''
                          }`}
                        >
                          {chip.label}
                        </span>
                        {chip.subtitle && (
                          <span className="max-w-[180px] truncate text-[11px] text-ink-muted">
                            {chip.subtitle}
                          </span>
                        )}
                      </button>
                    ))}
                  </div>
                )}
              </article>
            );
          })}

          {/* Live streaming buffer */}
          {streaming?.active && (
            <article className="flex flex-col gap-2">
              <div className="flex items-center gap-2 text-[12px] text-ink-muted">
                <span className="font-medium text-ink-secondary">
                  {activeBot?.name ?? 'Tina'}
                </span>
                <span className="inline-flex items-center gap-1 text-[11px] text-running">
                  <span className="h-1.5 w-1.5 rounded-full bg-running animate-pulse" />
                  Streaming
                </span>
              </div>
              {streaming.reasoning && (
                <div className="inline-flex items-center gap-1.5 self-start rounded-sm bg-[var(--bg-surface-soft)] px-2.5 py-1 text-[12px] text-ink-muted">
                  <Brain size={13} strokeWidth={1.5} />
                  <span>Thinking...</span>
                </div>
              )}
              {streaming.text && (
                <MarkdownContent content={streaming.text} isAnimating theme={theme} />
              )}
            </article>
          )}
        </div>
      </div>

      {/* Mainstream Rounded Bottom Composer (max 720px centered) */}
      <div className="shrink-0 px-6 pb-4 pt-1">
        <div className="mx-auto max-w-[var(--chat-max-w)] space-y-1.5">
          {selectedItem && (
            <div className="flex items-center justify-between px-2 text-[11.5px] text-ink-muted">
              <span className="flex items-center gap-1.5 truncate">
                <Link2 size={12} strokeWidth={1.5} className="text-accent shrink-0" />
                <span className="truncate">
                  {syncWithSelectedItem
                    ? `Syncing messages to Item: ${selectedItem.title}`
                    : `Item open on right: ${selectedItem.title}`}
                </span>
              </span>
              <button
                type="button"
                onClick={() => setSyncWithSelectedItem((v) => !v)}
                className="shrink-0 rounded-xs px-1.5 py-0.5 text-[11px] text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink"
              >
                {syncWithSelectedItem ? 'Pause sync' : 'Link to Item'}
              </button>
            </div>
          )}

          <div
            className="rounded-[14px] bg-surface p-2.5 transition-shadow"
            style={{
              boxShadow: focusedComposer
                ? 'var(--shadow-composer-focus)'
                : 'var(--shadow-composer)',
            }}
          >
            {/* Attachments strip */}
            {attachments.length > 0 && (
              <div className="mb-2 flex flex-wrap gap-1.5 px-1">
                {attachments.map((att) => (
                  <span
                    key={att.path}
                    className="inline-flex items-center gap-1.5 rounded-sm bg-[var(--bg-surface-soft)] px-2 py-0.5 text-[12px] text-ink-secondary"
                  >
                    <Paperclip size={12} strokeWidth={1.5} />
                    <span className="max-w-[200px] truncate">{att.path}</span>
                    <button
                      type="button"
                      onClick={() =>
                        setAttachments((prev) => prev.filter((a) => a.path !== att.path))
                      }
                      aria-label={`Remove ${att.path}`}
                      className="text-ink-muted hover:text-ink"
                    >
                      <X size={12} strokeWidth={1.5} />
                    </button>
                  </span>
                ))}
              </div>
            )}

            {/* Inline attachment path adder */}
            {attachmentInputOpen && (
              <div className="mb-2 flex items-center gap-1.5 rounded-sm bg-[var(--bg-surface-soft)] px-2 py-1">
                <input
                  type="text"
                  value={attachmentPath}
                  onChange={(e) => setAttachmentPath(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleAddAttachment();
                    } else if (e.key === 'Escape') {
                      setAttachmentInputOpen(false);
                    }
                  }}
                  placeholder="Enter file path (e.g. docs/ARCHITECTURE.md)..."
                  className="flex-1 bg-transparent text-[12.5px] text-ink placeholder:text-ink-muted focus:outline-none"
                  autoFocus
                />
                <button
                  type="button"
                  onClick={handleAddAttachment}
                  className="rounded-xs bg-[var(--action-primary-bg)] px-2 py-0.5 text-[11.5px] text-[var(--action-primary-fg)]"
                >
                  Attach
                </button>
                <button
                  type="button"
                  onClick={() => setAttachmentInputOpen(false)}
                  className="text-ink-muted hover:text-ink"
                >
                  <X size={14} strokeWidth={1.5} />
                </button>
              </div>
            )}

            {/* Auto-growing multiline input */}
            <textarea
              ref={textareaRef}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={handleKeyDown}
              onFocus={() => setFocusedComposer(true)}
              onBlur={() => setFocusedComposer(false)}
              rows={2}
              placeholder={`Message ${activeBot?.name ?? 'Tina'}...`}
              aria-label="Message composer"
              className="w-full resize-none bg-transparent px-1.5 py-1 text-[14px] leading-[1.6] text-ink placeholder:text-ink-muted focus:outline-none"
            />

            {/* Bottom toolbar */}
            <div className="flex items-center justify-between gap-2 pt-1.5">
              <div className="flex flex-wrap items-center gap-1">
                {/* Attachment trigger */}
                <button
                  type="button"
                  onClick={() => setAttachmentInputOpen((v) => !v)}
                  title="Attach file or context"
                  aria-label="Attach file"
                  className="flex h-7 w-7 items-center justify-center rounded-sm text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink transition-colors"
                >
                  <Plus size={16} strokeWidth={1.5} />
                </button>

                {/* Combined Harness + Model hot-switch Popover (Base UI) */}
                <Popover.Root
                  open={modelPopoverOpen}
                  onOpenChange={setModelPopoverOpen}
                >
                  <Popover.Trigger
                    aria-label="Select harness and model"
                    className="inline-flex h-7 items-center gap-1.5 rounded-sm px-2 text-[12px] text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink transition-colors"
                  >
                    <span className="font-medium text-ink">{currentHarnessName}</span>
                    <span className="text-ink-muted">·</span>
                    <span className="max-w-[160px] truncate">{currentModelLabel}</span>
                    <ChevronDown size={13} strokeWidth={1.5} className="text-ink-muted" />
                  </Popover.Trigger>
                  <Popover.Portal>
                    <Popover.Positioner side="top" align="start" sideOffset={8}>
                      <Popover.Popup className="z-50 w-[290px] rounded-lg bg-elevated p-2 text-[12.5px] text-ink shadow-[var(--shadow-popover)]">
                        <div className="mb-2 flex items-center gap-1.5 rounded-sm bg-[var(--bg-surface-soft)] px-2 py-1.5">
                          <Search size={14} strokeWidth={1.5} className="text-ink-muted" />
                          <input
                            type="text"
                            value={modelSearch}
                            onChange={(e) => setModelSearch(e.target.value)}
                            placeholder="Filter harness or model..."
                            className="w-full bg-transparent text-[12.5px] text-ink placeholder:text-ink-muted focus:outline-none"
                          />
                        </div>

                        <div className="max-h-[260px] overflow-y-auto space-y-2.5">
                          {filteredHarnesses.map((h) => (
                            <div key={h.id} className="space-y-0.5">
                              <div className="flex items-center justify-between px-2 py-0.5 text-[11px] font-medium text-ink-muted">
                                <span>{h.name}</span>
                                <span
                                  className={
                                    h.available ? 'text-done' : 'text-ink-muted'
                                  }
                                >
                                  {h.available ? h.version ?? 'ready' : 'not found'}
                                </span>
                              </div>
                              {h.models.map((m) => {
                                const selected =
                                  h.id === currentHarnessId && m.id === currentModelId;
                                return (
                                  <button
                                    key={`${h.id}:${m.id}`}
                                    type="button"
                                    disabled={!h.available}
                                    onClick={() => void handleSelectModel(h.id, m.id)}
                                    className={`flex w-full items-center justify-between rounded-sm px-2 py-1.5 text-left transition-colors ${
                                      !h.available
                                        ? 'cursor-not-allowed opacity-45 text-ink-muted'
                                        : selected
                                          ? 'bg-[var(--bg-active)] text-ink font-medium'
                                          : 'text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink'
                                    }`}
                                  >
                                    <span className="truncate">{m.displayName}</span>
                                    {selected && (
                                      <Check
                                        size={14}
                                        strokeWidth={1.75}
                                        className="shrink-0 text-accent"
                                      />
                                    )}
                                  </button>
                                );
                              })}
                            </div>
                          ))}
                        </div>
                      </Popover.Popup>
                    </Popover.Positioner>
                  </Popover.Portal>
                </Popover.Root>

                {/* Thinking depth 3-level selector */}
                <div
                  role="group"
                  aria-label="Thinking depth"
                  className="inline-flex h-7 items-center rounded-sm bg-[var(--bg-surface-soft)] p-0.5"
                >
                  {THINKING_LEVELS.map((lvl) => {
                    const active = currentThinking === lvl.value;
                    return (
                      <button
                        key={lvl.value}
                        type="button"
                        onClick={() => void handleSelectThinking(lvl.value)}
                        className={`h-6 rounded-[4px] px-2 text-[11.5px] transition-colors ${
                          active
                            ? 'bg-surface font-medium text-ink shadow-[var(--shadow-card)]'
                            : 'text-ink-muted hover:text-ink-secondary'
                        }`}
                      >
                        {lvl.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* High-contrast monochrome Send / Atomic Stop button */}
              {isStreaming && activeSession ? (
                <button
                  type="button"
                  onClick={() => void stopSession(activeSession.id)}
                  aria-label="Stop generation"
                  title="Stop generation"
                  className="flex h-7 w-7 items-center justify-center rounded-[7px] bg-[var(--action-primary-bg)] text-[var(--action-primary-fg)] hover:opacity-90 transition-opacity"
                >
                  <Square size={12} strokeWidth={2} className="fill-current" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void handleSend()}
                  disabled={!activeSession || draft.trim().length === 0}
                  aria-label="Send message"
                  title="Send message (Enter)"
                  className="flex h-7 w-7 items-center justify-center rounded-[7px] bg-[var(--action-primary-bg)] text-[var(--action-primary-fg)] disabled:opacity-30 hover:opacity-90 transition-opacity"
                >
                  <ArrowUp size={16} strokeWidth={1.75} />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </main>
  );
}
