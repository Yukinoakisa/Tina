import type { DaemonEventEnvelope } from '@tina/core';

export interface NativeNotificationPayload {
  title: string;
  body: string;
  itemId: string;
  kind: 'needs_you' | 'circuit_breaker';
}

export interface NativeNotificationHandle {
  show(): void;
  onClick(handler: () => void): void;
}

export interface NativeNotificationFactory {
  isSupported(): boolean;
  create(payload: NativeNotificationPayload): NativeNotificationHandle;
}

export interface NotificationManagerOptions {
  notificationFactory: NativeNotificationFactory;
  onFocusAndNavigateItem: (itemId: string) => void;
}

/**
 * Pure, testable Electron desktop notification dispatcher.
 * Listens for high-priority Daemon control-plane events (`approval.created` and
 * `bot_hop.tripped`), surfaces a native OS notification, and focuses the main
 * window directly onto the corresponding Item's right-pane thread on click.
 */
export class DesktopNotificationManager {
  private readonly deliveredKeys = new Set<string>();
  private readonly maxKeys = 512;

  constructor(private readonly options: NotificationManagerOptions) {}

  handleDaemonEvent(envelope: DaemonEventEnvelope): NativeNotificationPayload | null {
    const ev = envelope.event;
    let payload: NativeNotificationPayload | null = null;
    let dedupKey: string | null = null;

    if (ev.type === 'approval.created') {
      dedupKey = `approval:${ev.approval.id}`;
      payload = {
        title: `Needs you · ${ev.approval.title}`,
        body: truncateBody(ev.approval.prompt),
        itemId: ev.approval.itemId,
        kind: ev.approval.kind === 'circuit_breaker' ? 'circuit_breaker' : 'needs_you',
      };
    } else if (ev.type === 'bot_hop.tripped') {
      dedupKey = `approval:${ev.approval.id}`;
      payload = {
        title: 'Circuit breaker tripped',
        body: truncateBody(ev.approval.title || ev.approval.prompt),
        itemId: ev.hop.itemId,
        kind: 'circuit_breaker',
      };
    }

    if (!payload || !dedupKey) {
      return null;
    }

    // Deduplicate when both `approval.created` and `bot_hop.tripped` fire for the same approval
    if (this.deliveredKeys.has(dedupKey)) {
      return null;
    }
    this.deliveredKeys.add(dedupKey);
    if (this.deliveredKeys.size > this.maxKeys) {
      const first = this.deliveredKeys.values().next().value;
      if (first) this.deliveredKeys.delete(first);
    }

    if (!this.options.notificationFactory.isSupported()) {
      return payload;
    }

    const handle = this.options.notificationFactory.create(payload);
    handle.onClick(() => {
      this.options.onFocusAndNavigateItem(payload.itemId);
    });
    handle.show();

    return payload;
  }
}

function truncateBody(raw: string, maxLen = 140): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 3).trimEnd()}...`;
}
