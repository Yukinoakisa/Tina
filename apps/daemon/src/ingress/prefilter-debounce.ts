import type {
  Channel,
  CoalescedInboundMessage,
  FilterRule,
  InboundMessage,
  IngressAggregateStats,
  IngressChannelStats,
  IngressForcedAction,
  IngressPrefilterOutcome,
  TriageDecision,
} from '@tina/core';

export interface ParsedChannelIngressConfig {
  secret?: string;
  appId?: string;
  appSecret?: string;
  domain?: 'feishu' | 'lark';
  debounceEnabled: boolean;
  allowMentionsBot: boolean;
  blockedConversations: string[];
  allowedConversations: string[];
  blockedKeywords: string[];
  allowedKeywords: string[];
}

export function parseChannelIngressConfig(configJson: string): ParsedChannelIngressConfig {
  let raw: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(configJson || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      raw = parsed as Record<string, unknown>;
    }
  } catch {
    raw = {};
  }

  const toStringList = (value: unknown): string[] => {
    if (Array.isArray(value)) {
      return value
        .map((v) => String(v).trim())
        .filter((v) => v.length > 0);
    }
    if (typeof value === 'string') {
      return value
        .split(/[\n,]/)
        .map((v) => v.trim())
        .filter((v) => v.length > 0);
    }
    return [];
  };

  return {
    secret: typeof raw['secret'] === 'string' && raw['secret'].trim() ? raw['secret'].trim() : undefined,
    appId: typeof raw['appId'] === 'string' && raw['appId'].trim() ? raw['appId'].trim() : undefined,
    appSecret:
      typeof raw['appSecret'] === 'string' && raw['appSecret'].trim()
        ? raw['appSecret'].trim()
        : undefined,
    domain: raw['domain'] === 'lark' ? 'lark' : 'feishu',
    debounceEnabled: raw['debounceEnabled'] !== false,
    allowMentionsBot: raw['allowMentionsBot'] !== false,
    blockedConversations: toStringList(raw['blockedConversations']),
    allowedConversations: toStringList(raw['allowedConversations']),
    blockedKeywords: toStringList(raw['blockedKeywords']),
    allowedKeywords: toStringList(raw['allowedKeywords']),
  };
}

interface PendingDebounceBucket {
  key: string;
  channelId: string;
  messages: InboundMessage[];
  forcedAction: IngressForcedAction | null;
  targetBotId: string | null;
  matchedRuleId: string | null;
  timer: ReturnType<typeof setTimeout>;
  waiters: Array<{
    resolve: (msg: CoalescedInboundMessage) => void;
  }>;
}

const DEFAULT_MAX_DEDUP_IDS = 4096;

/**
 * Stage 1 of the generic Message Proxy Gateway (zero LLM tokens):
 * - Bounded `messageId` idempotent deduplication
 * - Deterministic pre-filter rules (conversation blacklist/whitelist, keywords,
 *   `@me` force-allow, and SQLite `filter_rules`)
 * - Per-(channelId, conversationId, senderId) debounce coalescer (default 5s)
 */
export class PrefilterDebounceEngine {
  private readonly seenMessageIds = new Set<string>();
  private readonly seenOrder: string[] = [];
  private readonly statsByChannel = new Map<string, IngressChannelStats>();
  private readonly buckets = new Map<string, PendingDebounceBucket>();

  constructor(
    private readonly options?: {
      maxDedupIds?: number;
      onCoalesced?: (message: CoalescedInboundMessage) => Promise<void> | void;
    },
  ) {}

  private ensureStats(channelId: string): IngressChannelStats {
    let stats = this.statsByChannel.get(channelId);
    if (!stats) {
      stats = {
        channelId,
        received: 0,
        blocked: 0,
        deduped: 0,
        merged: 0,
        passed: 0,
        ignored: 0,
        updatedItem: 0,
        createdItem: 0,
        lastEventAt: null,
      };
      this.statsByChannel.set(channelId, stats);
    }
    return stats;
  }

  private rememberMessageId(channelId: string, messageId: string): boolean {
    const key = `${channelId}::${messageId}`;
    if (this.seenMessageIds.has(key)) {
      return false;
    }
    this.seenMessageIds.add(key);
    this.seenOrder.push(key);
    const limit = this.options?.maxDedupIds ?? DEFAULT_MAX_DEDUP_IDS;
    while (this.seenOrder.length > limit) {
      const oldest = this.seenOrder.shift();
      if (oldest) this.seenMessageIds.delete(oldest);
    }
    return true;
  }

  /**
   * Evaluates Stage 1A deterministic pre-filters with zero LLM calls.
   */
  evaluatePrefilter(
    message: InboundMessage,
    channel: Channel,
    rules: FilterRule[],
  ): IngressPrefilterOutcome {
    const stats = this.ensureStats(channel.id);
    stats.received += 1;
    stats.lastEventAt = message.receivedAt;

    if (!this.rememberMessageId(channel.id, message.messageId)) {
      stats.deduped += 1;
      return {
        action: 'deduped',
        reason: `Duplicate messageId "${message.messageId}" ignored`,
      };
    }

    const cfg = parseChannelIngressConfig(channel.configJson);
    const lowerText = message.text.toLowerCase();
    const convCandidates = [
      message.conversationId.toLowerCase(),
      ...(message.conversationName ? [message.conversationName.toLowerCase()] : []),
    ];

    // 1. Conversation blacklist always blocks
    if (
      cfg.blockedConversations.some((entry) =>
        convCandidates.includes(entry.toLowerCase()),
      )
    ) {
      stats.blocked += 1;
      return {
        action: 'blocked',
        reason: `Conversation "${message.conversationId}" is blacklisted`,
      };
    }

    // 2. Priority-ordered DB `filter_rules` drop checks
    const enabledRules = [...rules]
      .filter((r) => r.enabled)
      .sort((a, b) => a.priority - b.priority);

    for (const rule of enabledRules) {
      if (rule.action === 'drop' && matchesFilterRule(rule, message)) {
        stats.blocked += 1;
        return {
          action: 'blocked',
          reason: `Blocked by filter rule "${rule.name}"`,
          matchedRuleId: rule.id,
        };
      }
    }

    const matchedPositiveRule = enabledRules.find(
      (rule) => rule.action !== 'drop' && matchesFilterRule(rule, message),
    );
    const positiveDirective =
      matchedPositiveRule &&
      (matchedPositiveRule.action === 'create_item' ||
        matchedPositiveRule.action === 'route_bot')
        ? {
            forcedAction: matchedPositiveRule.action as IngressForcedAction,
            targetBotId: matchedPositiveRule.targetBotId ?? null,
            matchedRuleId: matchedPositiveRule.id,
          }
        : null;

    // 3. `@me` (`mentionsBot`) force-allow rule (still honoring explicit create_item / route_bot rules)
    if (message.mentionsBot && cfg.allowMentionsBot) {
      if (positiveDirective) {
        return {
          action: 'passed',
          reason: `Bot mentioned (@me) and matched rule "${matchedPositiveRule!.name}" (${positiveDirective.forcedAction})`,
          matchedRuleId: positiveDirective.matchedRuleId,
          forcedAction: positiveDirective.forcedAction,
          targetBotId: positiveDirective.targetBotId,
        };
      }
      return {
        action: 'passed',
        reason: 'Bot mentioned (@me) force-allow',
        ...(matchedPositiveRule ? { matchedRuleId: matchedPositiveRule.id } : {}),
      };
    }

    // 4. Conversation whitelist
    if (
      cfg.allowedConversations.length > 0 &&
      !cfg.allowedConversations.some((entry) =>
        convCandidates.includes(entry.toLowerCase()),
      )
    ) {
      stats.blocked += 1;
      return {
        action: 'blocked',
        reason: `Conversation "${message.conversationId}" is not in allowlist`,
      };
    }

    // 5. Blocked keywords
    const matchedBlockedKw = cfg.blockedKeywords.find((kw) =>
      lowerText.includes(kw.toLowerCase()),
    );
    if (matchedBlockedKw) {
      stats.blocked += 1;
      return {
        action: 'blocked',
        reason: `Blocked keyword matched: "${matchedBlockedKw}"`,
      };
    }

    // 6. Allowed keywords (if configured, at least one must match)
    if (
      cfg.allowedKeywords.length > 0 &&
      !cfg.allowedKeywords.some((kw) => lowerText.includes(kw.toLowerCase()))
    ) {
      stats.blocked += 1;
      return {
        action: 'blocked',
        reason: 'Message did not match any allowed keyword',
      };
    }

    // 7. Priority-ordered positive DB `filter_rules`
    if (matchedPositiveRule) {
      return {
        action: 'passed',
        reason: `Allowed by filter rule "${matchedPositiveRule.name}" (${matchedPositiveRule.action})`,
        matchedRuleId: matchedPositiveRule.id,
        ...(positiveDirective
          ? {
              forcedAction: positiveDirective.forcedAction,
              targetBotId: positiveDirective.targetBotId,
            }
          : {}),
      };
    }

    return {
      action: 'passed',
      reason: 'Passed default pre-filter',
    };
  }

  /**
   * Runs Stage 1A pre-filter and Stage 1B debounce coalescing.
   * When debounced, merges rapid messages from the same `(channelId, conversationId, senderId)`
   * and invokes `onCoalesced` once the quiet window elapses.
   */
  enqueue(input: {
    message: InboundMessage;
    channel: Channel;
    rules: FilterRule[];
    bypassDebounce?: boolean;
    onCoalesced?: (coalesced: CoalescedInboundMessage) => Promise<void> | void;
  }): {
    outcome: IngressPrefilterOutcome;
    immediateCoalesced: CoalescedInboundMessage | null;
  } {
    const prefilter = this.evaluatePrefilter(input.message, input.channel, input.rules);
    if (prefilter.action === 'blocked' || prefilter.action === 'deduped') {
      return { outcome: prefilter, immediateCoalesced: null };
    }

    const cfg = parseChannelIngressConfig(input.channel.configJson);
    const debounceMs =
      input.bypassDebounce || !cfg.debounceEnabled ? 0 : Math.max(0, input.channel.debounceMs);

    const stats = this.ensureStats(input.channel.id);

    if (debounceMs <= 0) {
      stats.passed += 1;
      const coalesced: CoalescedInboundMessage = {
        ...input.message,
        mergedCount: 1,
        mergedMessageIds: [input.message.messageId],
        ...(prefilter.forcedAction ? { forcedAction: prefilter.forcedAction } : {}),
        ...(prefilter.targetBotId !== undefined
          ? { targetBotId: prefilter.targetBotId }
          : {}),
        ...(prefilter.matchedRuleId !== undefined
          ? { matchedRuleId: prefilter.matchedRuleId }
          : {}),
      };
      return {
        outcome: prefilter,
        immediateCoalesced: coalesced,
      };
    }

    const bucketKey = `${input.channel.id}::${input.message.conversationId}::${input.message.senderId}`;
    const existing = this.buckets.get(bucketKey);

    const dispatchCallback = input.onCoalesced ?? this.options?.onCoalesced;

    if (existing) {
      clearTimeout(existing.timer);
      existing.messages.push(input.message);
      if (prefilter.forcedAction && !existing.forcedAction) {
        existing.forcedAction = prefilter.forcedAction;
        existing.targetBotId = prefilter.targetBotId ?? null;
        existing.matchedRuleId = prefilter.matchedRuleId ?? existing.matchedRuleId;
      } else if (prefilter.matchedRuleId && !existing.matchedRuleId) {
        existing.matchedRuleId = prefilter.matchedRuleId;
      }
      stats.merged += 1;
      existing.timer = setTimeout(() => {
        void this.flushBucket(bucketKey, dispatchCallback);
      }, debounceMs);
      existing.timer.unref?.();
      return {
        outcome: {
          action: 'queued',
          reason: `Coalesced into debounce window (${existing.messages.length} messages)`,
          matchedRuleId: prefilter.matchedRuleId ?? existing.matchedRuleId,
          ...(prefilter.forcedAction ?? existing.forcedAction
            ? { forcedAction: prefilter.forcedAction ?? existing.forcedAction }
            : {}),
          ...(prefilter.targetBotId ?? existing.targetBotId
            ? { targetBotId: prefilter.targetBotId ?? existing.targetBotId }
            : {}),
        },
        immediateCoalesced: null,
      };
    }

    const timer = setTimeout(() => {
      void this.flushBucket(bucketKey, dispatchCallback);
    }, debounceMs);
    timer.unref?.();

    this.buckets.set(bucketKey, {
      key: bucketKey,
      channelId: input.channel.id,
      messages: [input.message],
      forcedAction: prefilter.forcedAction ?? null,
      targetBotId: prefilter.targetBotId ?? null,
      matchedRuleId: prefilter.matchedRuleId ?? null,
      timer,
      waiters: [],
    });

    return {
      outcome: {
        action: 'queued',
        reason: `Buffered in ${debounceMs}ms debounce window`,
        matchedRuleId: prefilter.matchedRuleId,
        ...(prefilter.forcedAction ? { forcedAction: prefilter.forcedAction } : {}),
        ...(prefilter.targetBotId !== undefined
          ? { targetBotId: prefilter.targetBotId }
          : {}),
      },
      immediateCoalesced: null,
    };
  }

  private async flushBucket(
    bucketKey: string,
    callback?: (coalesced: CoalescedInboundMessage) => Promise<void> | void,
  ): Promise<CoalescedInboundMessage | null> {
    const bucket = this.buckets.get(bucketKey);
    if (!bucket) return null;
    this.buckets.delete(bucketKey);
    clearTimeout(bucket.timer);

    const first = bucket.messages[0]!;
    const last = bucket.messages[bucket.messages.length - 1]!;
    const coalesced: CoalescedInboundMessage = {
      ...first,
      text: bucket.messages.map((m) => m.text.trim()).filter(Boolean).join('\n'),
      mentionsBot: bucket.messages.some((m) => m.mentionsBot),
      receivedAt: last.receivedAt,
      mergedCount: bucket.messages.length,
      mergedMessageIds: bucket.messages.map((m) => m.messageId),
      ...(bucket.forcedAction ? { forcedAction: bucket.forcedAction } : {}),
      ...(bucket.targetBotId !== null ? { targetBotId: bucket.targetBotId } : {}),
      ...(bucket.matchedRuleId !== null ? { matchedRuleId: bucket.matchedRuleId } : {}),
    };

    const stats = this.ensureStats(bucket.channelId);
    stats.passed += 1;

    for (const waiter of bucket.waiters) {
      waiter.resolve(coalesced);
    }

    if (callback) {
      await callback(coalesced);
    }

    return coalesced;
  }

  recordTriageOutcome(channelId: string, decision: TriageDecision): void {
    const stats = this.ensureStats(channelId);
    if (decision === 'IGNORE') stats.ignored += 1;
    else if (decision === 'UPDATE_ITEM') stats.updatedItem += 1;
    else if (decision === 'NEW_ITEM') stats.createdItem += 1;
  }

  getStats(channelId?: string): IngressAggregateStats {
    const list = channelId
      ? [this.statsByChannel.get(channelId) ?? emptyChannelStats(channelId)]
      : Array.from(this.statsByChannel.values());

    const totals: IngressAggregateStats = {
      received: 0,
      blocked: 0,
      deduped: 0,
      merged: 0,
      passed: 0,
      ignored: 0,
      updatedItem: 0,
      createdItem: 0,
      byChannel: list.map((s) => ({ ...s })),
    };

    for (const entry of list) {
      totals.received += entry.received;
      totals.blocked += entry.blocked;
      totals.deduped += entry.deduped;
      totals.merged += entry.merged;
      totals.passed += entry.passed;
      totals.ignored += entry.ignored;
      totals.updatedItem += entry.updatedItem;
      totals.createdItem += entry.createdItem;
    }

    return totals;
  }

  stop(): void {
    for (const bucket of this.buckets.values()) {
      clearTimeout(bucket.timer);
    }
    this.buckets.clear();
  }
}

function emptyChannelStats(channelId: string): IngressChannelStats {
  return {
    channelId,
    received: 0,
    blocked: 0,
    deduped: 0,
    merged: 0,
    passed: 0,
    ignored: 0,
    updatedItem: 0,
    createdItem: 0,
    lastEventAt: null,
  };
}

function parseAllowlistJson(raw: string | null): string[] {
  if (!raw || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.map((v) => String(v).trim().toLowerCase()).filter(Boolean);
    }
  } catch {
    return raw
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
  }
  return [];
}

function matchesFilterRule(rule: FilterRule, message: InboundMessage): boolean {
  const senders = parseAllowlistJson(rule.senderAllowlistJson);
  const chats = parseAllowlistJson(rule.chatAllowlistJson);
  const pattern = rule.matchPattern?.trim() || null;

  // A rule with no constraints at all does not implicitly match everything unless it's allow-all
  const hasAnyConstraint = senders.length > 0 || chats.length > 0 || pattern !== null;
  if (!hasAnyConstraint) {
    return false;
  }

  if (senders.length > 0) {
    const senderCandidates = [
      message.senderId.toLowerCase(),
      ...(message.senderName ? [message.senderName.toLowerCase()] : []),
    ];
    if (!senders.some((s) => senderCandidates.includes(s))) {
      return false;
    }
  }

  if (chats.length > 0) {
    const chatCandidates = [
      message.conversationId.toLowerCase(),
      ...(message.conversationName ? [message.conversationName.toLowerCase()] : []),
    ];
    if (!chats.some((c) => chatCandidates.includes(c))) {
      return false;
    }
  }

  if (pattern) {
    try {
      const regex = new RegExp(pattern, 'i');
      if (!regex.test(message.text)) {
        return false;
      }
    } catch {
      if (!message.text.toLowerCase().includes(pattern.toLowerCase())) {
        return false;
      }
    }
  }

  return true;
}
