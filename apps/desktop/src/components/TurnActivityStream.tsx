import { useEffect, useRef, useState } from 'react';
import {
  Brain,
  Check,
  ChevronDown,
  Loader2,
  Wrench,
  XCircle,
} from 'lucide-react';
import type { TranscriptToolCallSummary } from '@tina/core';
import type { StreamingBuffer, StreamingToolCall } from '../store/useTinaStore.js';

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

function formatPhaseLabel(streaming: StreamingBuffer): string {
  if (streaming.phase === 'tool') {
    const runningTool =
      streaming.toolCalls.find((tc) => tc.status === 'running')?.toolName ??
      streaming.activeToolName;
    return runningTool ? `Calling ${runningTool}…` : 'Running tool…';
  }
  if (streaming.phase === 'responding' || streaming.text.length > 0) {
    return 'Generating response…';
  }
  return 'Thinking…';
}

export interface LiveStatusBarProps {
  streaming: StreamingBuffer;
  compact?: boolean;
}

/**
 * 0ms live status strip with breathing dot, real-time ticking timer (`tabular-nums`),
 * and current execution stage label. Warm Paper / Graphite borderless design.
 */
export function LiveStatusBar({ streaming, compact = false }: LiveStatusBarProps) {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    setNowMs(Date.now());
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 100);
    return () => clearInterval(timer);
  }, [streaming.startedAt]);

  const elapsedMs = Math.max(0, nowMs - streaming.startedAt);
  const phaseLabel = formatPhaseLabel(streaming);

  return (
    <div
      data-testid="live-status-bar"
      className={`inline-flex items-center gap-2 self-start rounded-sm bg-[var(--bg-surface-soft)] text-ink-secondary ${
        compact ? 'px-2 py-1 text-[11.5px]' : 'px-2.5 py-1 text-[12px]'
      }`}
    >
      <span
        aria-hidden="true"
        className="h-1.5 w-1.5 shrink-0 rounded-full bg-running animate-pulse"
      />
      <span data-testid="live-status-phase" className="font-medium text-ink-secondary">
        {phaseLabel}
      </span>
      <span
        data-testid="live-status-timer"
        className="font-mono text-[11px] text-ink-muted tabular-nums"
      >
        {formatDurationSeconds(elapsedMs)}
      </span>
    </div>
  );
}

export interface LiveReasoningBlockProps {
  reasoning: string;
  startedAt?: number;
  endedAt?: number;
  compact?: boolean;
}

/**
 * Real-time streaming reasoning panel: expanded while streaming with auto-scroll
 * to bottom, collapsible at any time.
 */
export function LiveReasoningBlock({
  reasoning,
  startedAt,
  endedAt,
  compact = false,
}: LiveReasoningBlockProps) {
  const [expanded, setExpanded] = useState(true);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const contentRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (endedAt) return;
    const timer = setInterval(() => setNowMs(Date.now()), 200);
    return () => clearInterval(timer);
  }, [endedAt]);

  useEffect(() => {
    if (!expanded) return;
    const el = contentRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [reasoning, expanded]);

  if (!reasoning) return null;

  const durationMs =
    startedAt !== undefined ? Math.max(0, (endedAt ?? nowMs) - startedAt) : undefined;

  return (
    <div
      data-testid="live-reasoning-block"
      className="rounded-md bg-[var(--bg-surface-soft)] overflow-hidden"
    >
      <button
        type="button"
        data-testid="live-reasoning-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        className={`flex w-full items-center justify-between gap-2 text-left text-ink-muted hover:bg-[var(--bg-hover)] hover:text-ink-secondary transition-colors ${
          compact ? 'px-2.5 py-1.5 text-[11.5px]' : 'px-3 py-1.5 text-[12px]'
        }`}
      >
        <span className="inline-flex items-center gap-1.5 min-w-0">
          <Brain size={13} strokeWidth={1.5} className="shrink-0" />
          <span className="truncate">
            {endedAt ? 'Thought process' : 'Thinking…'}
          </span>
          {durationMs !== undefined && (
            <span className="font-mono text-[11px] tabular-nums text-ink-muted">
              {formatDurationSeconds(durationMs)}
            </span>
          )}
        </span>
        <ChevronDown
          size={12}
          strokeWidth={1.5}
          className={`shrink-0 transition-transform ${expanded ? 'rotate-180' : ''}`}
        />
      </button>
      {expanded && (
        <div
          ref={contentRef}
          data-testid="live-reasoning-content"
          className={`overflow-y-auto whitespace-pre-wrap break-words leading-relaxed text-ink-muted ${
            compact
              ? 'max-h-36 px-2.5 pb-2 pt-0.5 text-[11.5px]'
              : 'max-h-52 px-3 pb-2.5 pt-0.5 text-[12.5px]'
          }`}
        >
          {reasoning}
        </div>
      )}
    </div>
  );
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
  const status =
    tc.status ??
    (tc.ok === false ? 'error' : 'completed');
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
  compact,
}: {
  tool: ToolCardModel;
  compact?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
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
        onClick={() => hasDetails && setExpanded((v) => !v)}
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
            <ChevronDown
              size={12}
              strokeWidth={1.5}
              className={`text-ink-muted transition-transform ${expanded ? 'rotate-180' : ''}`}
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

export function LiveToolCallList({
  toolCalls,
  compact = false,
}: {
  toolCalls: StreamingToolCall[];
  compact?: boolean;
}) {
  if (toolCalls.length === 0) return null;
  return (
    <div data-testid="live-tool-calls" className="flex flex-col gap-1.5">
      {toolCalls.map((tc) => (
        <ToolCallCardItem
          key={tc.toolCallId}
          tool={normalizeStreamingTool(tc)}
          compact={compact}
        />
      ))}
    </div>
  );
}

export interface PersistedTurnActivityProps {
  turnKey: string;
  reasoning?: string | null;
  thinkingTokens?: number | null;
  thinkingDurationMs?: number | null;
  toolCalls?: TranscriptToolCallSummary[];
  compact?: boolean;
}

/**
 * Compact 1-line collapsible capsules for persisted turns (after turn completion
 * and on session reload):
 * - Reasoning capsule: `Thought for 4.8s ▾` or `Thought for 4.8s · 445 tokens`
 * - Tool calls capsule: `Ran 2 tools · 0.6s ▾`, expanding into individual clickable tool cards.
 */
export function PersistedTurnActivity({
  turnKey,
  reasoning,
  thinkingTokens,
  thinkingDurationMs,
  toolCalls,
  compact = false,
}: PersistedTurnActivityProps) {
  const [reasoningOpen, setReasoningOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);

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
    const parts: string[] = [];
    if (durationLabel) {
      parts.push(`Thought for ${durationLabel}`);
    } else {
      parts.push('Thought process');
    }
    if (hasThinkingTokens && !hasReasoningText) {
      parts.push(`${thinkingTokens} tokens`);
    }
    return parts.join(' · ');
  })();

  const totalToolsDurationMs =
    toolCalls?.reduce((acc, tc) => acc + (tc.durationMs ?? 0), 0) ?? 0;

  return (
    <div data-testid={`turn-activity-${turnKey}`} className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-1.5">
        {hasThinkingMeta && (
          hasReasoningText ? (
            <button
              type="button"
              data-testid={`reasoning-capsule-${turnKey}`}
              aria-expanded={reasoningOpen}
              onClick={() => setReasoningOpen((v) => !v)}
              className={`inline-flex items-center gap-1.5 rounded-sm bg-[var(--bg-surface-soft)] text-ink-muted hover:bg-[var(--bg-hover)] hover:text-ink-secondary transition-colors ${
                compact ? 'px-2 py-0.5 text-[11px]' : 'px-2.5 py-1 text-[12px]'
              }`}
            >
              <Brain size={compact ? 12 : 13} strokeWidth={1.5} />
              <span className="tabular-nums">{thinkingSummaryLabel}</span>
              <ChevronDown
                size={12}
                strokeWidth={1.5}
                className={`transition-transform ${reasoningOpen ? 'rotate-180' : ''}`}
              />
            </button>
          ) : (
            <span
              data-testid={`reasoning-capsule-${turnKey}`}
              className={`inline-flex items-center gap-1.5 rounded-sm bg-[var(--bg-surface-soft)] text-ink-muted tabular-nums ${
                compact ? 'px-2 py-0.5 text-[11px]' : 'px-2.5 py-1 text-[12px]'
              }`}
            >
              <Brain size={compact ? 12 : 13} strokeWidth={1.5} />
              <span>{thinkingSummaryLabel}</span>
            </span>
          )
        )}

        {toolCount > 0 && (
          <button
            type="button"
            data-testid={`tools-capsule-${turnKey}`}
            aria-expanded={toolsOpen}
            onClick={() => setToolsOpen((v) => !v)}
            className={`inline-flex items-center gap-1.5 rounded-sm bg-[var(--bg-surface-soft)] text-ink-muted hover:bg-[var(--bg-hover)] hover:text-ink-secondary transition-colors ${
              compact ? 'px-2 py-0.5 text-[11px]' : 'px-2.5 py-1 text-[12px]'
            }`}
          >
            <Wrench size={compact ? 12 : 13} strokeWidth={1.5} />
            <span className="tabular-nums">
              Ran {toolCount} {toolCount === 1 ? 'tool' : 'tools'}
              {totalToolsDurationMs > 0 ? ` · ${formatDurationSeconds(totalToolsDurationMs)}` : ''}
            </span>
            <ChevronDown
              size={12}
              strokeWidth={1.5}
              className={`transition-transform ${toolsOpen ? 'rotate-180' : ''}`}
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
              compact={compact}
            />
          ))}
        </div>
      )}
    </div>
  );
}
