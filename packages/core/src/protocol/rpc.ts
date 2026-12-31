import type {
  Approval,
  ApprovalKind,
  ApprovalOption,
  ApprovalSelectionMode,
  Bot,
  BotHop,
  Channel,
  ChannelType,
  CronJob,
  CronTriggerResult,
  DeliveryMode,
  FilterRule,
  FilterRuleAction,
  GlobalGuardrailSettings,
  GlobalSettings,
  HarnessId,
  IngressAggregateStats,
  IngressProcessResult,
  Item,
  ItemCloseResult,
  ItemEvent,
  ItemEventAuthorRole,
  ItemEventKind,
  ItemPriority,
  ItemStatus,
  MemoryInjectionSummary,
  Project,
  QueuedMessage,
  Session,
  SessionKind,
  SessionRolloverReason,
  SessionRolloverResult,
  ThinkingLevel,
  ToolCallRecord,
  TriageResult,
  TurnDiffSummary,
  TurnStep,
  UsageLedgerEntry,
  Worker,
  WorktreeCleanupResult,
  WorktreeInfo,
  WorktreeStatusSummary,
} from '../domain/types.js';
import type {
  CrossEngineHandoffContext,
  HarnessDescriptor,
  HarnessModelDescriptor,
} from '../harness/adapter.js';
import type { MemoryLayer } from '../memory/paths.js';
import type { TranscriptEntry, TranscriptTurnSummary } from '../transcript/jsonl.js';

export const JSONRPC_VERSION = '2.0' as const;

export type JsonRpcId = string | number | null;

export const JsonRpcErrorCode = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  // Tina control-plane domain errors (-32000..-32099)
  NOT_FOUND: -32001,
  OPTIMISTIC_LOCK_CONFLICT: -32002,
  BOT_HOP_CIRCUIT_OPEN: -32003,
  HARNESS_UNAVAILABLE: -32004,
  APPROVAL_ALREADY_RESOLVED: -32005,
  SESSION_BUSY: -32006,
  FORBIDDEN: -32007,
} as const;

export type JsonRpcErrorCodeValue =
  (typeof JsonRpcErrorCode)[keyof typeof JsonRpcErrorCode];

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcRequest<M extends string = string, P = unknown> {
  jsonrpc: typeof JSONRPC_VERSION;
  id: JsonRpcId;
  method: M;
  params?: P;
}

export interface JsonRpcNotification<M extends string = string, P = unknown> {
  jsonrpc: typeof JSONRPC_VERSION;
  method: M;
  params?: P;
}

export interface JsonRpcSuccessResponse<R = unknown> {
  jsonrpc: typeof JSONRPC_VERSION;
  id: JsonRpcId;
  result: R;
}

export interface JsonRpcErrorResponse {
  jsonrpc: typeof JSONRPC_VERSION;
  id: JsonRpcId;
  error: JsonRpcErrorObject;
}

export type JsonRpcResponse<R = unknown> =
  | JsonRpcSuccessResponse<R>
  | JsonRpcErrorResponse;

export interface DaemonInfoResult {
  name: string;
  version: string;
  pid: number;
  instanceId?: string;
  startedAt: string;
  socketPath: string;
  httpUrl: string;
  wsUrl: string;
  dbPath: string;
}

export interface SessionTurnResult {
  turnId: string;
  workerId: string;
  text: string;
  reasoning?: string | null;
  thinkingTokens?: number | null;
  thinkingDurationMs?: number | null;
  steps?: TurnStep[];
  toolCalls?: ToolCallRecord[];
  aborted: boolean;
  interrupted?: boolean;
  commitSha?: string | null;
  diffSummary?: TurnDiffSummary | null;
  memoryInjected?: MemoryInjectionSummary;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    thinkingTokens?: number;
    estimatedCostUsd: number;
  };
}

export interface PreviewFileResult {
  path: string;
  name: string;
  mimeType: string;
  language: string | null;
  isBinary: boolean;
  sizeBytes: number;
  content: string | null;
  base64?: string;
}

export interface PreviewDiffFileEntry {
  path: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  additions: number;
  deletions: number;
  patch: string;
}

export interface PreviewDiffResult {
  worktreePath: string;
  branchName: string | null;
  isGitRepo: boolean;
  mode?: 'worktree' | 'commit';
  commitSha?: string | null;
  filesChanged: number;
  additions: number;
  deletions: number;
  totalAdditions: number;
  totalDeletions: number;
  files: PreviewDiffFileEntry[];
  unifiedDiff: string;
}

export interface RpcMethodMap {
  'daemon.ping': {
    params: Record<string, never> | undefined;
    result: { ok: true; timestamp: string };
  };
  'daemon.info': {
    params: Record<string, never> | undefined;
    result: DaemonInfoResult;
  };

  // Projects
  'projects.list': {
    params: Record<string, never> | undefined;
    result: { projects: Project[] };
  };
  'projects.get': {
    params: { projectId: string };
    result: { project: Project };
  };
  'projects.create': {
    params: {
      name: string;
      rootPath: string;
      defaultBranch?: string;
      gitRemote?: string | null;
    };
    result: { project: Project };
  };
  'projects.update': {
    params: {
      projectId: string;
      name?: string;
      defaultBranch?: string;
      gitRemote?: string | null;
    };
    result: { project: Project };
  };
  'projects.delete': {
    params: { projectId: string };
    result: { deleted: boolean };
  };

  // Bots
  'bots.list': {
    params: Record<string, never> | undefined;
    result: { bots: Bot[] };
  };
  'bots.get': {
    params: { botId: string };
    result: { bot: Bot };
  };
  'bots.create': {
    params: {
      slug?: string;
      name: string;
      role?: Bot['role'];
      description?: string | null;
      systemPrompt?: string | null;
      avatar?: string | null;
      defaultHarnessId?: HarnessId | null;
      defaultModelId?: string | null;
      defaultThinkingLevel?: ThinkingLevel;
      maxHops?: number;
      tokenBudget?: number;
    };
    result: { bot: Bot };
  };
  'bots.update': {
    params: {
      botId: string;
      name?: string;
      description?: string | null;
      systemPrompt?: string | null;
      defaultHarnessId?: HarnessId | null;
      defaultModelId?: string | null;
      defaultThinkingLevel?: ThinkingLevel;
      maxHops?: number;
      tokenBudget?: number;
    };
    result: { bot: Bot };
  };
  'bots.delete': {
    params: { botId: string };
    result: { deleted: boolean };
  };
  'bots.hop': {
    params: {
      itemId: string;
      fromBotId: string;
      toBotId: string;
      fromSessionId: string;
      reason: string;
      prompt?: string;
      execute?: boolean;
      wait?: boolean;
      async?: boolean;
      maxHops?: number;
      tokenBudget?: number;
      tokensHint?: number;
    };
    result: {
      tripped: boolean;
      hop: BotHop;
      approval?: Approval;
      targetSession?: Session;
      workerId?: string;
      status?: 'started' | 'queued' | 'steered' | 'completed' | 'idle';
      async?: boolean;
      turn?: SessionTurnResult;
    };
  };

  // Items
  'items.list': {
    params: { projectId?: string; status?: ItemStatus } | undefined;
    result: { items: Item[] };
  };
  'items.get': {
    params: { itemId: string };
    result: { item: Item; approvals: Approval[] };
  };
  'items.events': {
    params: { itemId: string };
    result: { item: Item; events: ItemEvent[]; approvals: Approval[] };
  };
  'items.addEvent': {
    params: {
      itemId: string;
      kind: ItemEventKind;
      content: string;
      authorRole?: ItemEventAuthorRole;
      authorBotId?: string | null;
      linkedSessionId?: string | null;
      metadata?: Record<string, unknown> | null;
    };
    result: { event: ItemEvent };
  };
  'items.comment': {
    params: {
      itemId: string;
      content: string;
      attachments?: Array<{ path: string; mimeType?: string }>;
    };
    result: {
      item: Item;
      event: ItemEvent;
      wakeTriggered: boolean;
    };
  };
  'items.create': {
    params: {
      title: string;
      summary?: string | null;
      projectId?: string | null;
      ownerBotId?: string;
      assigneeBotId?: string | null;
      priority?: ItemPriority;
      sourceChannel?: string | null;
      sourceRef?: string | null;
    };
    result: { item: Item };
  };
  'items.update': {
    params: {
      itemId: string;
      expectedVersion: number;
      title?: string;
      summary?: string | null;
      status?: ItemStatus;
      priority?: ItemPriority;
      assigneeBotId?: string | null;
    };
    result: { item: Item };
  };
  'items.delete': {
    params: { itemId: string };
    result: { deleted: boolean };
  };
  'items.close': {
    params: {
      itemId: string;
      expectedVersion?: number;
      status?: 'done' | 'cancelled';
      deleteBranchIfMerged?: boolean;
      forceDeleteBranch?: boolean;
      distillMemory?: boolean;
    };
    result: ItemCloseResult;
  };

  // Sessions & Workers
  'sessions.create': {
    params: {
      botId: string;
      itemId?: string | null;
      projectId?: string | null;
      kind?: SessionKind;
      title?: string | null;
      harnessId?: HarnessId | null;
      modelId?: string | null;
      thinkingLevel?: ThinkingLevel;
      worktreePath?: string | null;
      branchName?: string | null;
      repoPath?: string | null;
      baseRef?: string | null;
      createWorktree?: boolean;
      worktreeSlug?: string;
    };
    result: { session: Session };
  };
  'sessions.update': {
    params: {
      sessionId: string;
      title?: string | null;
      harnessId?: HarnessId | null;
      modelId?: string | null;
      thinkingLevel?: ThinkingLevel;
      status?: Session['status'];
    };
    result: { session: Session };
  };
  'sessions.delete': {
    params: { sessionId: string };
    result: { deleted: boolean };
  };
  'sessions.send': {
    params: {
      sessionId: string;
      prompt: string;
      linkedItemId?: string | null;
      attachments?: Array<{ path: string; mimeType?: string }>;
      harnessId?: HarnessId;
      modelId?: string;
      thinkingLevel?: ThinkingLevel;
      cwd?: string;
      execute?: boolean;
      deliveryMode?: DeliveryMode;
    };
    result: {
      session: Session;
      turn?: SessionTurnResult;
      queued?: boolean;
      queueItem?: QueuedMessage;
      queueLength?: number;
      steered?: boolean;
      syncedItemId?: string | null;
      syncedSessionId?: string | null;
      rollover?: SessionRolloverResult | null;
    };
  };
  'turns.send': {
    params: RpcMethodMap['sessions.send']['params'];
    result: RpcMethodMap['sessions.send']['result'];
  };
  'sessions.queueList': {
    params: { sessionId: string };
    result: { sessionId: string; queue: QueuedMessage[] };
  };
  'turns.queueList': {
    params: { sessionId: string };
    result: { sessionId: string; queue: QueuedMessage[] };
  };
  'sessions.queueRemove': {
    params: { sessionId: string; queueId: string };
    result: { sessionId: string; removed: boolean; queue: QueuedMessage[] };
  };
  'turns.queueRemove': {
    params: { sessionId: string; queueId: string };
    result: { sessionId: string; removed: boolean; queue: QueuedMessage[] };
  };
  'sessions.queueInterruptNow': {
    params: { sessionId: string; queueId: string };
    result: {
      session: Session;
      interrupted: boolean;
      steered?: boolean;
      queueItem: QueuedMessage;
      queue: QueuedMessage[];
    };
  };
  'turns.queueInterruptNow': {
    params: { sessionId: string; queueId: string };
    result: {
      session: Session;
      interrupted: boolean;
      steered?: boolean;
      queueItem: QueuedMessage;
      queue: QueuedMessage[];
    };
  };
  'sessions.dispatch': {
    params: {
      botId: string;
      itemId: string;
      projectId?: string | null;
      prompt?: string;
      attachments?: Array<{ path: string; mimeType?: string }>;
      execute?: boolean;
      wait?: boolean;
      async?: boolean;
      harnessId?: HarnessId;
      modelId?: string;
      thinkingLevel?: ThinkingLevel;
      cwd?: string;
      createWorktree?: boolean;
      worktreeSlug?: string;
      baseRef?: string;
      repoPath?: string;
      deliveryMode?: DeliveryMode;
    };
    result: {
      session: Session;
      sessionId: string;
      created: boolean;
      workerId?: string;
      status?: 'started' | 'queued' | 'steered' | 'completed' | 'idle';
      async?: boolean;
      turn?: SessionTurnResult;
      queued?: boolean;
      queueItem?: QueuedMessage;
      queueLength?: number;
      steered?: boolean;
    };
  };
  'sessions.list': {
    params: { botId?: string; itemId?: string; includeArchived?: boolean; kind?: SessionKind } | undefined;
    result: { sessions: Session[] };
  };
  'sessions.rollover': {
    params:
      | {
          sessionId?: string;
          reason?: SessionRolloverReason;
          title?: string;
        }
      | undefined;
    result: SessionRolloverResult;
  };
  'sessions.get': {
    params: { sessionId: string };
    result: { session: Session };
  };
  'sessions.history': {
    params: { sessionId: string; includeRaw?: boolean };
    result: {
      sessionId: string;
      activeTurns: TranscriptTurnSummary[];
      rawEvents?: TranscriptEntry[];
    };
  };
  'sessions.rewind': {
    params: { sessionId: string; toTurnId: string; reason?: string };
    result: {
      sessionId: string;
      targetTurnId: string;
      activeTurns: TranscriptTurnSummary[];
    };
  };
  'sessions.fork': {
    params: { sessionId: string; fromTurnId: string; title?: string };
    result: { session: Session; copiedTurnCount: number };
  };
  'sessions.switchModel': {
    params: {
      sessionId: string;
      modelId: string;
      thinkingLevel?: ThinkingLevel;
    };
    result: { session: Session };
  };
  'sessions.switchHarness': {
    params: {
      sessionId: string;
      harnessId: HarnessId;
      modelId?: string;
      thinkingLevel?: ThinkingLevel;
    };
    result: {
      session: Session;
      handoffContext: CrossEngineHandoffContext;
    };
  };
  'sessions.stop': {
    params: { sessionId: string; reason?: string };
    result: { stopped: boolean; workerIds: string[] };
  };
  'turns.cancel': {
    params: { sessionId: string; reason?: string };
    result: { stopped: boolean; workerIds: string[] };
  };
  'workers.list': {
    params: { sessionId?: string; status?: Worker['status'] } | undefined;
    result: { workers: Worker[] };
  };
  'workers.stop': {
    params: { workerId: string; reason?: string };
    result: { stopped: boolean; worker: Worker | null };
  };
  'workers.complete': {
    params: {
      workerId: string;
      exitCode?: number;
      errorMessage?: string | null;
      closeItem?: boolean;
      cleanupWorktree?: boolean;
      deleteBranchIfMerged?: boolean;
      forceDeleteBranch?: boolean;
    };
    result: {
      worker: Worker;
      itemClose?: ItemCloseResult | null;
      worktreeCleanup?: WorktreeCleanupResult | null;
    };
  };

  // Git Worktrees
  'worktrees.create': {
    params: {
      repoPath?: string;
      projectId?: string;
      itemId?: string | null;
      sessionId?: string | null;
      workerId?: string | null;
      slug?: string;
      baseRef?: string;
    };
    result: {
      worktree: WorktreeInfo;
      session?: Session | null;
      worker?: Worker | null;
    };
  };
  'worktrees.list': {
    params:
      | {
          repoPath?: string;
          projectId?: string;
          itemId?: string;
          sessionId?: string;
        }
      | undefined;
    result: { worktrees: WorktreeInfo[] };
  };
  'worktrees.status': {
    params: {
      worktreePath?: string;
      sessionId?: string;
    };
    result: { status: WorktreeStatusSummary };
  };
  'worktrees.cleanup': {
    params: {
      worktreePath?: string;
      sessionId?: string;
      deleteBranchIfMerged?: boolean;
      forceDeleteBranch?: boolean;
      forceRemoveDirty?: boolean;
    };
    result: { cleanup: WorktreeCleanupResult };
  };

  // Approvals (Needs you)
  'approvals.create': {
    params: {
      itemId: string;
      sessionId?: string | null;
      botId?: string;
      kind?: ApprovalKind;
      title: string;
      prompt: string;
      options: ApprovalOption[];
      recommendedOptionId?: string | null;
      selectionMode?: ApprovalSelectionMode;
      metadata?: Record<string, unknown> | null;
    };
    result: { approval: Approval; item: Item };
  };
  'approvals.list': {
    params: { itemId?: string; status?: Approval['status'] } | undefined;
    result: { approvals: Approval[] };
  };
  'approvals.resolve': {
    params: {
      approvalId: string;
      selectedOptionId?: string;
      selectedOptionIds?: string[];
      userNote?: string | null;
      nextItemStatus?: ItemStatus;
    };
    result: { approval: Approval; item: Item };
  };
  'approvals.cancel': {
    params: { approvalId: string; reason?: string };
    result: { approval: Approval; item?: Item };
  };

  // Three-layer Markdown Memory
  'memory.read': {
    params: {
      layer: MemoryLayer;
      botSlug?: string;
      projectId?: string;
      projectRoot?: string;
    };
    result: { path: string; content: string; exists: boolean };
  };
  'memory.write': {
    params: {
      layer: MemoryLayer;
      content: string;
      botSlug?: string;
      projectId?: string;
      projectRoot?: string;
    };
    result: { path: string; bytesWritten: number };
  };
  'memory.assemble': {
    params: {
      botSlug?: string;
      projectId?: string;
      projectRoot?: string;
    };
    result: {
      context: string;
      layers: {
        globalMemory: string | null;
        botSoul: string | null;
        botMemory: string | null;
        projectContext: string | null;
      };
    };
  };
  'memory.remember': {
    params: {
      layer: Exclude<MemoryLayer, 'bot_soul'>;
      text: string;
      botSlug?: string;
      projectId?: string;
      projectRoot?: string;
    };
    result: { added: boolean; path: string; entry: string };
  };
  'memory.forget': {
    params: {
      layer: Exclude<MemoryLayer, 'bot_soul'>;
      query: string;
      botSlug?: string;
      projectId?: string;
      projectRoot?: string;
    };
    result: { removedCount: number; path: string };
  };

  // Harness discovery & models
  'harness.scan': {
    params: { forceRescan?: boolean } | undefined;
    result: { harnesses: HarnessDescriptor[] };
  };
  'harness.models': {
    params: { harnessId?: HarnessId } | undefined;
    result: { models: HarnessModelDescriptor[] };
  };

  // Channels, Filter Rules, Cron Jobs, Usage
  'channels.list': {
    params: Record<string, never> | undefined;
    result: { channels: Channel[] };
  };
  'channels.get': {
    params: { channelId: string };
    result: { channel: Channel };
  };
  'channels.create': {
    params: {
      name: string;
      type: ChannelType;
      enabled?: boolean;
      configJson?: string;
      debounceMs?: number;
    };
    result: { channel: Channel };
  };
  'channels.update': {
    params: {
      channelId: string;
      name?: string;
      enabled?: boolean;
      configJson?: string;
      debounceMs?: number;
      status?: Channel['status'];
      lastError?: string | null;
    };
    result: { channel: Channel };
  };
  'channels.delete': {
    params: { channelId: string };
    result: { deleted: boolean };
  };
  'filterRules.list': {
    params: { channelId?: string } | undefined;
    result: { filterRules: FilterRule[] };
  };
  'filterRules.create': {
    params: {
      channelId: string;
      name: string;
      priority?: number;
      enabled?: boolean;
      matchPattern?: string | null;
      senderAllowlistJson?: string | null;
      chatAllowlistJson?: string | null;
      action?: FilterRuleAction;
      targetBotId?: string | null;
    };
    result: { filterRule: FilterRule };
  };
  'filterRules.update': {
    params: {
      filterRuleId: string;
      name?: string;
      priority?: number;
      enabled?: boolean;
      matchPattern?: string | null;
      senderAllowlistJson?: string | null;
      chatAllowlistJson?: string | null;
      action?: FilterRuleAction;
      targetBotId?: string | null;
    };
    result: { filterRule: FilterRule };
  };
  'filterRules.delete': {
    params: { filterRuleId: string };
    result: { deleted: boolean };
  };
  'cronJobs.list': {
    params: Record<string, never> | undefined;
    result: { jobs: CronJob[] };
  };
  'cronJobs.create': {
    params: {
      name: string;
      scheduleExpr: string;
      timezone?: string;
      botId?: string;
      projectId?: string | null;
      promptTemplate: string;
      enabled?: boolean;
    };
    result: { job: CronJob };
  };
  'cronJobs.update': {
    params: {
      cronJobId: string;
      name?: string;
      scheduleExpr?: string;
      timezone?: string;
      botId?: string;
      projectId?: string | null;
      promptTemplate?: string;
      enabled?: boolean;
    };
    result: { job: CronJob };
  };
  'cronJobs.delete': {
    params: { cronJobId: string };
    result: { deleted: boolean };
  };
  'cronJobs.trigger': {
    params: { cronJobId: string };
    result: CronTriggerResult;
  };
  'ingress.stats': {
    params: { channelId?: string } | undefined;
    result: { stats: IngressAggregateStats };
  };
  'ingress.simulate': {
    params: {
      channelId: string;
      messageId?: string;
      conversationId?: string;
      conversationName?: string;
      senderId?: string;
      senderName?: string;
      text: string;
      mentionsBot?: boolean;
      bypassDebounce?: boolean;
      metadata?: Record<string, unknown>;
    };
    result: IngressProcessResult;
  };
  'ingress.recent': {
    params: { channelId?: string; limit?: number } | undefined;
    result: { results: TriageResult[] };
  };
  'usage.summary': {
    params:
      | { sessionId?: string; itemId?: string; botId?: string; since?: string }
      | undefined;
    result: {
      totalInputTokens: number;
      totalOutputTokens: number;
      totalTokens: number;
      totalCostUsd: number;
      entries: UsageLedgerEntry[];
    };
  };

  // Global Daemon Settings (unified guardrails across all bots)
  'settings.get': {
    params: Record<string, never> | undefined;
    result: { settings: GlobalSettings };
  };
  'settings.update': {
    params: {
      guardrails?: Partial<GlobalGuardrailSettings>;
    };
    result: { settings: GlobalSettings };
  };

  // Safe read-only Preview Split Pane RPCs
  'preview.readFile': {
    params: {
      path: string;
      baseDir?: string;
      sessionId?: string;
      maxBytes?: number;
    };
    result: PreviewFileResult;
  };
  'preview.readDiff': {
    params: {
      sessionId?: string;
      worktreePath?: string;
      commitSha?: string;
      filePath?: string;
    };
    result: PreviewDiffResult;
  };
}

export type RpcMethodName = keyof RpcMethodMap;

export function createRpcSuccess<R>(
  id: JsonRpcId,
  result: R,
): JsonRpcSuccessResponse<R> {
  return {
    jsonrpc: JSONRPC_VERSION,
    id,
    result,
  };
}

export function createRpcError(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcErrorResponse {
  return {
    jsonrpc: JSONRPC_VERSION,
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  };
}
