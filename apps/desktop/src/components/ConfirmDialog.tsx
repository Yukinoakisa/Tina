import { Dialog } from '@base-ui/react/dialog';
import { AlertTriangle, X } from 'lucide-react';

export interface ConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
  loading?: boolean;
  testId?: string;
  confirmTestId?: string;
  cancelTestId?: string;
  onConfirm: () => void | Promise<void>;
}

/**
 * Clean, restrained confirmation modal rendered in the app design system
 * (never blocks Electron renderer like `window.confirm`).
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel = '确定',
  cancelLabel = '取消',
  destructive = false,
  loading = false,
  testId = 'confirm-dialog',
  confirmTestId = 'confirm-dialog-confirm-btn',
  cancelTestId = 'confirm-dialog-cancel-btn',
  onConfirm,
}: ConfirmDialogProps) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-[60] bg-[var(--scrim)] backdrop-blur-[2px]" />
        <Dialog.Popup
          data-testid={testId}
          className="fixed left-1/2 top-1/2 z-[70] w-[min(420px,90vw)] -translate-x-1/2 -translate-y-1/2 rounded-[14px] bg-elevated p-5 text-ink shadow-[var(--shadow-popover)] space-y-4"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-2">
              {destructive && (
                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-sm bg-[var(--status-error-soft)] text-danger">
                  <AlertTriangle size={15} strokeWidth={1.75} />
                </span>
              )}
              <Dialog.Title className="text-[14px] font-semibold text-ink">
                {title}
              </Dialog.Title>
            </div>
            <Dialog.Close
              aria-label="关闭确认窗口"
              disabled={loading}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink disabled:opacity-40"
            >
              <X size={15} strokeWidth={1.5} />
            </Dialog.Close>
          </div>

          <Dialog.Description className="text-[12.5px] leading-relaxed text-ink-secondary">
            {description}
          </Dialog.Description>

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              data-testid={cancelTestId}
              disabled={loading}
              onClick={() => onOpenChange(false)}
              className="rounded-sm px-3 py-1.5 text-[12.5px] text-ink-secondary hover:bg-[var(--bg-hover)] disabled:opacity-40"
            >
              {cancelLabel}
            </button>
            <button
              type="button"
              data-testid={confirmTestId}
              disabled={loading}
              onClick={() => void onConfirm()}
              className={`rounded-sm px-3.5 py-1.5 text-[12.5px] font-medium disabled:opacity-40 ${
                destructive
                  ? 'bg-danger text-white hover:opacity-90'
                  : 'bg-[var(--action-primary-bg)] text-[var(--action-primary-fg)]'
              }`}
            >
              {loading ? '处理中...' : confirmLabel}
            </button>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
