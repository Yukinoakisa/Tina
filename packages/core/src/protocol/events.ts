import type {
  Approval,
  Bot,
  BotHop,
  ChannelStatus,
  CronJob,
  HarnessId,
  IngressPrefilterOutcome,
  Item,
  ItemEvent,
  ItemTinaWakeStatus,
  IsoTimestamp,
  MemoryDistillationWrite,
  MemoryInjectionSummary,
  QueuedMessage,
  Session,
  SessionRolloverReason,
  ThinkingLevel,
  TriageResult,
  TurnDiffSummary,
  TurnStep,
  WorkerStatus,
  WorktreeCleanupResult,
  WorktreeInfo,
} from '../domain/types.js';

export type DaemonEvent =
  | {
      type: 'daemon.heartbeat';
      uptimeMs: number;
    }
  | {
      type: 'session.created';
      session: Session;
    }
  | {
      type: 'session.updated';
      session: Session;
    }
  | {
      type: 'session.deleted';
      sessionId: string;
      botId?: string;
      itemId?: string | null;
    }
  | {
      type: 'session.delta';
      sessionId: string;
      turnId: string;
      text: string;
    }
  | {
      type: 'session.reasoning';
      sessionId: string;
      turnId: string;
      stepId?: string;
      text: string;
    }
  | {
      type: 'session.tool_call';
      sessionId: string;
      turnId: string;
      stepId?: string;
      toolCallId: string;
      toolName: string;
      inputSummary?: string;
      argsSummary?: string;
      rawInput?: unknown;
    }
  | {
      type: 'session.tool_result';
      sessionId: string;
      turnId: string;
      stepId?: string;
      toolCallId: string;
      toolName?: string;
      ok: boolean;
      outputSummary?: string;
      rawOutput?: unknown;
      durationMs?: number;
    }
  | {
      type: 'session.turn_completed';
      sessionId: string;
      turnId: string;
      inputTokens?: number;
      outputTokens?: number;
      thinkingTokens?: number;
      thinkingDurationMs?: number;
      steps?: TurnStep[];
      commitSha?: string | null;
      diffSummary?: TurnDiffSummary | null;
      memoryInjected?: MemoryInjectionSummary | null;
    }
  | {
      type: 'session.aborted';
      sessionId: string;
      turnId?: string;
      workerId?: string;
      reason: string;
      interrupted?: boolean;
      steps?: TurnStep[];
    }
  | {
      type: 'session.queue_updated';
      sessionId: string;
      queue: QueuedMessage[];
    }
  | {
      type: 'session.error';
      sessionId: string;
      turnId?: string;
      workerId?: string;
      level: 'error';
      message: string;
    }
  | {
      type: 'session.model_switched';
      session: Session;
      previousModelId: string | null;
      thinkingLevel: ThinkingLevel;
    }
  | {
      type: 'session.harness_switched';
      session: Session;
      previousHarnessId: HarnessId | null;
      targetHarnessId: HarnessId;
      handoffTriggered: boolean;
    }
  | {
      type: 'session.rewound';
      sessionId: string;
      targetTurnId: string;
      activeTurnCount: number;
    }
  | {
      type: 'session.forked';
      parentSessionId: string;
      childSession: Session;
      fromTurnId: string;
    }
  | {
      type: 'session.archived';
      session: Session;
      itemId?: string | null;
      reason: string;
    }
  | {
      type: 'session.rolled_over';
      archivedSession: Session;
      newSession: Session;
      reason: SessionRolloverReason;
      activeItemsIncluded: number;
      handoffSummary: string;
    }
  | {
      type: 'memory.distilled';
      itemId: string;
      writes: MemoryDistillationWrite[];
      addedCount: number;
      skippedDuplicateCount: number;
    }
  | {
      type: 'worktree.created';
      worktree: WorktreeInfo;
    }
  | {
      type: 'worktree.cleaned';
      cleanup: WorktreeCleanupResult;
      sessionId?: string | null;
      itemId?: string | null;
    }
  | {
      type: 'bot.created';
      bot: Bot;
    }
  | {
      type: 'bot.updated';
      bot: Bot;
    }
  | {
      type: 'bot.deleted';
      botId: string;
    }
  | {
      type: 'item.created';
      item: Item;
    }
  | {
      type: 'item.updated';
      item: Item;
    }
  | {
      type: 'item.deleted';
      itemId: string;
    }
  | {
      type: 'item.event_created';
      itemId: string;
      event: ItemEvent;
    }
  | {
      type: 'item.tina_wake_status';
      itemId: string;
      status: ItemTinaWakeStatus;
      error?: string;
    }
  | {
      type: 'item.message_synced';
      itemId: string;
      sourceSessionId: string;
      targetSessionId: string;
      turnId: string;
    }
  | {
      type: 'approval.created';
      approval: Approval;
    }
  | {
      type: 'approval.resolved';
      approval: Approval;
    }
  | {
      type: 'approval.cancelled';
      approval: Approval;
    }
  | {
      type: 'approval.updated';
      approval: Approval;
    }
  | {
      type: 'bot_hop.created';
      hop: BotHop;
    }
  | {
      type: 'bot_hop.tripped';
      hop: BotHop;
      approval: Approval;
    }
  | {
      type: 'worker.status';
      workerId: string;
      sessionId: string;
      status: WorkerStatus;
      exitCode?: number | null;
      errorMessage?: string | null;
    }
  | {
      type: 'channel.status';
      channelId: string;
      status: ChannelStatus;
      lastError?: string | null;
    }
  | {
      type: 'cron.triggered';
      job: CronJob;
      manual: boolean;
    }
  | {
      type: 'cron.completed';
      job: CronJob;
      status: 'succeeded' | 'failed';
      sessionId: string | null;
      errorMessage?: string | null;
    }
  | {
      type: 'ingress.received';
      channelId: string;
      messageId: string;
      prefilterAction: IngressPrefilterOutcome['action'];
      reason: string;
    }
  | {
      type: 'ingress.triaged';
      result: TriageResult;
    };

export interface DaemonEventEnvelope {
  /** Strictly increasing sequence number for SSE Last-Event-ID replay. */
  seq: number;
  timestamp: IsoTimestamp;
  sessionId?: string;
  itemId?: string;
  botId?: string;
  event: DaemonEvent;
}
