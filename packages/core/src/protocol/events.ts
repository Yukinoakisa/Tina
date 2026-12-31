import type {
  Approval,
  BotHop,
  ChannelStatus,
  HarnessId,
  Item,
  IsoTimestamp,
  Session,
  ThinkingLevel,
  WorkerStatus,
} from '../domain/types.js';

export type DaemonEvent =
  | {
      type: 'daemon.heartbeat';
      uptimeMs: number;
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
      text: string;
    }
  | {
      type: 'session.tool_call';
      sessionId: string;
      turnId: string;
      toolCallId: string;
      toolName: string;
      argsSummary?: string;
    }
  | {
      type: 'session.tool_result';
      sessionId: string;
      turnId: string;
      toolCallId: string;
      ok: boolean;
      outputSummary?: string;
    }
  | {
      type: 'session.turn_completed';
      sessionId: string;
      turnId: string;
      inputTokens?: number;
      outputTokens?: number;
    }
  | {
      type: 'session.aborted';
      sessionId: string;
      turnId?: string;
      reason: string;
    }
  | {
      type: 'session.model_switched';
      session: Session;
      previousHarnessId: HarnessId | null;
      previousModelId: string | null;
      thinkingLevel: ThinkingLevel;
      handoffTriggered: boolean;
    }
  | {
      type: 'item.updated';
      item: Item;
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
