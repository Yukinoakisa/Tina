import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Brain,
  Check,
  ChevronRight,
  CircleSlash,
  Loader2,
  Wrench,
  XCircle,
} from 'lucide-react';
import {
  synthesizeLegacyTurnSteps,
  type IsoTimestamp,
  type ToolCallRecord,
  type TranscriptToolCallSummary,
  type TurnStep,
  type TurnThinkingStep,
  type TurnToolsStep,
} from '@tina/core';
import {
  useOptionalTinaStore,
  type StreamingBuffer,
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

function parseIsoMs(iso: string | undefined, fallbackMs: number): number {
  if (!iso) return fallbackMs;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : fallbackMs;
}

function buildStepKey(
  sessionId: string | undefined,
  turnId: string,
  stepId: string,
): string {
  return sessionId ? `${sessionId}:${turnId}:${stepId}` : `${turnId}:${stepId}`;
}

function useStickyStepExpansion(): {
  isStepOpen: (stepKey: string) => boolean;
  toggleStep: (stepKey: string) => void;
  isToolDetailOpen: (toolDetailKey: string) => boolean;
  toggleToolDetail: (toolDetailKey: string) => void;
} {
  const store = useOptionalTinaStore();
  const [localStepOpen, setLocalStepOpen] = useState<Record<string, boolean>>({});
  const [localToolOpen, setLocalToolOpen] = useState<Record<string, boolean>>({});

  if (store) {
    return {
      isStepOpen: (stepKey: string) => Boolean(store.stepExpandedByKey[stepKey]),
      toggleStep: (stepKey: string) => store.toggleTurnStepOpen(stepKey),
      isToolDetailOpen: (toolDetailKey: string) =>
        Boolean(store.toolDetailExpandedByKey[toolDetailKey]),
      toggleToolDetail: (toolDetailKey: string) =>
        store.toggleTurnStepToolDetailOpen(toolDetailKey),
    };
  }

  return {
    isStepOpen: (stepKey: string) => Boolean(localStepOpen[stepKey]),
    toggleStep: (stepKey: string) =>
      setLocalStepOpen((prev) => ({ ...prev, [stepKey]: !prev[stepKey] })),
    isToolDetailOpen: (toolDetailKey: string) => Boolean(localToolOpen[toolDetailKey]),
    toggleToolDetail: (toolDetailKey: string) =>
      setLocalToolOpen((prev) => ({ ...prev, [toolDetailKey]: !prev[toolDetailKey] })),
  };
}

function ToolDetailBody({
  tool,
  compact,
  isLiveRunning,
}: {
  tool: ToolCallRecord;
  compact?: boolean;
  isLiveRunning?: boolean;
}) {
  const inputDetail = formatPayloadForDetail(tool.rawInput ?? tool.inputSummary);
  const outputDetail = formatPayloadForDetail(tool.rawOutput ?? tool.outputSummary);
  const hasAny = inputDetail.length > 0 || outputDetail.length > 0;

  return (
    <div
      data-testid={`tool-call-detail-${tool.toolCallId}`}
      data-tool-status={tool.status ?? (tool.ok === false ? 'error' : 'completed')}
      className={`min-w-0 max-w-full space-y-2 font-mono ${
        compact ? 'text-[11px]' : 'text-[11.5px]'
      }`}
    >
      {inputDetail && (
        <div className="min-w-0 max-w-full space-y-0.5">
          <div className="text-[10px] font-sans font-medium uppercase tracking-wide text-ink-muted">
            Input
          </div>
          <pre className="max-h-40 max-w-full overflow-x-auto overflow-y-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded-xs bg-[var(--bg-canvas)]/75 p-2 text-ink-secondary">
            {inputDetail}
          </pre>
        </div>
      )}
      {outputDetail && (
        <div className="min-w-0 max-w-full space-y-0.5">
          <div className="text-[10px] font-sans font-medium uppercase tracking-wide text-ink-muted">
            Output
          </div>
          <pre className="max-h-48 max-w-full overflow-x-auto overflow-y-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded-xs bg-[var(--bg-canvas)]/75 p-2 text-ink-secondary">
            {outputDetail}
          </pre>
        </div>
      )}
      {!outputDetail && isLiveRunning && (
        <div className="flex items-center gap-1.5 font-sans text-[11px] text-ink-muted">
          <Loader2 size={11} strokeWidth={1.75} className="animate-spin text-running" />
          <span>工具执行中…</span>
        </div>
      )}
      {!outputDetail && !isLiveRunning && tool.status === 'interrupted' && (
        <div className="flex items-center gap-1.5 font-sans text-[11px] text-needs-you">
          <CircleSlash size={11} strokeWidth={1.75} className="shrink-0" />
          <span>工具执行已中断</span>
        </div>
      )}
      {!hasAny && !isLiveRunning && tool.status !== 'interrupted' && (
        <div className="font-sans text-[11px] text-ink-muted">无入参或输出详情</div>
      )}
    </div>
  );
}

function MultiToolSubItem({
  tool,
  expanded,
  onToggle,
  compact,
  isLive,
  nowMs,
}: {
  tool: ToolCallRecord;
  expanded: boolean;
  onToggle: () => void;
  compact?: boolean;
  isLive: boolean;
  nowMs: number;
}) {
  const status = tool.status ?? (tool.ok === false ? 'error' : 'completed');
  const isRunning = isLive && status === 'running';
  const inputDetail = formatPayloadForDetail(tool.rawInput ?? tool.inputSummary);
  const outputDetail = formatPayloadForDetail(tool.rawOutput ?? tool.outputSummary);
  const hasDetails = inputDetail.length > 0 || outputDetail.length > 0 || isRunning;

  const displayDurationMs =
    isRunning && tool.startedAt
      ? Math.max(0, nowMs - parseIsoMs(tool.startedAt, nowMs))
      : tool.durationMs;

  return (
    <div
      data-testid={`tool-call-card-${tool.toolCallId}`}
      data-tool-status={status}
      className="w-full max-w-full min-w-0 rounded-md bg-[var(--bg-surface-soft)] overflow-hidden transition-colors"
    >
      <button
        type="button"
        disabled={!hasDetails}
        aria-expanded={hasDetails ? expanded : undefined}
        onClick={() => hasDetails && onToggle()}
        className={`flex w-full max-w-full min-w-0 overflow-hidden items-center justify-between gap-2 text-left transition-colors ${
          hasDetails ? 'hover:bg-[var(--bg-hover)] cursor-pointer' : 'cursor-default'
        } ${compact ? 'px-2.5 py-1.5 text-[11.5px]' : 'px-3 py-1.5 text-[12px]'}`}
      >
        <span className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
          {isRunning ? (
            <Loader2
              size={12}
              strokeWidth={1.75}
              className="shrink-0 animate-spin text-running"
            />
          ) : status === 'error' || tool.ok === false ? (
            <XCircle size={12} strokeWidth={1.75} className="shrink-0 text-danger" />
          ) : status === 'interrupted' ? (
            <CircleSlash
              size={12}
              strokeWidth={1.75}
              data-testid={`tool-icon-interrupted-${tool.toolCallId}`}
              className="shrink-0 text-needs-you"
            />
          ) : (
            <Check
              size={12}
              strokeWidth={2}
              data-testid={`tool-icon-completed-${tool.toolCallId}`}
              className="shrink-0 text-done"
            />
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
          {status === 'interrupted' && (
            <span className="text-[10.5px] font-medium text-needs-you">已中断</span>
          )}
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
          className={`min-w-0 max-w-full overflow-hidden border-t border-[var(--border-subtle)] ${
            compact ? 'px-2.5 py-2' : 'px-3 py-2'
          }`}
        >
          <ToolDetailBody tool={tool} compact={compact} isLiveRunning={isRunning} />
        </div>
      )}
    </div>
  );
}

function ThinkingStepRow({
  step,
  stepKey,
  expanded,
  onToggle,
  compact,
  isLive,
  nowMs,
}: {
  step: TurnThinkingStep;
  stepKey: string;
  expanded: boolean;
  onToggle: () => void;
  compact: boolean;
  isLive: boolean;
  nowMs: number;
}) {
  const contentRef = useRef<HTMLDivElement | null>(null);
  const isRunning = isLive && step.status === 'running';
  const hasContent = step.content.trim().length > 0;
  const hasTokens =
    typeof step.thinkingTokens === 'number' && step.thinkingTokens > 0;
  const isInterrupted = step.status === 'interrupted';

  const durationMs = (() => {
    if (isRunning) {
      return Math.max(0, nowMs - parseIsoMs(step.startedAt, nowMs));
    }
    if (typeof step.durationMs === 'number' && Number.isFinite(step.durationMs)) {
      return step.durationMs;
    }
    if (step.endedAt) {
      const startMs = parseIsoMs(step.startedAt, 0);
      const endMs = parseIsoMs(step.endedAt, 0);
      if (endMs > startMs) return endMs - startMs;
    }
    return undefined;
  })();

  useEffect(() => {
    if (!expanded || !isRunning) return;
    const el = contentRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [step.content, expanded, isRunning]);

  const rowSizeClass = compact
    ? 'px-2 py-0.5 text-[11.5px]'
    : 'px-2.5 py-1 text-[12px]';

  const labelContent = (
    <>
      <span className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
        {isRunning ? (
          <span
            aria-hidden="true"
            className="h-1.5 w-1.5 shrink-0 rounded-full bg-running animate-pulse"
          />
        ) : (
          <Brain
            size={compact ? 11.5 : 12.5}
            strokeWidth={1.5}
            className="shrink-0 text-ink-muted"
          />
        )}
        <span className="flex-1 min-w-0 truncate text-left font-medium">
          {isRunning ? '正在思考…' : '思考'}
        </span>
      </span>

      <span className="flex shrink-0 items-center gap-1">
        <span className="inline-flex shrink-0 items-center">
          {durationMs !== undefined && (
            <>
              {isRunning ? (
                <span className="sr-only"> </span>
              ) : null}
              <span className="shrink-0 font-mono text-[11px] text-ink-muted tabular-nums">
                {isRunning
                  ? formatDurationSeconds(durationMs)
                  : ` · ${formatDurationSeconds(durationMs)}`}
              </span>
            </>
          )}
          {hasTokens && !hasContent && (
            <span className="shrink-0 font-mono text-[11px] text-ink-muted tabular-nums">
              {` · ${step.thinkingTokens} tokens`}
            </span>
          )}
          {isInterrupted && (
            <span className="shrink-0 text-[11px] text-ink-muted">
              {' · 已中断'}
            </span>
          )}
        </span>
        {hasContent ? (
          <ChevronRight
            size={12}
            strokeWidth={1.75}
            className={`shrink-0 text-ink-muted transition-transform ${
              expanded ? 'rotate-90' : ''
            }`}
          />
        ) : (
          <ChevronRight
            size={12}
            strokeWidth={1.75}
            className="shrink-0 text-ink-muted/40"
          />
        )}
      </span>
    </>
  );

  return (
    <div
      data-testid={`turn-step-${step.id}`}
      data-step-key={stepKey}
      data-step-kind="thinking"
      data-step-status={step.status}
      className="flex w-full max-w-full min-w-0 flex-col items-start gap-1 overflow-hidden"
    >
      {hasContent ? (
        <button
          type="button"
          data-testid={`step-toggle-${step.id}`}
          aria-expanded={expanded}
          onClick={onToggle}
          className={`flex w-full max-w-full min-w-0 overflow-hidden items-center justify-between gap-2 rounded-sm bg-[var(--bg-surface-soft)] text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink transition-colors cursor-pointer ${rowSizeClass}`}
        >
          {labelContent}
        </button>
      ) : (
        <div
          data-testid={`step-row-${step.id}`}
          className={`flex w-full max-w-full min-w-0 overflow-hidden items-center justify-between gap-2 rounded-sm bg-[var(--bg-surface-soft)] text-ink-muted ${rowSizeClass}`}
        >
          {labelContent}
        </div>
      )}

      {expanded && hasContent && (
        <div
          ref={contentRef}
          data-testid={`step-detail-${step.id}`}
          className={`w-full max-w-full min-w-0 overflow-y-auto overflow-x-hidden whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded-md bg-[var(--bg-surface-soft)] leading-relaxed text-ink-secondary ${
            compact
              ? 'max-h-36 px-2.5 py-2 text-[11.5px]'
              : 'max-h-52 px-3.5 py-2.5 text-[12.5px]'
          }`}
        >
          {step.content}
        </div>
      )}
    </div>
  );
}

function ToolsStepRow({
  step,
  stepKey,
  expanded,
  onToggle,
  isToolDetailOpen,
  toggleToolDetail,
  compact,
  isLive,
  nowMs,
}: {
  step: TurnToolsStep;
  stepKey: string;
  expanded: boolean;
  onToggle: () => void;
  isToolDetailOpen: (toolDetailKey: string) => boolean;
  toggleToolDetail: (toolDetailKey: string) => void;
  compact: boolean;
  isLive: boolean;
  nowMs: number;
}) {
  const calls = step.toolCalls;
  const count = calls.length;
  const singleTool = count === 1 ? calls[0]! : null;
  const runningTool = isLive
    ? calls.find((tc) => tc.status === 'running')
    : undefined;
  const failedCount = calls.filter(
    (tc) => tc.status === 'error' || tc.ok === false,
  ).length;
  const interruptedCount = calls.filter((tc) => tc.status === 'interrupted').length;
  const isInterrupted = step.status === 'interrupted' || interruptedCount > 0;
  const isRunning = Boolean(runningTool) || (isLive && step.status === 'running');

  const durationMs = (() => {
    if (isRunning) {
      return Math.max(0, nowMs - parseIsoMs(step.startedAt, nowMs));
    }
    if (singleTool && typeof singleTool.durationMs === 'number') {
      return singleTool.durationMs;
    }
    if (typeof step.durationMs === 'number' && step.durationMs > 0) {
      return step.durationMs;
    }
    const sum = calls.reduce((acc, tc) => acc + (tc.durationMs ?? 0), 0);
    if (sum > 0) return sum;
    return typeof step.durationMs === 'number' ? step.durationMs : undefined;
  })();

  const rowSizeClass = compact
    ? 'px-2 py-0.5 text-[11.5px]'
    : 'px-2.5 py-1 text-[12px]';

  return (
    <div
      data-testid={`turn-step-${step.id}`}
      data-step-key={stepKey}
      data-step-kind="tools"
      data-step-status={step.status}
      className="flex w-full max-w-full min-w-0 flex-col items-start gap-1 overflow-hidden"
    >
      <button
        type="button"
        data-testid={`step-toggle-${step.id}`}
        aria-expanded={expanded}
        onClick={onToggle}
        className={`flex w-full max-w-full min-w-0 overflow-hidden items-center justify-between gap-2 rounded-sm bg-[var(--bg-surface-soft)] text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink transition-colors cursor-pointer ${rowSizeClass}`}
      >
        <span className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
          {isRunning ? (
            <Loader2
              size={compact ? 11.5 : 12.5}
              strokeWidth={1.75}
              className="shrink-0 animate-spin text-running"
            />
          ) : failedCount > 0 ? (
            <XCircle
              size={compact ? 11.5 : 12.5}
              strokeWidth={1.75}
              className="shrink-0 text-danger"
            />
          ) : isInterrupted ? (
            <CircleSlash
              size={compact ? 11.5 : 12.5}
              strokeWidth={1.75}
              className="shrink-0 text-needs-you"
            />
          ) : (
            <Wrench
              size={compact ? 11.5 : 12.5}
              strokeWidth={1.5}
              className="shrink-0 text-ink-muted"
            />
          )}

          <span className="flex-1 min-w-0 truncate text-left">
            <span className="font-medium">工具调用</span>
            <span className="text-ink-muted">{' · '}</span>
            {singleTool ? (
              <>
                <span className="font-mono font-medium text-ink">
                  {singleTool.toolName}
                </span>
                {singleTool.inputSummary && (
                  <>
                    <span className="sr-only"> </span>
                    <span className="ml-1 font-mono text-[11px] text-ink-muted">
                      {singleTool.inputSummary}
                    </span>
                  </>
                )}
              </>
            ) : runningTool ? (
              <>
                <span className="font-mono font-medium text-ink">
                  {runningTool.toolName}
                </span>
                <span className="text-ink-muted">
                  {` (${count} 个工具)`}
                </span>
              </>
            ) : (
              <span>{`${count} 个工具`}</span>
            )}
          </span>
        </span>

        <span className="flex shrink-0 items-center gap-1">
          <span className="inline-flex shrink-0 items-center">
            {singleTool && failedCount > 0 && (
              <span className="shrink-0 text-danger">{' · 失败'}</span>
            )}
            {!singleTool && failedCount > 0 && (
              <span className="shrink-0 text-danger">{` · ${failedCount} 失败`}</span>
            )}
            {isInterrupted && (
              <span className="shrink-0 text-[11px] font-medium text-needs-you">
                {' · 已中断'}
              </span>
            )}
            {durationMs !== undefined && (
              <span className="shrink-0 font-mono text-[11px] text-ink-muted tabular-nums">
                {` · ${formatDurationSeconds(durationMs)}`}
              </span>
            )}
          </span>
          <ChevronRight
            size={12}
            strokeWidth={1.75}
            className={`shrink-0 text-ink-muted transition-transform ${
              expanded ? 'rotate-90' : ''
            }`}
          />
        </span>
      </button>

      {expanded && singleTool && (
        <div
          data-testid={`step-detail-${step.id}`}
          className={`w-full max-w-full min-w-0 overflow-hidden rounded-md bg-[var(--bg-surface-soft)] ${
            compact ? 'px-2.5 py-2' : 'px-3 py-2.5'
          }`}
        >
          <ToolDetailBody
            tool={singleTool}
            compact={compact}
            isLiveRunning={isLive && singleTool.status === 'running'}
          />
        </div>
      )}

      {expanded && !singleTool && calls.length > 1 && (
        <div
          data-testid={`step-detail-${step.id}`}
          className="flex w-full max-w-full min-w-0 flex-col gap-1 overflow-hidden pl-2.5 border-l border-[var(--border-subtle)]"
        >
          <div
            data-testid={`step-tools-list-${step.id}`}
            className="flex min-w-0 max-w-full flex-col gap-1"
          >
            {calls.map((tc) => {
              const detailKey = `${stepKey}:${tc.toolCallId}`;
              return (
                <MultiToolSubItem
                  key={tc.toolCallId}
                  tool={tc}
                  expanded={isToolDetailOpen(detailKey)}
                  onToggle={() => toggleToolDetail(detailKey)}
                  compact={compact}
                  isLive={isLive}
                  nowMs={nowMs}
                />
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

function TurnStepsTimeline({
  sessionId,
  turnId,
  steps,
  compact,
  isLive,
  nowMs,
}: {
  sessionId?: string;
  turnId: string;
  steps: readonly TurnStep[];
  compact: boolean;
  isLive: boolean;
  nowMs: number;
}) {
  const { isStepOpen, toggleStep, isToolDetailOpen, toggleToolDetail } =
    useStickyStepExpansion();

  return (
    <>
      {steps.map((step) => {
        const stepKey = buildStepKey(sessionId, turnId, step.id);
        const expanded = isStepOpen(stepKey);

        if (step.kind === 'thinking') {
          return (
            <ThinkingStepRow
              key={step.id}
              step={step}
              stepKey={stepKey}
              expanded={expanded}
              onToggle={() => toggleStep(stepKey)}
              compact={compact}
              isLive={isLive}
              nowMs={nowMs}
            />
          );
        }

        return (
          <ToolsStepRow
            key={step.id}
            step={step}
            stepKey={stepKey}
            expanded={expanded}
            onToggle={() => toggleStep(stepKey)}
            isToolDetailOpen={isToolDetailOpen}
            toggleToolDetail={toggleToolDetail}
            compact={compact}
            isLive={isLive}
            nowMs={nowMs}
          />
        );
      })}
    </>
  );
}

export interface LiveTurnActivityProps {
  sessionId?: string;
  streaming: StreamingBuffer;
  compact?: boolean;
}

/**
 * Chronological per-step live turn timeline:
 * - Before first real chunk arrives: renders 1 compact placeholder row (`正在思考… 0.1s`)
 * - Once real reasoning / tool_call events arrive: seamlessly replaces placeholder with
 *   real interleaved step rows (1 row per step, collapsed by default, sticky per-step expansion)
 */
export function LiveTurnActivity({
  sessionId,
  streaming,
  compact = false,
}: LiveTurnActivityProps) {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const steps = streaming.steps ?? [];
  const hasSteps = steps.length > 0;
  const hasRunningStep = steps.some(
    (s) =>
      s.status === 'running' ||
      (s.kind === 'tools' && s.toolCalls.some((tc) => tc.status === 'running')),
  );
  const showPlaceholder =
    !hasSteps &&
    (streaming.phase === 'starting' ||
      streaming.phase === 'thinking' ||
      (streaming.phase === 'responding' && streaming.text.length === 0));
  const needsLiveTick = showPlaceholder || hasRunningStep;

  useEffect(() => {
    if (!needsLiveTick) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 100);
    return () => clearInterval(timer);
  }, [needsLiveTick, streaming.startedAt]);

  if (!showPlaceholder && !hasSteps) {
    return null;
  }

  const placeholderLabel =
    streaming.phase === 'responding' && streaming.text.length === 0
      ? '正在生成回答…'
      : '正在思考…';
  const placeholderElapsedMs = Math.max(0, nowMs - streaming.startedAt);
  const rowSizeClass = compact
    ? 'px-2 py-0.5 text-[11.5px]'
    : 'px-2.5 py-1 text-[12px]';

  return (
    <div
      data-testid="live-turn-activity"
      className="flex w-full max-w-full min-w-0 flex-col gap-1 overflow-hidden"
    >
      {showPlaceholder ? (
        <div
          data-testid="live-status-bar"
          className={`flex w-full max-w-full min-w-0 overflow-hidden items-center justify-between gap-2 rounded-sm bg-[var(--bg-surface-soft)] text-ink-secondary ${rowSizeClass}`}
        >
          <span className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
            <span
              aria-hidden="true"
              className="h-1.5 w-1.5 shrink-0 rounded-full bg-running animate-pulse"
            />
            <span data-testid="live-status-phase" className="flex-1 min-w-0 truncate font-medium">
              {placeholderLabel}
            </span>
          </span>
          <span
            data-testid="live-status-timer"
            className="shrink-0 font-mono text-[11px] text-ink-muted tabular-nums"
          >
            {formatDurationSeconds(placeholderElapsedMs)}
          </span>
        </div>
      ) : (
        <TurnStepsTimeline
          sessionId={sessionId}
          turnId={streaming.turnId}
          steps={steps}
          compact={compact}
          isLive
          nowMs={nowMs}
        />
      )}
    </div>
  );
}

export interface PersistedTurnActivityProps {
  sessionId?: string;
  turnId?: string;
  turnKey: string;
  steps?: TurnStep[];
  reasoning?: string | null;
  thinkingTokens?: number | null;
  thinkingDurationMs?: number | null;
  toolCalls?: TranscriptToolCallSummary[];
  timestamp?: IsoTimestamp;
  aborted?: boolean;
  interrupted?: boolean;
  compact?: boolean;
}

/**
 * Chronological per-step timeline for persisted turns (after turn completion
 * and on session reload). Falls back cleanly to `[thinking?, tools?]` for
 * legacy JSONL turns that predate structured `steps`, and shares the exact
 * sticky expansion state key (`${sessionId}:${turnId}:${stepId}`) with live streaming.
 */
export function PersistedTurnActivity({
  sessionId,
  turnId,
  turnKey,
  steps,
  reasoning,
  thinkingTokens,
  thinkingDurationMs,
  toolCalls,
  timestamp,
  aborted,
  interrupted,
  compact = false,
}: PersistedTurnActivityProps) {
  const effectiveSteps = useMemo<TurnStep[]>(() => {
    if (Array.isArray(steps) && steps.length > 0) {
      return steps;
    }
    return synthesizeLegacyTurnSteps({
      reasoning,
      thinkingTokens,
      thinkingDurationMs,
      toolCalls,
      timestamp,
      aborted,
      interrupted,
    });
  }, [
    steps,
    reasoning,
    thinkingTokens,
    thinkingDurationMs,
    toolCalls,
    timestamp,
    aborted,
    interrupted,
  ]);

  if (effectiveSteps.length === 0) return null;

  return (
    <div
      data-testid={`turn-activity-${turnKey}`}
      className="flex w-full max-w-full min-w-0 flex-col gap-1 overflow-hidden"
    >
      <TurnStepsTimeline
        sessionId={sessionId}
        turnId={turnId ?? turnKey}
        steps={effectiveSteps}
        compact={compact}
        isLive={false}
        nowMs={0}
      />
    </div>
  );
}
