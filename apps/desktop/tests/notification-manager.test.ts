import { describe, expect, it, vi } from 'vitest';
import type { Approval, BotHop, DaemonEventEnvelope } from '@tina/core';
import {
  DesktopNotificationManager,
  type NativeNotificationPayload,
} from '../electron/notification-manager.js';

function makeApproval(overrides?: Partial<Approval>): Approval {
  const now = '2026-12-31T05:00:00.000Z';
  return {
    id: 'appr_1',
    itemId: 'item_deploy',
    sessionId: 'sess_1',
    botId: 'bot_tina',
    kind: 'decision',
    title: 'Approve production release',
    prompt: 'Proceed with canary deployment to 10% traffic?',
    options: [{ id: 'go', label: 'Proceed' }],
    recommendedOptionId: 'go',
    selectionMode: 'single',
    selectedOptionId: null,
    selectedOptionIds: [],
    userNote: null,
    status: 'pending',
    metadata: null,
    createdAt: now,
    resolvedAt: null,
    ...overrides,
  };
}

describe('DesktopNotificationManager (Electron native notifications)', () => {
  it('shows native OS notifications for approval.created and navigates to the Item on click', () => {
    const shown: NativeNotificationPayload[] = [];
    const clickHandlers: Array<() => void> = [];
    const navigateSpy = vi.fn();

    const manager = new DesktopNotificationManager({
      notificationFactory: {
        isSupported: () => true,
        create: (payload) => ({
          show: () => shown.push(payload),
          onClick: (handler) => clickHandlers.push(handler),
        }),
      },
      onFocusAndNavigateItem: navigateSpy,
    });

    const envelope: DaemonEventEnvelope = {
      seq: 1,
      timestamp: '2026-12-31T05:00:00.000Z',
      itemId: 'item_deploy',
      event: {
        type: 'approval.created',
        approval: makeApproval(),
      },
    };

    const result = manager.handleDaemonEvent(envelope);
    expect(result?.kind).toBe('needs_you');
    expect(shown).toHaveLength(1);
    expect(shown[0]?.title).toContain('Approve production release');
    expect(shown[0]?.itemId).toBe('item_deploy');

    // Simulate user clicking the native OS notification
    clickHandlers[0]?.();
    expect(navigateSpy).toHaveBeenCalledTimes(1);
    expect(navigateSpy).toHaveBeenCalledWith('item_deploy');
  });

  it('shows native notification on bot_hop.tripped, deduplicates shared approval IDs, and ignores unrelated events', () => {
    const shown: NativeNotificationPayload[] = [];
    const clickHandlers: Array<() => void> = [];
    const navigateSpy = vi.fn();

    const manager = new DesktopNotificationManager({
      notificationFactory: {
        isSupported: () => true,
        create: (payload) => ({
          show: () => shown.push(payload),
          onClick: (handler) => clickHandlers.push(handler),
        }),
      },
      onFocusAndNavigateItem: navigateSpy,
    });

    // Unrelated event does nothing
    expect(
      manager.handleDaemonEvent({
        seq: 1,
        timestamp: '2026-12-31T05:00:00.000Z',
        event: { type: 'daemon.heartbeat', uptimeMs: 1000 },
      }),
    ).toBeNull();
    expect(shown).toHaveLength(0);

    const approval = makeApproval({
      id: 'appr_trip_1',
      itemId: 'item_circuit',
      kind: 'circuit_breaker',
      title: 'Circuit breaker tripped: Builder -> Reviewer',
    });
    const hop: BotHop = {
      id: 'hop_1',
      itemId: 'item_circuit',
      fromBotId: 'bot_builder',
      toBotId: 'bot_reviewer',
      fromSessionId: 'sess_1',
      toSessionId: null,
      hopDepth: 7,
      tokensUsed: 0,
      cumulativeTokens: 130000,
      reason: 'Need security audit',
      status: 'tripped',
      approvalId: approval.id,
      createdAt: '2026-12-31T05:00:00.000Z',
      resolvedAt: null,
    };

    manager.handleDaemonEvent({
      seq: 2,
      timestamp: '2026-12-31T05:00:00.000Z',
      event: { type: 'bot_hop.tripped', hop, approval },
    });
    // Subsequent approval.created for the same approvalId is deduplicated
    manager.handleDaemonEvent({
      seq: 3,
      timestamp: '2026-12-31T05:00:00.000Z',
      event: { type: 'approval.created', approval },
    });

    expect(shown).toHaveLength(1);
    expect(shown[0]?.title).toBe('Circuit breaker tripped');
    expect(shown[0]?.itemId).toBe('item_circuit');

    clickHandlers[0]?.();
    expect(navigateSpy).toHaveBeenCalledWith('item_circuit');
  });
});
