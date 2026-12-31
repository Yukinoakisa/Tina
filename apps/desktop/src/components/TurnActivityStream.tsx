import { useEffect, useRef, useState } from 'react';
import {
  Brain,
  Check,
  ChevronRight,
  Loader2,
  Wrench,
  XCircle,
} from 'lucide-react';
import type { TranscriptToolCallSummary } from '@tina/core';
import {
  useOptionalTinaStore,
  type StreamingBuffer,
  type StreamingToolCall,
  type TurnActivityUiState,
} from '../store/useTinaStore.js';

export function formatDurationSeconds(ms?: number | null): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '0.0s';
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatPayloadForDetail(payload: unknown): string {
  if (payload === undefined || payload === null) return '';
  if (typeof payload === 'string') return payload;
  try {
    return JSON.stringify(payload, null, 2);
  } catch {
    return String(payload);
  }
}

function buildActivityKey(sessionId: string | undefined, turnId: string): string {
  return sessionId ? `${sessionId}:${turnId}` : turnId;
}

function useStickyTurnActivityUi(activityKey: string): {
  reasoningOpen: boolean;
  toolsOpen: boolean;
  openToolIds: Record<string, boolean>;
  toggleReasoning: () => void;
  toggleTools: () => void;
  toggleToolDetail: (toolCallId: string) => void;
} {
  const store = useOptionalTinaStore();
  const [localState, setLocalState] = useState<TurnActivityUiState>({});

  if (store) {
    const entry = store.turnActivityUiByKey[activityKey];
    return {
      reasoningOpen: Boolean(entry?.reasoningOpen),
      toolsOpen: Boolean(entry?.toolsOpen),
      openToolIds: entry?.openToolIds ?? {},
      toggleReasoning: () => store.toggleTurnReasoningOpen(activityKey),
      toggleTools: () => store.toggleTurnToolsOpen(activityKey),
      toggleToolDetail: (toolCallId: string) =>
        store.toggleTurnToolDetailOpen(activityKey, toolCallId),
    };
  }

  return {
    reasoningOpen: Boolean(localState.reasoningOpen),
    toolsOpen: Boolean(localState.toolsOpen),
    openToolIds: localState.openToolIds ?? {},
    toggleReasoning: () =>
      setLocalState((prev) => ({ ...prev, reasoningOpen: !prev.reasoningOpen })),
    toggleTools: () =>
      setLocalState((prev) => ({ ...prev, toolsOpen: !prev.toolsOpen })),
    toggleToolDetail: (toolCallId: string) =>
      setLocalState((prev) => ({
        ...prev,
        openToolIds: {
          ...(prev.openToolIds ?? {}),
          [toolCallId]: !prev.openToolIds?.[toolCallId],
        },
      })),
  };
}

type ToolCardModel = {
  toolCallId: string;
  toolName: string;
  status: 'running' | 'completed' | 'error';
  inputSummary?: string;
  rawInput?: unknown;
  ok?: boolean;
  outputSummary?: string;
  rawOutput?: unknown;
  durationMs?: number;
  startedAt?: number;
};

function normalizeStreamingTool(tc: StreamingToolCall): ToolCardModel {
  return {
    toolCallId: tc.toolCallId,
    toolName: tc.toolName,
    status: tc.status,
    inputSummary: tc.inputSummary,
    rawInput: tc.rawInput,
    ok: tc.ok,
    outputSummary: tc.outputSummary,
    rawOutput: tc.rawOutput,
    durationMs: tc.durationMs,
    startedAt: tc.startedAt,
  };
}

function normalizePersistedTool(tc: TranscriptToolCallSummary): ToolCardModel {
  const status = tc.status ?? (tc.ok === false ? 'error' : 'completed');
  return {
    toolCallId: tc.toolCallId,
    toolName: tc.toolName,
    status,
    inputSummary: tc.inputSummary,
    rawInput: tc.rawInput,
    ok: tc.ok,
    outputSummary: tc.outputSummary,
    rawOutput: tc.rawOutput,
    durationMs: tc.durationMs,
  };
}

function ToolCallCardItem({
  tool,
  expanded,
  onToggle,
  compact,
}: {
  tool: ToolCardModel;
  expanded: boolean;
  onToggle: () => void;
  compact?: boolean;
}) {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    if (tool.status !== 'running' || tool.startedAt === undefined) return;
    const timer = setInterval(() => setNowMs(Date.now()), 100);
    return () => clearInterval(timer);
  }, [tool.status, tool.startedAt]);

  const inputDetail = formatPayloadForDetail(tool.rawInput ?? tool.inputSummary);
  const outputDetail = formatPayloadForDetail(tool.rawOutput ?? tool.outputSummary);
  const hasDetails = inputDetail.length > 0 || outputDetail.length > 0;

  const displayDurationMs =
    tool.status === 'running' && tool.startedAt !== undefined
      ? Math.max(0, nowMs - tool.startedAt)
      : tool.durationMs;

  return (
    <div
      data-testid={`tool-call-card-${tool.toolCallId}`}
      data-tool-status={tool.status}
      className="rounded-md bg-[var(--bg-surface-soft)] overflow-hidden transition-colors"
    >
      <button
        type="button"
        disabled={!hasDetails}
        aria-expanded={hasDetails ? expanded : undefined}
        onClick={() => hasDetails && onToggle()}
        className={`flex w-full items-center justify-between gap-2 text-left transition-colors ${
          hasDetails ? 'hover:bg-[var(--bg-hover)] cursor-pointer' : 'cursor-default'
        } ${compact ? 'px-2.5 py-1.5 text-[11.5px]' : 'px-3 py-1.5 text-[12px]'}`}
      >
        <span className="flex min-w-0 flex-1 items-center gap-2">
          {tool.status === 'running' ? (
            <Loader2
              size={13}
              strokeWidth={1.75}
              className="shrink-0 animate-spin text-running"
            />
          ) : tool.status === 'error' || tool.ok === false ? (
            <XCircle size={13} strokeWidth={1.75} className="shrink-0 text-danger" />
          ) : (
            <Check size={13} strokeWidth={2} className="shrink-0 text-done" />
          )}
          <span className="shrink-0 font-mono font-medium text-ink">
            {tool.toolName}
          </span>
          {tool.inputSummary && (
            <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-ink-muted">
              {tool.inputSummary}
            </span>
          )}
        </span>

        <span className="flex shrink-0 items-center gap-1.5">
          {displayDurationMs !== undefined && (
            <span className="font-mono text-[11px] text-ink-muted tabular-nums">
              {formatDurationSeconds(displayDurationMs)}
            </span>
          )}
          {hasDetails && (
            <ChevronRight
              size={12}
              strokeWidth={1.75}
              className={`text-ink-muted transition-transform ${expanded ? 'rotate-90' : ''}`}
            />
          )}
        </span>
      </button>

      {expanded && hasDetails && (
        <div
          data-testid={`tool-call-detail-${tool.toolCallId}`}
          className={`space-y-2 border-t border-[var(--border-subtle)] font-mono ${
            compact ? 'px-2.5 py-2 text-[11px]' : 'px-3 py-2 text-[11.5px]'
          }`}
        >
          {inputDetail && (
            <div className="space-y-0.5">
              <div className="text-[10px] font-sans font-medium uppercase tracking-wide text-ink-muted">
                Input
              </div>
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-xs bg-[var(--bg-canvas)]/70 p-2 text-ink-secondary">
                {inputDetail}
              </pre>
            </div>
          )}
          {outputDetail && (
            <div className="space-y-0.5">
              <div className="text-[10px] font-sans font-medium uppercase tracking-wide text-ink-muted">
                Output
              </div>
              <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-xs bg-[var(--bg-canvas)]/70 p-2 text-ink-secondary">
                {outputDetail}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export interface LiveTurnActivityProps {
  sessionId?: string;
  streaming: StreamingBuffer;
  compact?: boolean;
}

/**
 * Unified, zero-duplication live turn activity strip:
 * - Single 1-line collapsible thinking row (default collapsed, breathing dot + tabular-nums timer)
 * - Single 1-line collapsible tool-calls summary row (default collapsed during & after execution)
 * - Preserves sticky user-expanded state across streaming chunks and completion transitions
 * - Guarantees 0ms immediate feedback the moment a user sends a message
 */
export function LiveTurnActivity({
  sessionId,
  streaming,
  compact = false,
}: LiveTurnActivityProps) {
  const activityKey = buildActivityKey(sessionId, streaming.turnId);
  const {
    reasoningOpen,
    toolsOpen,
    openToolIds,
    toggleReasoning,
    toggleTools,
    toggleToolDetail,
  } = useStickyTurnActivityUi(activityKey);

  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const reasoningContentRef = useRef<HTMLDivElement | null>(null);

  const hasReasoning = streaming.reasoning.trim().length > 0;
  const toolCount = streaming.toolCalls.length;
  const runningTool = streaming.toolCalls.find((tc) => tc.status === 'running');
  const failedCount = streaming.toolCalls.filter(
    (tc) => tc.status === 'error' || tc.ok === false,
  ).length;
  const isThinkingActive =
    streaming.phase === 'starting' || streaming.phase === 'thinking';
  const isGeneratingWithoutBody =
    streaming.phase === 'responding' && streaming.text.length === 0;
  const needsLiveTick =
    isThinkingActive || Boolean(runningTool) || isGeneratingWithoutBody;

  useEffect(() => {
    if (!needsLiveTick) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 100);
    return () => clearInterval(timer);
  }, [needsLiveTick, streaming.startedAt]);

  useEffect(() => {
    if (!reasoningOpen) return;
    const el = reasoningContentRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [streaming.reasoning, reasoningOpen]);

  const showThinkingStrip =
    hasReasoning ||
    isThinkingActive ||
    (toolCount === 0 && streaming.text.length === 0);

  const thinkingElapsedMs = (() => {
    const start = streaming.reasoningStartedAt ?? streaming.startedAt;
    const end = isThinkingActive ? nowMs : streaming.reasoningEndedAt ?? nowMs;
    return Math.max(0, end - start);
  })();

  const toolsTotalMs = (() => {
    if (toolCount === 0) return 0;
    if (runningTool) {
      const earliestStart = streaming.toolCalls.reduce(
        (min, tc) => Math.min(min, tc.startedAt),
        runningTool.startedAt,
      );
      return Math.max(0, nowMs - earliestStart);
    }
    return streaming.toolCalls.reduce((acc, tc) => acc + (tc.durationMs ?? 0), 0);
  })();

  const pillSizeClass = compact
    ? 'px-2 py-1 text-[11.5px]'
    : 'px-2.5 py-1 text-[12px]';

  if (!showThinkingStrip && toolCount === 0) {
    return null;
  }

  const thinkingLabel = isThinkingActive
    ? 'Thinking…'
    : isGeneratingWithoutBody && !hasReasoning
      ? 'Generating response…'
      : 'Thought process';

  return (
    <div
      data-testid="live-turn-activity"
      className="flex flex-col gap-1.5"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        {showThinkingStrip && (
          hasReasoning ? (
            <button
              type="button"
              data-testid="live-reasoning-toggle"
              aria-expanded={reasoningOpen}
              onClick={toggleReasoning}
              className={`inline-flex max-w-full items-center gap-1.5 rounded-sm bg-[var(--bg-surface-soft)] text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink transition-colors ${pillSizeClass}`}
            >
              {isThinkingActive ? (
                <span
                  aria-hidden="true"
                  className="h-1.5 w-1.5 shrink-0 rounded-full bg-running animate-pulse"
                />
              ) : (
                <Brain size={compact ? 12 : 13} strokeWidth={1.5} className="shrink-0 text-ink-muted" />
              )}
              <span data-testid="live-status-phase" className="truncate font-medium">
                {thinkingLabel}
              </span>
              <span className="text-ink-muted">·</span>
              <span
                data-testid="live-status-timer"
                className="font-mono text-[11px] text-ink-muted tabular-nums"
              >
                {formatDurationSeconds(thinkingElapsedMs)}
              </span>
              <ChevronRight
                size={12}
                strokeWidth={1.75}
                className={`shrink-0 text-ink-muted transition-transform ${
                  reasoningOpen ? 'rotate-90' : ''
                }`}
              />
            </button>
          ) : (
            <div
              data-testid="live-status-bar"
              className={`inline-flex max-w-full items-center gap-1.5 rounded-sm bg-[var(--bg-surface-soft)] text-ink-secondary ${pillSizeClass}`}
            >
              <span
                aria-hidden="true"
                className="h-1.5 w-1.5 shrink-0 rounded-full bg-running animate-pulse"
              />
              <span data-testid="live-status-phase" className="truncate font-medium">
                {thinkingLabel}
              </span>
              <span
                data-testid="live-status-timer"
                className="font-mono text-[11px] text-ink-muted tabular-nums"
              >
                {formatDurationSeconds(thinkingElapsedMs)}
              </span>
            </div>
          )
        )}

        {toolCount > 0 && (
          <button
            type="button"
            data-testid="live-tools-toggle"
            aria-expanded={toolsOpen}
            onClick={toggleTools}
            className={`inline-flex max-w-full items-center gap-1.5 rounded-sm bg-[var(--bg-surface-soft)] text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink transition-colors ${pillSizeClass}`}
          >
            {runningTool ? (
              <Loader2
                size={compact ? 12 : 13}
                strokeWidth={1.75}
                className="shrink-0 animate-spin text-running"
              />
            ) : (
              <Wrench
                size={compact ? 12 : 13}
                strokeWidth={1.5}
                className={`shrink-0 ${failedCount > 0 ? 'text-danger' : 'text-ink-muted'}`}
              />
            )}
            <span data-testid="live-tools-summary" className="truncate tabular-nums">
              {runningTool ? (
                <>
                  <span>Running </span>
                  <span className="font-mono font-medium text-ink">
                    {runningTool.toolName}
                  </span>
                  <span className="text-ink-muted">
                    {` · ${toolCount} ${toolCount === 1 ? 'step' : 'steps'}`}
                  </span>
                  {failedCount > 0 && (
                    <span className="text-danger">{` · ${failedCount} failed`}</span>
                  )}
                  <span className="font-mono text-[11px] text-ink-muted">
                    {` · ${formatDurationSeconds(toolsTotalMs)}`}
                  </span>
                </>
              ) : (
                <>
                  <span>{`Ran ${toolCount} ${toolCount === 1 ? 'tool' : 'tools'}`}</span>
                  {failedCount > 0 && (
                    <span className="text-danger">{` · ${failedCount} failed`}</span>
                  )}
                  {toolsTotalMs > 0 && (
                    <span className="font-mono text-[11px] text-ink-muted">
                      {` · ${formatDurationSeconds(toolsTotalMs)}`}
                    </span>
                  )}
                </>
              )}
            </span>
            <ChevronRight
              size={12}
              strokeWidth={1.75}
              className={`shrink-0 text-ink-muted transition-transform ${
                toolsOpen ? 'rotate-90' : ''
              }`}
            />
          </button>
        )}
      </div>

      {reasoningOpen && hasReasoning && (
        <div
          ref={reasoningContentRef}
          data-testid="live-reasoning-content"
          className={`overflow-y-auto whitespace-pre-wrap break-words rounded-md bg-[var(--bg-surface-soft)] leading-relaxed text-ink-secondary ${
            compact
              ? 'max-h-36 px-2.5 py-2 text-[11.5px]'
              : 'max-h-52 px-3.5 py-2.5 text-[12.5px]'
          }`}
        >
          {streaming.reasoning}
        </div>
      )}

      {toolsOpen && toolCount > 0 && (
        <div data-testid="live-tool-calls" className="flex flex-col gap-1.5">
          {streaming.toolCalls.map((tc) => (
            <ToolCallCardItem
              key={tc.toolCallId}
              tool={normalizeStreamingTool(tc)}
              expanded={Boolean(openToolIds[tc.toolCallId])}
              onToggle={() => toggleToolDetail(tc.toolCallId)}
              compact={compact}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export interface PersistedTurnActivityProps {
  sessionId?: string;
  turnId?: string;
  turnKey: string;
  reasoning?: string | null;
  thinkingTokens?: number | null;
  thinkingDurationMs?: number | null;
  toolCalls?: TranscriptToolCallSummary[];
  compact?: boolean;
}

/**
 * Compact 1-line collapsible capsules for persisted turns (after turn completion
 * and on session reload), sharing the same sticky expansion state key as live streaming.
 */
export function PersistedTurnActivity({
  sessionId,
  turnId,
  turnKey,
  reasoning,
  thinkingTokens,
  thinkingDurationMs,
  toolCalls,
  compact = false,
}: PersistedTurnActivityProps) {
  const activityKey = buildActivityKey(sessionId, turnId ?? turnKey);
  const {
    reasoningOpen,
    toolsOpen,
    openToolIds,
    toggleReasoning,
    toggleTools,
    toggleToolDetail,
  } = useStickyTurnActivityUi(activityKey);

  const hasReasoningText = Boolean(reasoning && reasoning.trim().length > 0);
  const hasThinkingTokens = typeof thinkingTokens === 'number' && thinkingTokens > 0;
  const hasThinkingMeta = hasReasoningText || hasThinkingTokens;
  const toolCount = toolCalls?.length ?? 0;

  if (!hasThinkingMeta && toolCount === 0) return null;

  const durationLabel =
    typeof thinkingDurationMs === 'number' && thinkingDurationMs > 0
      ? formatDurationSeconds(thinkingDurationMs)
      : null;

  const thinkingSummaryLabel = (() => {
    const parts: string[] = ['Thought process'];
    if (durationLabel) {
      parts.push(durationLabel);
    }
    if (hasThinkingTokens && !hasReasoningText) {
      parts.push(`${thinkingTokens} tokens`);
    }
    return parts.join(' · ');
  })();

  const totalToolsDurationMs =
    toolCalls?.reduce((acc, tc) => acc + (tc.durationMs ?? 0), 0) ?? 0;
  const failedCount =
    toolCalls?.filter((tc) => tc.status === 'error' || tc.ok === false).length ?? 0;

  const pillSizeClass = compact
    ? 'px-2 py-0.5 text-[11px]'
    : 'px-2.5 py-1 text-[12px]';

  return (
    <div data-testid={`turn-activity-${turnKey}`} className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-1.5">
        {hasThinkingMeta &&
          (hasReasoningText ? (
            <button
              type="button"
              data-testid={`reasoning-capsule-${turnKey}`}
              aria-expanded={reasoningOpen}
              onClick={toggleReasoning}
              className={`inline-flex max-w-full items-center gap-1.5 rounded-sm bg-[var(--bg-surface-soft)] text-ink-muted hover:bg-[var(--bg-hover)] hover:text-ink-secondary transition-colors ${pillSizeClass}`}
            >
              <Brain size={compact ? 12 : 13} strokeWidth={1.5} className="shrink-0" />
              <span className="truncate tabular-nums">{thinkingSummaryLabel}</span>
              <ChevronRight
                size={12}
                strokeWidth={1.75}
                className={`shrink-0 transition-transform ${
                  reasoningOpen ? 'rotate-90' : ''
                }`}
              />
            </button>
          ) : (
            <span
              data-testid={`reasoning-capsule-${turnKey}`}
              className={`inline-flex max-w-full items-center gap-1.5 rounded-sm bg-[var(--bg-surface-soft)] text-ink-muted tabular-nums ${pillSizeClass}`}
            >
              <Brain size={compact ? 12 : 13} strokeWidth={1.5} className="shrink-0" />
              <span className="truncate">{thinkingSummaryLabel}</span>
            </span>
          ))}

        {toolCount > 0 && (
          <button
            type="button"
            data-testid={`tools-capsule-${turnKey}`}
            aria-expanded={toolsOpen}
            onClick={toggleTools}
            className={`inline-flex max-w-full items-center gap-1.5 rounded-sm bg-[var(--bg-surface-soft)] text-ink-muted hover:bg-[var(--bg-hover)] hover:text-ink-secondary transition-colors ${pillSizeClass}`}
          >
            <Wrench
              size={compact ? 12 : 13}
              strokeWidth={1.5}
              className={`shrink-0 ${failedCount > 0 ? 'text-danger' : ''}`}
            />
            <span className="truncate tabular-nums">
              {`Ran ${toolCount} ${toolCount === 1 ? 'tool' : 'tools'}`}
              {failedCount > 0 && (
                <span className="text-danger">{` · ${failedCount} failed`}</span>
              )}
              {totalToolsDurationMs > 0
                ? ` · ${formatDurationSeconds(totalToolsDurationMs)}`
                : ''}
            </span>
            <ChevronRight
              size={12}
              strokeWidth={1.75}
              className={`shrink-0 transition-transform ${
                toolsOpen ? 'rotate-90' : ''
              }`}
            />
          </button>
        )}
      </div>

      {reasoningOpen && hasReasoningText && (
        <div
          data-testid={`reasoning-detail-${turnKey}`}
          className={`rounded-md bg-[var(--bg-surface-soft)] leading-relaxed text-ink-secondary whitespace-pre-wrap break-words ${
            compact ? 'px-2.5 py-2 text-[11.5px]' : 'px-3.5 py-2.5 text-[12.5px]'
          }`}
        >
          {reasoning}
        </div>
      )}

      {toolsOpen && toolCalls && toolCalls.length > 0 && (
        <div data-testid={`tools-list-${turnKey}`} className="flex flex-col gap-1.5">
          {toolCalls.map((tc) => (
            <ToolCallCardItem
              key={tc.toolCallId}
              tool={normalizePersistedTool(tc)}
              expanded={Boolean(openToolIds[tc.toolCallId])}
              onToggle={() => toggleToolDetail(tc.toolCallId)}
              compact={compact}
            />
          ))}
        </div>
      )}
    </div>
  );
}
