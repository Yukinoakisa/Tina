import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  ArrowUp,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FileCode2,
  GitCompareArrows,
  Globe,
  Plus,
  Square,
} from 'lucide-react';
import { TINA_SYSTEM_BOT_ID, type Approval, type Item, type ItemStatus } from '@tina/core';
import { extractPreviewChips } from '../lib/content-parser.js';
import { useImeGuard } from '../lib/ime-guard.js';
import { useTinaStore, type StreamingBuffer } from '../store/useTinaStore.js';
import { MarkdownContent } from './MarkdownContent.js';
import { QueuedMessagesCard } from './QueuedMessagesCard.js';
import {
  LiveTurnActivity,
  PersistedTurnActivity,
} from './TurnActivityStream.js';

function statusBadge(status: ItemStatus): { label: string; className: string } {
  switch (status) {
    case 'needs_you':
      return {
        label: 'Needs you',
        className: 'bg-[var(--status-needs-you-soft)] text-needs-you',
      };
    case 'in_progress':
      return {
        label: 'In progress',
        className: 'bg-[var(--status-running-soft)] text-running',
      };
    case 'waiting':
      return {
        label: 'Waiting',
        className: 'bg-[var(--status-waiting-soft)] text-waiting',
      };
    case 'done':
      return {
        label: 'Done',
        className: 'bg-[var(--status-done-soft)] text-done',
      };
    case 'failed':
      return {
        label: 'Failed',
        className: 'bg-[var(--status-error-soft)] text-danger',
      };
    case 'cancelled':
      return {
        label: 'Cancelled',
        className: 'bg-[var(--status-waiting-soft)] text-ink-muted',
      };
  }
}

/**
 * Pure right-hand Items Pane (NO fixed Diff tab!).
 * - List view: Project filter + New Item + grouped Needs you / In progress / Waiting / Done.
 * - Detail view: Clicking an Item opens its dedicated left/right bubble thread in-place,
 *   showing Item-scoped `Needs you` decision cards wired directly to `approvals.resolve`.
 */
export function RightItemsPane() {
  const {
    theme,
    projects,
    items,
    approvals,
    sessions,
    turnsBySessionId,
    streamingBySessionId,
    queueBySessionId,
    pendingItemByItemId,
    liveSessionIdByItemId,
    itemErrorsByItemId,
    selectedItemId,
    selectedItem,
    setSelectedItemId,
    projectFilterId,
    setProjectFilterId,
    createItem,
    sendItemMessage,
    stopSession,
    removeQueuedMessage,
    interruptNowQueuedMessage,
    resolveApproval,
    openPreview,
  } = useTinaStore();

  const [doneExpanded, setDoneExpanded] = useState(false);
  const [creatingItem, setCreatingItem] = useState(false);
  const [newItemTitle, setNewItemTitle] = useState('');
  const [itemDraft, setItemDraft] = useState('');
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const itemThreadRef = useRef<HTMLDivElement | null>(null);
  const itemComposerIme = useImeGuard();
  const newItemIme = useImeGuard();

  const filteredItems = useMemo(() => {
    if (!projectFilterId) return items;
    return items.filter((i) => i.projectId === projectFilterId);
  }, [items, projectFilterId]);

  const grouped = useMemo(() => {
    const needsYou: Item[] = [];
    const inProgress: Item[] = [];
    const waiting: Item[] = [];
    const done: Item[] = [];

    for (const item of filteredItems) {
      if (item.status === 'needs_you') {
        needsYou.push(item);
      } else if (item.status === 'in_progress') {
        inProgress.push(item);
      } else if (item.status === 'waiting') {
        waiting.push(item);
      } else {
        done.push(item);
      }
    }
    return { needsYou, inProgress, waiting, done };
  }, [filteredItems]);

  const activeItemSession = useMemo(() => {
    if (!selectedItemId) return null;
    return (
      sessions.find(
        (s) =>
          s.itemId === selectedItemId &&
          s.kind === 'item_primary' &&
          s.botId === TINA_SYSTEM_BOT_ID,
      ) ??
      sessions.find((s) => s.itemId === selectedItemId) ??
      null
    );
  }, [selectedItemId, sessions]);

  const effectiveItemSessionId =
    activeItemSession?.id ??
    (selectedItemId ? liveSessionIdByItemId[selectedItemId] ?? null : null);

  const activeItemTurns = effectiveItemSessionId
    ? turnsBySessionId[effectiveItemSessionId] ?? []
    : [];
  const pendingItemTurn = selectedItemId ? pendingItemByItemId[selectedItemId] : undefined;
  const rawItemStreaming = effectiveItemSessionId
    ? streamingBySessionId[effectiveItemSessionId]
    : undefined;
  const activeItemStreaming: StreamingBuffer | undefined =
    rawItemStreaming?.active
      ? rawItemStreaming
      : pendingItemTurn
        ? {
            turnId: `pending_item_${pendingItemTurn.startedAt}`,
            startedAt: pendingItemTurn.startedAt,
            phase: 'starting',
            text: '',
            reasoning: '',
            toolCalls: [],
            steps: [],
            active: true,
          }
        : undefined;
  const showOptimisticItemPrompt =
    Boolean(pendingItemTurn) &&
    !activeItemTurns.some(
      (t) => t.role === 'user' && t.content === pendingItemTurn?.prompt,
    );
  const activeItemError = selectedItemId ? itemErrorsByItemId[selectedItemId] : undefined;
  const activeItemQueue = effectiveItemSessionId
    ? queueBySessionId[effectiveItemSessionId] ?? []
    : [];
  const isItemStreaming =
    Boolean(activeItemStreaming?.active) ||
    activeItemSession?.status === 'streaming';
  const hasItemDraft = itemDraft.trim().length > 0;

  useEffect(() => {
    const el = itemThreadRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [
    activeItemTurns.length,
    showOptimisticItemPrompt,
    activeItemStreaming?.active,
    activeItemStreaming?.text,
    activeItemStreaming?.reasoning,
    activeItemStreaming?.toolCalls.length,
    activeItemStreaming?.steps.length,
  ]);

  const activeItemApprovals = useMemo(() => {
    if (!selectedItemId) return [];
    return approvals.filter((a) => a.itemId === selectedItemId);
  }, [approvals, selectedItemId]);

  const handleCreateItem = async () => {
    const title = newItemTitle.trim();
    if (!title) return;
    await createItem({
      title,
      projectId: projectFilterId ?? projects[0]?.id ?? null,
    });
    setNewItemTitle('');
    setCreatingItem(false);
  };

  const handleSendItemMessage = async () => {
    if (!selectedItem) return;
    const text = itemDraft.trim();
    if (!text) return;
    setItemDraft('');
    await sendItemMessage(selectedItem.id, text);
  };

  const handleItemKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (itemComposerIme.shouldSubmitOnEnter(e)) {
      e.preventDefault();
      void handleSendItemMessage();
    }
  };

  const handleDecisionClick = async (approval: Approval, optionId: string) => {
    setResolvingId(approval.id);
    try {
      await resolveApproval({
        approvalId: approval.id,
        selectedOptionId: optionId,
      });
    } finally {
      setResolvingId(null);
    }
  };

  // =========================================================================
  // In-Place Item Detail Conversation View
  // =========================================================================
  if (selectedItem) {
    const badge = statusBadge(selectedItem.status);

    return (
      <aside
        data-testid="right-items-pane"
        className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-right text-ink"
      >
        <header className="flex h-[var(--titlebar-h)] min-w-0 shrink-0 items-center justify-between gap-2 px-3.5">
          <button
            type="button"
            onClick={() => setSelectedItemId(null)}
            aria-label="Back to Items"
            className="inline-flex min-w-0 items-center gap-1.5 rounded-sm px-1.5 py-1 text-[12.5px] font-medium text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink transition-colors"
          >
            <ArrowLeft size={15} strokeWidth={1.5} className="shrink-0" />
            <span className="shrink-0">Items</span>
          </button>
          <span
            className={`shrink-0 rounded-xs px-1.5 py-0.5 text-[11px] font-medium ${badge.className}`}
          >
            {badge.label}
          </span>
        </header>

        <div className="shrink-0 min-w-0 px-4 pb-2.5">
          <h2 className="break-words text-[14px] font-semibold leading-snug text-ink">
            {selectedItem.title}
          </h2>
          {selectedItem.summary && (
            <p className="mt-0.5 break-words text-[12px] text-ink-secondary">
              {selectedItem.summary}
            </p>
          )}
        </div>
        <div className="tina-inset-divider" />

        {/* Left / Right Conversation Bubbles + Item-Scoped Needs You Decision Cards */}
        <div
          ref={itemThreadRef}
          data-testid="item-detail-thread"
          className="flex-1 min-h-0 min-w-0 overflow-y-auto overflow-x-hidden tina-scroll-gutter px-3.5 py-3 space-y-3 select-text"
        >
          {activeItemTurns.length === 0 &&
            !showOptimisticItemPrompt &&
            activeItemApprovals.length === 0 &&
            !activeItemError &&
            !activeItemStreaming?.active && (
            <div className="rounded-md bg-[var(--bg-bubble-ai)] p-3 text-[12.5px] text-ink-secondary shadow-[var(--shadow-card)]">
              Dedicated thread for this Item. Messages sent here or linked from the main conversation appear below.
            </div>
          )}

          {activeItemTurns.map((turn, idx) => {
            if (turn.role === 'system') {
              const isError = turn.level === 'error';
              return (
                <div
                  key={`${turn.turnId}-system-${idx}`}
                  role={isError ? 'alert' : 'status'}
                  data-testid={isError ? 'item-error-note' : 'item-system-note'}
                  data-level={turn.level ?? 'info'}
                  className={`flex items-start gap-2 rounded-md border-l-2 px-3 py-2 text-[12px] leading-relaxed ${
                    isError
                      ? 'border-danger bg-[var(--status-error-soft)] text-danger'
                      : 'border-accent bg-[var(--bg-surface-soft)] text-ink-secondary'
                  }`}
                >
                  <AlertCircle size={14} strokeWidth={1.75} className="mt-0.5 shrink-0" />
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="text-[11px] font-semibold tracking-tight">
                      {isError ? 'Execution error' : 'System notice'}
                    </div>
                    <p className="whitespace-pre-wrap break-words font-mono text-[11.5px] leading-relaxed">
                      {turn.content}
                    </p>
                  </div>
                </div>
              );
            }

            const isUser = turn.role === 'user';
            const chips = extractPreviewChips({
              content: turn.content,
              sessionId: activeItemSession?.id ?? selectedItem.id,
              turnId: turn.turnId,
              worktreePath: activeItemSession?.worktreePath,
              commitSha: turn.commitSha,
              diffSummary: turn.diffSummary,
            });

            return (
              <div
                key={`${turn.turnId}-${turn.role}-${idx}`}
                className={`flex w-full min-w-0 max-w-full flex-col gap-1 ${isUser ? 'items-end' : 'items-start'}`}
              >
                {turn.sourceSessionId && isUser && (
                  <span className="px-1 text-[10.5px] text-ink-muted">
                    Synced from main chat
                  </span>
                )}
                {!isUser && (
                  <div className="w-full min-w-0 max-w-[92%]">
                    <PersistedTurnActivity
                      sessionId={effectiveItemSessionId ?? `item:${selectedItem.id}`}
                      turnId={turn.turnId}
                      turnKey={`item-${turn.turnId}`}
                      steps={turn.steps}
                      reasoning={turn.reasoning}
                      thinkingTokens={turn.thinkingTokens}
                      thinkingDurationMs={turn.thinkingDurationMs}
                      toolCalls={turn.toolCalls}
                      timestamp={turn.timestamp}
                      aborted={turn.aborted}
                      interrupted={turn.interrupted}
                      compact
                    />
                  </div>
                )}
                {!isUser && (turn.interrupted || turn.aborted) && (
                  <span
                    className={`px-1 text-[10.5px] ${
                      turn.interrupted ? 'text-ink-muted' : 'text-danger'
                    }`}
                  >
                    {turn.interrupted ? '已中断' : 'Stopped'}
                  </span>
                )}
                {turn.content && (
                  <div
                    data-role={turn.role}
                    className={
                      isUser
                        ? 'max-w-[88%] min-w-0 rounded-[12px] rounded-br-[4px] bg-[var(--bg-bubble-user)] px-3 py-2 text-[13px] leading-relaxed text-ink whitespace-pre-wrap break-words [overflow-wrap:anywhere]'
                        : 'w-full max-w-[92%] min-w-0 overflow-hidden rounded-[12px] rounded-bl-[4px] bg-[var(--bg-bubble-ai)] px-3 py-2 text-ink shadow-[var(--shadow-card)]'
                    }
                  >
                    {isUser ? (
                      turn.content
                    ) : (
                      <MarkdownContent
                        content={turn.content}
                        theme={theme}
                        sessionId={effectiveItemSessionId ?? undefined}
                        compact
                      />
                    )}
                  </div>
                )}

                {chips.length > 0 && (
                  <div className="flex flex-wrap gap-1">
                    {chips.map((chip) => (
                      <button
                        key={chip.id}
                        type="button"
                        data-testid={
                          chip.diffStats ? `item-diff-summary-chip-${turn.turnId}` : undefined
                        }
                        onClick={() => openPreview(chip.target, chip.inlinePatch)}
                        className="inline-flex items-center gap-1.5 rounded-sm bg-surface px-2 py-0.5 text-[11.5px] text-ink-secondary shadow-[var(--shadow-card)] hover:text-ink"
                      >
                        {chip.target.kind === 'diff' ? (
                          <GitCompareArrows size={12} strokeWidth={1.5} className="text-accent" />
                        ) : chip.target.kind === 'file' ? (
                          <FileCode2 size={12} strokeWidth={1.5} />
                        ) : (
                          <Globe size={12} strokeWidth={1.5} />
                        )}
                        <span
                          className={`max-w-[180px] truncate ${
                            chip.diffStats ? 'font-mono tabular-nums text-ink' : ''
                          }`}
                        >
                          {chip.label}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            );
          })}

          {showOptimisticItemPrompt && pendingItemTurn && (
            <div className="flex w-full min-w-0 max-w-full flex-col items-end gap-1">
              <div
                data-role="user"
                className="max-w-[88%] min-w-0 rounded-[12px] rounded-br-[4px] bg-[var(--bg-bubble-user)] px-3 py-2 text-[13px] leading-relaxed text-ink whitespace-pre-wrap break-words [overflow-wrap:anywhere]"
              >
                {pendingItemTurn.prompt}
              </div>
            </div>
          )}

          {activeItemStreaming?.active && (
            <div
              data-testid="item-live-streaming-turn"
              className="flex w-full min-w-0 max-w-full flex-col items-start gap-1.5"
            >
              <div className="w-full min-w-0 max-w-[92%]">
                <LiveTurnActivity
                  sessionId={effectiveItemSessionId ?? `item:${selectedItem.id}`}
                  streaming={activeItemStreaming}
                  compact
                />
              </div>
              {activeItemStreaming.text && (
                <div className="w-full max-w-[92%] min-w-0 overflow-hidden rounded-[12px] rounded-bl-[4px] bg-[var(--bg-bubble-ai)] px-3 py-2 text-ink shadow-[var(--shadow-card)]">
                  <MarkdownContent
                    content={activeItemStreaming.text}
                    isAnimating
                    theme={theme}
                    sessionId={effectiveItemSessionId ?? undefined}
                    compact
                  />
                </div>
              )}
            </div>
          )}

          {activeItemError && (
            <div
              role="alert"
              data-testid="item-error-note"
              data-level="error"
              className="flex items-start gap-2 rounded-md border-l-2 border-danger bg-[var(--status-error-soft)] px-3 py-2 text-[12px] leading-relaxed text-danger"
            >
              <AlertCircle size={14} strokeWidth={1.75} className="mt-0.5 shrink-0" />
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="text-[11px] font-semibold tracking-tight">
                  Execution error
                </div>
                <p className="whitespace-pre-wrap break-words font-mono text-[11.5px] leading-relaxed">
                  {activeItemError}
                </p>
              </div>
            </div>
          )}

          {/* Needs you decision cards render EXCLUSIVELY inside the opened Item thread */}
          {activeItemApprovals.map((approval) => {
            const isPending = approval.status === 'pending';
            return (
              <div
                key={approval.id}
                data-testid={`needs-you-card-${approval.id}`}
                className="rounded-md bg-surface p-3 shadow-[var(--shadow-card)] border-l-2 border-needs-you space-y-2.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold uppercase tracking-wide text-needs-you">
                    Needs you
                  </span>
                  {!isPending && (
                    <span className="inline-flex items-center gap-1 text-[11px] text-done">
                      <CheckCircle2 size={12} strokeWidth={1.75} />
                      Resolved
                    </span>
                  )}
                </div>

                <div className="space-y-1">
                  <p className="text-[13px] font-medium text-ink">{approval.title}</p>
                  <p className="text-[12.5px] leading-relaxed text-ink-secondary">
                    {approval.prompt}
                  </p>
                </div>

                {isPending ? (
                  <div className="flex flex-wrap gap-1.5 pt-0.5">
                    {approval.options.map((opt) => {
                      const isRecommended =
                        opt.id === approval.recommendedOptionId ||
                        opt.style === 'primary';
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          disabled={resolvingId === approval.id}
                          onClick={() => void handleDecisionClick(approval, opt.id)}
                          className={`rounded-sm px-2.5 py-1.5 text-[12px] font-medium transition-opacity disabled:opacity-50 ${
                            isRecommended
                              ? 'bg-[var(--action-primary-bg)] text-[var(--action-primary-fg)] hover:opacity-90'
                              : opt.style === 'danger'
                                ? 'bg-[var(--status-error-soft)] text-danger hover:opacity-90'
                                : 'bg-[var(--bg-surface-soft)] text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink'
                          }`}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <div className="rounded-sm bg-[var(--bg-surface-soft)] px-2.5 py-1.5 text-[12px] text-ink-secondary">
                    Chosen:{' '}
                    <span className="font-medium text-ink">
                      {approval.options.find((o) => o.id === approval.selectedOptionId)?.label ??
                        approval.selectedOptionId ??
                        approval.status}
                    </span>
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {/* Dedicated compact Item composer with consistent queue card & stop/queue controls */}
        <div className="shrink-0 min-w-0 p-3 space-y-1.5">
          {effectiveItemSessionId && (
            <QueuedMessagesCard
              compact
              testIdPrefix="item-queued-messages"
              queue={activeItemQueue}
              onInterruptNow={(queueId) =>
                void interruptNowQueuedMessage(effectiveItemSessionId, queueId)
              }
              onRemove={(queueId) =>
                void removeQueuedMessage(effectiveItemSessionId, queueId)
              }
            />
          )}
          <div className="flex items-end gap-1.5 rounded-[11px] bg-surface p-2 shadow-[var(--shadow-card)]">
            <textarea
              value={itemDraft}
              onChange={(e) => setItemDraft(e.target.value)}
              onKeyDown={handleItemKeyDown}
              onCompositionStart={itemComposerIme.onCompositionStart}
              onCompositionEnd={itemComposerIme.onCompositionEnd}
              rows={1}
              placeholder={
                isItemStreaming
                  ? '生成中可继续输入，按 Enter 排队...'
                  : 'Reply in this Item...'
              }
              aria-label="Reply in this Item"
              className="max-h-28 flex-1 resize-none bg-transparent px-1 py-0.5 text-[13px] leading-relaxed text-ink placeholder:text-ink-muted focus:outline-none"
            />
            {isItemStreaming && effectiveItemSessionId ? (
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  data-testid="item-stop-generation-btn"
                  onClick={() => void stopSession(effectiveItemSessionId)}
                  aria-label="Stop Item generation"
                  title="停止生成"
                  className={`flex h-6 w-6 items-center justify-center rounded-[6px] transition-colors ${
                    hasItemDraft
                      ? 'bg-[var(--bg-surface-soft)] text-ink hover:bg-[var(--status-error-soft)] hover:text-danger'
                      : 'bg-[var(--action-primary-bg)] text-[var(--action-primary-fg)] hover:opacity-90'
                  }`}
                >
                  <Square size={10} strokeWidth={2} className="fill-current" />
                </button>
                {hasItemDraft && (
                  <button
                    type="button"
                    data-testid="item-queue-send-btn"
                    onClick={() => void handleSendItemMessage()}
                    aria-label="Queue Item reply"
                    title="排队发送 (Enter)"
                    className="flex h-6 w-6 items-center justify-center rounded-[6px] bg-[var(--action-primary-bg)] text-[var(--action-primary-fg)] hover:opacity-90"
                  >
                    <ArrowUp size={14} strokeWidth={1.75} />
                  </button>
                )}
              </div>
            ) : (
              <button
                type="button"
                data-testid="item-send-btn"
                onClick={() => void handleSendItemMessage()}
                disabled={!hasItemDraft}
                aria-label="Send Item reply"
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[6px] bg-[var(--action-primary-bg)] text-[var(--action-primary-fg)] disabled:opacity-30"
              >
                <ArrowUp size={14} strokeWidth={1.75} />
              </button>
            )}
          </div>
        </div>
      </aside>
    );
  }

  // =========================================================================
  // Pure Items List View (NO Diff tab, NO inline decision options on list cards)
  // =========================================================================
  const renderItemCard = (item: Item) => {
    const badge = statusBadge(item.status);
    return (
      <button
        key={item.id}
        type="button"
        onClick={() => setSelectedItemId(item.id)}
        className="w-full min-w-0 max-w-full overflow-hidden rounded-md bg-surface p-3 text-left shadow-[var(--shadow-card)] hover:bg-[var(--bg-elevated)] transition-colors space-y-1"
      >
        <div className="flex min-w-0 items-center justify-between gap-2">
          <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">
            {item.title}
          </span>
          <span
            className={`shrink-0 rounded-xs px-1.5 py-0.5 text-[11px] font-medium ${badge.className}`}
          >
            {badge.label}
          </span>
        </div>
        {item.summary && (
          <p className="line-clamp-2 text-[12px] text-ink-secondary">
            {item.summary}
          </p>
        )}
      </button>
    );
  };

  return (
    <aside
      data-testid="right-items-pane"
      className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-right text-ink select-none"
    >
      {/* Pure Items header: title + Project filter + New Item button */}
      <header className="flex h-[var(--titlebar-h)] min-w-0 shrink-0 items-center justify-between gap-2 px-4">
        <span
          data-testid="right-items-heading"
          className="shrink-0 text-[13.5px] font-semibold tracking-tight text-ink"
        >
          Items
        </span>

        <div className="flex items-center gap-1.5">
          {projects.length > 0 && (
            <select
              aria-label="Filter items by project"
              value={projectFilterId ?? ''}
              onChange={(e) => setProjectFilterId(e.target.value || null)}
              className="h-7 max-w-[130px] rounded-sm bg-[var(--bg-surface-soft)] px-2 text-[12px] text-ink-secondary focus:outline-none"
            >
              <option value="">All projects</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            onClick={() => setCreatingItem((v) => !v)}
            title="New Item"
            aria-label="New Item"
            className="flex h-7 w-7 items-center justify-center rounded-sm text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink transition-colors"
          >
            <Plus size={16} strokeWidth={1.5} />
          </button>
        </div>
      </header>

      {creatingItem && (
        <div className="shrink-0 px-3.5 pb-2.5">
          <div className="flex items-center gap-1.5 rounded-md bg-surface p-2 shadow-[var(--shadow-card)]">
            <input
              type="text"
              value={newItemTitle}
              onChange={(e) => setNewItemTitle(e.target.value)}
              onCompositionStart={newItemIme.onCompositionStart}
              onCompositionEnd={newItemIme.onCompositionEnd}
              onKeyDown={(e) => {
                if (newItemIme.shouldSubmitOnEnter(e, { allowShift: true })) {
                  e.preventDefault();
                  void handleCreateItem();
                }
                if (e.key === 'Escape') setCreatingItem(false);
              }}
              placeholder="New item title..."
              className="flex-1 bg-transparent text-[12.5px] text-ink placeholder:text-ink-muted focus:outline-none"
              autoFocus
            />
            <button
              type="button"
              onClick={() => void handleCreateItem()}
              className="rounded-xs bg-[var(--action-primary-bg)] px-2 py-1 text-[11.5px] font-medium text-[var(--action-primary-fg)]"
            >
              Add
            </button>
          </div>
        </div>
      )}

      <div className="flex-1 min-h-0 min-w-0 overflow-y-auto overflow-x-hidden tina-scroll-gutter px-3.5 pb-4 pt-1 space-y-4">
        {/* 1. Needs you (always pinned at top) */}
        {grouped.needsYou.length > 0 && (
          <section className="space-y-2">
            <div className="flex items-center justify-between px-1 text-[11px] font-semibold uppercase tracking-wide text-needs-you">
              <span>Needs you</span>
              <span className="tabular-nums">{grouped.needsYou.length}</span>
            </div>
            <div className="space-y-2">{grouped.needsYou.map(renderItemCard)}</div>
          </section>
        )}

        {/* 2. In progress */}
        {grouped.inProgress.length > 0 && (
          <section className="space-y-2">
            <div className="flex items-center justify-between px-1 text-[11px] font-medium uppercase tracking-wide text-ink-muted">
              <span>In progress</span>
              <span className="tabular-nums">{grouped.inProgress.length}</span>
            </div>
            <div className="space-y-2">{grouped.inProgress.map(renderItemCard)}</div>
          </section>
        )}

        {/* 3. Waiting */}
        {grouped.waiting.length > 0 && (
          <section className="space-y-2">
            <div className="flex items-center justify-between px-1 text-[11px] font-medium uppercase tracking-wide text-ink-muted">
              <span>Waiting</span>
              <span className="tabular-nums">{grouped.waiting.length}</span>
            </div>
            <div className="space-y-2">{grouped.waiting.map(renderItemCard)}</div>
          </section>
        )}

        {/* 4. Done (collapsed by default with count) */}
        {grouped.done.length > 0 && (
          <section className="space-y-2">
            <button
              type="button"
              onClick={() => setDoneExpanded((v) => !v)}
              className="flex w-full items-center justify-between rounded-sm px-1 py-0.5 text-[11px] font-medium uppercase tracking-wide text-ink-muted hover:text-ink-secondary"
            >
              <span className="inline-flex items-center gap-1">
                {doneExpanded ? (
                  <ChevronDown size={13} strokeWidth={1.5} />
                ) : (
                  <ChevronRight size={13} strokeWidth={1.5} />
                )}
                <span>Done</span>
              </span>
              <span className="tabular-nums">{grouped.done.length}</span>
            </button>
            {doneExpanded && (
              <div className="space-y-2">{grouped.done.map(renderItemCard)}</div>
            )}
          </section>
        )}

        {filteredItems.length === 0 && (
          <div className="py-12 text-center text-[12.5px] text-ink-muted">
            No items yet. Click + to track a task.
          </div>
        )}
      </div>
    </aside>
  );
}
