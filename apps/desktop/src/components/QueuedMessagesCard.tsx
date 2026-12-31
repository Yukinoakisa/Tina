import { Clock, Paperclip, X, Zap } from 'lucide-react';
import type { QueuedMessage } from '@tina/core';

export interface QueuedMessagesCardProps {
  queue: readonly QueuedMessage[];
  onInterruptNow: (queueId: string) => void;
  onRemove: (queueId: string) => void;
  compact?: boolean;
  testIdPrefix?: string;
}

/**
 * Borderless tonal-plane lightweight pending queue card anchored directly above
 * the composer. Completely hidden (zero layout footprint) when the queue is empty.
 */
export function QueuedMessagesCard({
  queue,
  onInterruptNow,
  onRemove,
  compact = false,
  testIdPrefix = 'queued-messages',
}: QueuedMessagesCardProps) {
  if (queue.length === 0) {
    return null;
  }

  return (
    <section
      data-testid={`${testIdPrefix}-card`}
      aria-label={`排队中 · ${queue.length} 条`}
      className={`w-full max-w-full min-w-0 overflow-hidden rounded-[12px] bg-[var(--bg-surface-soft)] ${
        compact ? 'px-2.5 py-1.5 space-y-1' : 'px-3 py-2 space-y-1'
      }`}
    >
      <div
        data-testid={`${testIdPrefix}-header`}
        className={`flex items-center gap-1.5 px-1 font-medium text-ink-secondary tabular-nums ${
          compact ? 'text-[11px]' : 'text-[11.5px]'
        }`}
      >
        <Clock size={compact ? 11 : 12} strokeWidth={1.6} className="shrink-0 text-ink-muted" />
        <span>{`排队中 · ${queue.length} 条`}</span>
      </div>

      <ul className="min-w-0 max-w-full space-y-0.5">
        {queue.map((item, idx) => {
          const singleLine = item.content.replace(/\s+/g, ' ').trim();
          const attachmentCount = item.attachments?.length ?? 0;

          return (
            <li
              key={item.queueId}
              data-testid={`${testIdPrefix}-item-${item.queueId}`}
              className={`group flex min-w-0 max-w-full overflow-hidden items-center justify-between gap-2 rounded-[8px] transition-colors hover:bg-[var(--bg-hover)] ${
                compact ? 'px-1.5 py-1' : 'px-2 py-1'
              }`}
            >
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                <span className="shrink-0 font-mono text-[10.5px] text-ink-muted tabular-nums">
                  {idx + 1}.
                </span>
                <span
                  title={item.content}
                  className={`min-w-0 flex-1 truncate text-ink ${
                    compact ? 'text-[12px]' : 'text-[12.5px]'
                  }`}
                >
                  {singleLine || (attachmentCount > 0 ? '仅附件消息' : '')}
                </span>
                {attachmentCount > 0 && (
                  <span
                    data-testid={`${testIdPrefix}-attachments-${item.queueId}`}
                    title={`${attachmentCount} 个附件`}
                    className="inline-flex shrink-0 items-center gap-0.5 rounded-xs bg-surface px-1.5 py-0.5 text-[10.5px] text-ink-muted tabular-nums"
                  >
                    <Paperclip size={10} strokeWidth={1.6} />
                    <span>{attachmentCount}</span>
                  </span>
                )}
              </div>

              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  data-testid={`${testIdPrefix}-interrupt-${item.queueId}`}
                  onClick={() => onInterruptNow(item.queueId)}
                  title="中断当前生成并立即发送这条消息"
                  className={`inline-flex items-center gap-1 rounded-[6px] bg-surface font-medium text-ink shadow-[var(--shadow-card)] hover:bg-[var(--bg-elevated)] transition-colors ${
                    compact ? 'px-1.5 py-0.5 text-[11px]' : 'px-2 py-0.5 text-[11.5px]'
                  }`}
                >
                  <Zap size={compact ? 10 : 11} strokeWidth={1.8} className="shrink-0 text-accent" />
                  <span>立即插队</span>
                </button>
                <button
                  type="button"
                  data-testid={`${testIdPrefix}-remove-${item.queueId}`}
                  onClick={() => onRemove(item.queueId)}
                  aria-label={`移除排队消息 ${idx + 1}`}
                  title="移出队列"
                  className={`inline-flex items-center gap-0.5 rounded-[6px] text-ink-muted hover:bg-[var(--bg-active)] hover:text-ink transition-colors ${
                    compact ? 'px-1.5 py-0.5 text-[11px]' : 'px-1.5 py-0.5 text-[11.5px]'
                  }`}
                >
                  <X size={compact ? 11 : 12} strokeWidth={1.6} />
                  <span>移除</span>
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
