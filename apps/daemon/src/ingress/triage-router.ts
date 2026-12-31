import {
  TINA_SYSTEM_BOT_ID,
  type CoalescedInboundMessage,
  type HarnessId,
  type Item,
  type TriageDecision,
  type TriageResult,
} from '@tina/core';
import type { DaemonEventBus } from '../services/registry.js';
import { makeId, type TinaStore } from '../storage/sqlite-store.js';
import type { TranscriptStore } from '../storage/transcript-store.js';

export interface TriageClassification {
  decision: TriageDecision;
  reason: string;
  matchedItemId?: string | null;
  suggestedTitle?: string | null;
  replyDraft?: string | null;
}

export type TriageClassifierFn = (
  message: CoalescedInboundMessage,
  activeItems: Item[],
) => Promise<TriageClassification> | TriageClassification;

export interface TriageRouterDeps {
  store: TinaStore;
  transcripts: TranscriptStore;
  eventBus: DaemonEventBus;
  classifier?: TriageClassifierFn;
}

const NOISE_EXACT_SET = new Set([
  'ok',
  'okay',
  'k',
  'kk',
  'yes',
  'no',
  'yep',
  'nope',
  'thanks',
  'thx',
  'ty',
  'thank you',
  'np',
  'cool',
  'nice',
  'great',
  'good',
  'lol',
  'haha',
  'hahaha',
  '+1',
  '👍',
  '👌',
  '😂',
  '🎉',
  '收到',
  '好的',
  '好',
  '嗯',
  '嗯嗯',
  '行',
  '明白',
  '了解',
  '谢谢',
  '感谢',
  '辛苦了',
  '早安',
  '晚安',
  '哈哈',
  '哈哈哈',
  '没问题',
]);

const ACTIONABLE_PATTERN =
  /\?|？|\b(bug|fix|error|fail|crash|issue|urgent|blocker|please|help|need|review|deploy|release|build|test|check|update|create|add|remove|investigate|feature|pr|mr|todo|task)\b|(请|帮忙|修复|排查|报错|异常|失败|阻塞|紧急|需求|上线|发布|评审|检查|更新|新增|问题)/i;

const STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'from',
  'that',
  'this',
  'have',
  'will',
  'into',
  'about',
  'please',
  'check',
  'update',
  'issue',
  'item',
  'task',
]);

function extractSignificantTokens(text: string): string[] {
  const matches = text.toLowerCase().match(/[a-z0-9_]{3,}|[\u4e00-\u9fa5]{2,}/g) ?? [];
  return Array.from(new Set(matches.filter((t) => !STOP_WORDS.has(t))));
}

function isLowSignalNoise(msg: CoalescedInboundMessage): boolean {
  const normalized = msg.text
    .replace(/[!！.。~～,\s]+/g, ' ')
    .trim()
    .toLowerCase();

  if (!normalized) return true;
  if (NOISE_EXACT_SET.has(normalized)) return true;

  // Short non-actionable chatter without @bot mention
  if (!msg.mentionsBot && normalized.length <= 6 && !ACTIONABLE_PATTERN.test(msg.text)) {
    return true;
  }

  return false;
}

function deriveItemTitle(text: string, fallbackChannelName?: string | null): string {
  const firstLine =
    text
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? '';
  const cleaned = firstLine
    .replace(/^@[\w.-]+\s*/u, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) {
    return fallbackChannelName ? `Inbound · ${fallbackChannelName}` : 'Inbound request';
  }
  if (cleaned.length <= 68) return cleaned;
  return `${cleaned.slice(0, 65).trimEnd()}...`;
}

/**
 * Deterministic lightweight triage classifier (zero external CLI dependency).
 * Routes into IGNORE, UPDATE_ITEM, or NEW_ITEM with concise plain-text replyDraft.
 */
export function deterministicTriageClassify(
  message: CoalescedInboundMessage,
  activeItems: Item[],
): TriageClassification {
  // 1. Explicit `#item_<id>` reference always updates that Item
  const explicitMatch = /#(item_[a-zA-Z0-9_-]+)/.exec(message.text);
  if (explicitMatch?.[1]) {
    const matched = activeItems.find((i) => i.id === explicitMatch[1]);
    if (matched) {
      return {
        decision: 'UPDATE_ITEM',
        reason: `Explicitly referenced #${matched.id}`,
        matchedItemId: matched.id,
      };
    }
  }

  // 2. Low-signal noise check (when not explicitly referencing an Item)
  if (isLowSignalNoise(message)) {
    return {
      decision: 'IGNORE',
      reason: 'Low-signal chatter or acknowledgement ignored',
      matchedItemId: null,
      replyDraft: null,
    };
  }

  // 3. Same channel + conversation binding to an existing active Item
  const bySource = activeItems.find(
    (item) =>
      item.sourceChannel === message.channelId &&
      item.sourceRef === message.conversationId,
  );
  if (bySource) {
    return {
      decision: 'UPDATE_ITEM',
      reason: `Matched active Item "${bySource.title}" by source conversation`,
      matchedItemId: bySource.id,
    };
  }

  // 4. Title / keyword overlap with active Items
  const msgLower = message.text.toLowerCase();
  const msgTokens = new Set(extractSignificantTokens(message.text));
  let bestItem: Item | null = null;
  let bestScore = 0;

  for (const item of activeItems) {
    const titleLower = item.title.trim().toLowerCase();
    if (titleLower.length >= 4 && msgLower.includes(titleLower)) {
      bestItem = item;
      bestScore = 100;
      break;
    }
    const titleTokens = extractSignificantTokens(item.title);
    if (titleTokens.length === 0) continue;
    let overlap = 0;
    for (const token of titleTokens) {
      if (msgTokens.has(token)) overlap += 1;
    }
    if (overlap >= 2 && overlap > bestScore) {
      bestScore = overlap;
      bestItem = item;
    }
  }

  if (bestItem) {
    return {
      decision: 'UPDATE_ITEM',
      reason: `Matched active Item "${bestItem.title}" by topic overlap`,
      matchedItemId: bestItem.id,
    };
  }

  // 5. Actionable or @bot message becomes a new Item under Tina
  if (message.mentionsBot || ACTIONABLE_PATTERN.test(message.text) || message.text.trim().length >= 12) {
    return {
      decision: 'NEW_ITEM',
      reason: message.mentionsBot
        ? 'Bot mentioned with new actionable request'
        : 'New actionable inbound message',
      suggestedTitle: deriveItemTitle(message.text, message.conversationName),
    };
  }

  return {
    decision: 'IGNORE',
    reason: 'Non-actionable short inbound message',
    matchedItemId: null,
    replyDraft: null,
  };
}

function buildPlainTextReplyDraft(
  decision: TriageDecision,
  item: Item | null,
  senderName?: string | null,
): string | null {
  if (decision === 'IGNORE' || !item) return null;
  const greeting = senderName?.trim() ? `${senderName.trim()}, ` : '';
  if (decision === 'NEW_ITEM') {
    return `${greeting}got it — tracked under "${item.title}" (${item.id}). I will follow up with progress shortly.`;
  }
  return `${greeting}thanks for the update — added your latest note to "${item.title}" (${item.id}).`;
}

/**
 * Stage 2 of the Message Proxy Gateway: background lightweight Triage Router.
 *
 * Strict UX invariant:
 * - NEVER creates any left-sidebar Bot or `bot_main` / `direct` proxy session.
 * - Routes `UPDATE_ITEM` and `NEW_ITEM` exclusively into Item-scoped right-pane
 *   `item_primary` threads owned by Tina (`TINA_SYSTEM_BOT_ID`).
 */
export class TriageRouter {
  private readonly recentResults: TriageResult[] = [];
  private readonly maxRecent = 100;

  constructor(private readonly deps: TriageRouterDeps) {}

  listRecent(filter?: { channelId?: string; limit?: number }): TriageResult[] {
    const filtered = filter?.channelId
      ? this.recentResults.filter((r) => r.channelId === filter.channelId)
      : this.recentResults;
    const limit = filter?.limit ?? 30;
    return filtered.slice(0, limit);
  }

  private recordRecent(result: TriageResult): void {
    this.recentResults.unshift(result);
    if (this.recentResults.length > this.maxRecent) {
      this.recentResults.pop();
    }
  }

  async route(message: CoalescedInboundMessage): Promise<TriageResult> {
    const allItems = this.deps.store.listItems();
    const activeItems = allItems.filter(
      (i) => i.status === 'needs_you' || i.status === 'in_progress' || i.status === 'waiting',
    );

    const processedAt = new Date().toISOString();
    const forcedAction = message.forcedAction ?? null;
    const matchedRuleId = message.matchedRuleId ?? null;

    let classification: TriageClassification;
    let resolvedBotId = TINA_SYSTEM_BOT_ID;
    let resolvedBotName = 'Tina';
    let routeFallbackUsed = false;

    if (forcedAction === 'create_item') {
      classification = {
        decision: 'NEW_ITEM',
        reason: matchedRuleId
          ? `Forced NEW_ITEM by filter rule ${matchedRuleId}`
          : 'Forced NEW_ITEM by filter rule (create_item)',
        suggestedTitle: deriveItemTitle(message.text, message.conversationName),
      };
    } else if (forcedAction === 'route_bot') {
      const requestedBot = message.targetBotId
        ? this.deps.store.getBot(message.targetBotId)
        : null;
      if (requestedBot) {
        resolvedBotId = requestedBot.id;
        resolvedBotName = requestedBot.name;
      } else {
        routeFallbackUsed = Boolean(message.targetBotId);
        const fallbackTina = this.deps.store.getBot(TINA_SYSTEM_BOT_ID);
        resolvedBotId = fallbackTina?.id ?? TINA_SYSTEM_BOT_ID;
        resolvedBotName = fallbackTina?.name ?? 'Tina';
      }

      // Honor explicit `#item_<id>` update if present; otherwise create a new Item routed to the target Bot.
      const explicitMatch = /#(item_[a-zA-Z0-9_-]+)/.exec(message.text);
      const matchedExplicit = explicitMatch?.[1]
        ? activeItems.find((i) => i.id === explicitMatch[1])
        : undefined;

      if (matchedExplicit) {
        classification = {
          decision: 'UPDATE_ITEM',
          matchedItemId: matchedExplicit.id,
          reason: routeFallbackUsed
            ? `Filter rule route_bot target "${message.targetBotId}" missing; fell back to ${resolvedBotName}`
            : `Routed to bot "${resolvedBotName}" by filter rule${matchedRuleId ? ` ${matchedRuleId}` : ''}`,
        };
      } else {
        classification = {
          decision: 'NEW_ITEM',
          suggestedTitle: deriveItemTitle(message.text, message.conversationName),
          reason: routeFallbackUsed
            ? `Filter rule route_bot target "${message.targetBotId}" missing; fell back to ${resolvedBotName}`
            : `Routed to bot "${resolvedBotName}" by filter rule${matchedRuleId ? ` ${matchedRuleId}` : ''}`,
        };
      }
    } else {
      const classifier = this.deps.classifier ?? deterministicTriageClassify;
      classification = await classifier(message, activeItems);
    }

    if (classification.decision === 'IGNORE') {
      const result: TriageResult = {
        channelId: message.channelId,
        messageId: message.messageId,
        mergedCount: message.mergedCount,
        decision: 'IGNORE',
        reason: classification.reason,
        itemId: null,
        sessionId: null,
        targetBotId: null,
        matchedRuleId,
        replyDraft: null,
        processedAt,
      };
      this.recordRecent(result);
      this.deps.eventBus.publish({ type: 'ingress.triaged', result });
      return result;
    }

    let targetItem: Item | null = null;
    let decision: TriageDecision = classification.decision;

    if (decision === 'UPDATE_ITEM' && classification.matchedItemId) {
      targetItem = this.deps.store.getItem(classification.matchedItemId);
      if (!targetItem) {
        decision = 'NEW_ITEM';
      } else if (forcedAction === 'route_bot' && targetItem.assigneeBotId !== resolvedBotId) {
        targetItem = this.deps.store.updateItem({
          itemId: targetItem.id,
          expectedVersion: targetItem.version,
          assigneeBotId: resolvedBotId,
        });
        this.deps.eventBus.publish(
          { type: 'item.updated', item: targetItem },
          { itemId: targetItem.id, botId: resolvedBotId },
        );
      }
    }

    if (decision === 'NEW_ITEM' || !targetItem) {
      decision = 'NEW_ITEM';
      const title =
        classification.suggestedTitle?.trim() ||
        deriveItemTitle(message.text, message.conversationName);
      const summary = `Inbound from ${message.senderName || message.senderId} (${message.platform})`;
      const item = this.deps.store.createItem({
        title,
        summary,
        ownerBotId: TINA_SYSTEM_BOT_ID,
        assigneeBotId: forcedAction === 'route_bot' ? resolvedBotId : null,
        status: 'in_progress',
        priority: message.mentionsBot ? 'high' : 'normal',
        sourceChannel: message.channelId,
        sourceRef: message.conversationId,
      });
      targetItem = item;
      this.deps.eventBus.publish(
        { type: 'item.created', item: targetItem },
        { itemId: targetItem.id, botId: resolvedBotId },
      );
      const createdEvent = this.deps.store.createItemEvent({
        itemId: targetItem.id,
        kind: 'created',
        authorRole: 'system',
        authorBotId: TINA_SYSTEM_BOT_ID,
        content: `已由消息代理创建待办「${targetItem.title}」（${summary}）`,
        metadata: {
          source: 'ingress',
          channelId: message.channelId,
          platform: message.platform,
          ...(forcedAction ? { forcedAction } : {}),
          ...(matchedRuleId ? { matchedRuleId } : {}),
          ...(forcedAction === 'route_bot' ? { targetBotId: resolvedBotId } : {}),
        },
        createdAt: processedAt,
      });
      this.deps.eventBus.publish(
        { type: 'item.event_created', itemId: targetItem.id, event: createdEvent },
        { itemId: targetItem.id, botId: TINA_SYSTEM_BOT_ID },
      );
    }

    // Route into the target Bot's Item-scoped primary session (or Tina when no route_bot override).
    const { session: itemSession, created } = this.deps.store.upsertPrimarySession(
      resolvedBotId,
      targetItem.id,
    );

    if (created) {
      await this.deps.transcripts.append(itemSession.id, {
        id: makeId('evt'),
        sessionId: itemSession.id,
        timestamp: processedAt,
        type: 'session_header',
        botId: itemSession.botId,
        itemId: itemSession.itemId,
        parentSessionId: null,
        forkFromTurnId: null,
      });
      this.deps.eventBus.publish(
        { type: 'session.created', session: itemSession },
        {
          sessionId: itemSession.id,
          itemId: itemSession.itemId ?? undefined,
          botId: itemSession.botId,
        },
      );
    }

    const replyDraft =
      classification.replyDraft ??
      buildPlainTextReplyDraft(decision, targetItem, message.senderName);
    const turnId = makeId('turn');
    const senderLabel = message.senderName
      ? `${message.senderName} (${message.senderId})`
      : message.senderId;
    const convLabel = message.conversationName
      ? `${message.conversationName} (${message.conversationId})`
      : message.conversationId;
    const mergedTag =
      message.mergedCount > 1 ? ` · merged ${message.mergedCount} messages` : '';

    const formattedInbound = [
      `[Inbound · ${message.platform}${mergedTag}] ${senderLabel} in ${convLabel}:`,
      message.text,
    ].join('\n');

    await this.deps.transcripts.append(itemSession.id, {
      id: makeId('evt'),
      sessionId: itemSession.id,
      timestamp: processedAt,
      type: 'turn_user',
      turnId,
      content: formattedInbound,
    });

    const assistantNote = [
      decision === 'NEW_ITEM'
        ? `Triaged as new Item (${classification.reason}).`
        : `Appended inbound update to Item (${classification.reason}).`,
      ...(replyDraft ? ['', `Reply draft (plain text):`, replyDraft] : []),
    ].join('\n');

    await this.deps.transcripts.append(itemSession.id, {
      id: makeId('evt'),
      sessionId: itemSession.id,
      timestamp: new Date().toISOString(),
      type: 'turn_assistant',
      turnId,
      content: assistantNote,
      harnessId: (itemSession.harnessId ?? 'mock') as HarnessId,
      modelId: itemSession.modelId ?? 'triage-deterministic',
      thinkingLevel: 'off',
      aborted: false,
    });

    const updatedItemSession = this.deps.store.updateSession({
      sessionId: itemSession.id,
      lastActivityAt: new Date().toISOString(),
    });
    this.deps.eventBus.publish(
      { type: 'session.updated', session: updatedItemSession },
      {
        sessionId: updatedItemSession.id,
        itemId: updatedItemSession.itemId ?? undefined,
        botId: updatedItemSession.botId,
      },
    );

    this.deps.eventBus.publish(
      {
        type: 'item.message_synced',
        itemId: targetItem.id,
        sourceSessionId: `ingress:${message.channelId}`,
        targetSessionId: itemSession.id,
        turnId,
      },
      {
        itemId: targetItem.id,
        sessionId: itemSession.id,
        botId: resolvedBotId,
      },
    );

    const ingressEventContent = [
      ...(forcedAction === 'route_bot'
        ? [
            routeFallbackUsed
              ? `规则指定机器人不存在，已回退路由给 ${resolvedBotName}`
              : `已按过滤规则派发给 ${resolvedBotName}`,
          ]
        : []),
      formattedInbound,
      ...(replyDraft ? ['', `> 建议回复：${replyDraft}`] : []),
    ].join('\n');

    const ingressEvent = this.deps.store.createItemEvent({
      itemId: targetItem.id,
      kind: forcedAction === 'route_bot' ? 'dispatched' : 'progress',
      authorRole: forcedAction === 'route_bot' ? 'tina' : 'system',
      authorBotId: resolvedBotId,
      linkedSessionId: forcedAction === 'route_bot' ? itemSession.id : null,
      content: ingressEventContent,
      metadata: {
        source: 'ingress',
        decision,
        channelId: message.channelId,
        platform: message.platform,
        messageId: message.messageId,
        mergedCount: message.mergedCount,
        replyDraft,
        ...(forcedAction ? { forcedAction } : {}),
        ...(matchedRuleId ? { matchedRuleId } : {}),
        ...(forcedAction === 'route_bot'
          ? {
              targetBotId: resolvedBotId,
              botName: resolvedBotName,
              fallbackUsed: routeFallbackUsed,
            }
          : {}),
      },
    });
    this.deps.eventBus.publish(
      {
        type: 'item.event_created',
        itemId: targetItem.id,
        event: ingressEvent,
      },
      {
        itemId: targetItem.id,
        botId: resolvedBotId,
        ...(forcedAction === 'route_bot' ? { sessionId: itemSession.id } : {}),
      },
    );

    const result: TriageResult = {
      channelId: message.channelId,
      messageId: message.messageId,
      mergedCount: message.mergedCount,
      decision,
      reason: classification.reason,
      itemId: targetItem.id,
      sessionId: itemSession.id,
      targetBotId: forcedAction === 'route_bot' ? resolvedBotId : TINA_SYSTEM_BOT_ID,
      matchedRuleId,
      replyDraft,
      processedAt,
    };

    this.recordRecent(result);
    this.deps.eventBus.publish(
      { type: 'ingress.triaged', result },
      { itemId: targetItem.id, sessionId: itemSession.id, botId: resolvedBotId },
    );

    return result;
  }
}
