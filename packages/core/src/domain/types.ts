/**
 * Shared domain types for Tina ADE.
 *
 * Tina follows a "Bot-first + Item-isolated session" paradigm:
 * - The control plane itself hosts the coordinator Bot (Tina).
 * - Specialist Bots are orchestrated by Tina and may invoke each other
 *   through item-scoped, circuit-broken hops.
 * - Each (bot_id, item_id) pair deterministically maps to a single primary
 *   session, with optional forks for exploration.
 */

export type IsoTimestamp = string;

export type ThemeMode = 'light' | 'dark';
export type AccentPalette = 'slate' | 'terracotta';
export type ThinkingLevel =
  | 'off'
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max';

export type HarnessId = 'agy' | 'dsh' | 'claude' | 'codex' | 'mock' | (string & {});

export const TINA_SYSTEM_BOT_ID = 'bot_tina';
export const TINA_SYSTEM_BOT_SLUG = 'tina';

export const DEFAULT_BOT_HOP_MAX_DEPTH = 6;
export const DEFAULT_BOT_HOP_TOKEN_BUDGET = 120_000;
export const GUARDRAIL_MAX_HOPS_MIN = 1;
export const GUARDRAIL_MAX_HOPS_MAX = 50;
export const GUARDRAIL_TOKEN_BUDGET_MIN = 1_000;
export const GUARDRAIL_TOKEN_BUDGET_MAX = 10_000_000;
export const DEFAULT_CHANNEL_DEBOUNCE_MS = 5_000;
export const DEFAULT_HOME_ROLLOVER_MAX_TURNS = 40;
export const DEFAULT_HOME_ROLLOVER_MAX_TOKENS = 80_000;

export interface GlobalGuardrailSettings {
  maxHops: number;
  tokenBudget: number;
}

export interface GlobalSettings {
  guardrails: GlobalGuardrailSettings;
}

export type TinaErrorCode =
  | 'CONFLICT'
  | 'NOT_FOUND'
  | 'FORBIDDEN'
  | 'VALIDATION_ERROR'
  | 'CIRCUIT_BREAKER_TRIPPED'
  | 'HARNESS_UNAVAILABLE'
  | 'SESSION_BUSY'
  | 'INTERNAL_ERROR';

export class TinaError extends Error {
  readonly code: TinaErrorCode;
  readonly details?: unknown;

  constructor(code: TinaErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'TinaError';
    this.code = code;
    this.details = details;
  }
}

export interface Project {
  id: string;
  name: string;
  rootPath: string;
  defaultBranch: string;
  gitRemote: string | null;
  contextPath: string;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
}

export type ItemStatus =
  | 'needs_you'
  | 'in_progress'
  | 'waiting'
  | 'done'
  | 'failed'
  | 'cancelled';

export type ItemPriority = 'low' | 'normal' | 'high' | 'urgent';

export interface Item {
  id: string;
  projectId: string | null;
  title: string;
  summary: string | null;
  status: ItemStatus;
  priority: ItemPriority;
  ownerBotId: string;
  assigneeBotId: string | null;
  parentItemId: string | null;
  sourceChannel: string | null;
  sourceRef: string | null;
  /** Monotonic optimistic lock version incremented on every write. */
  version: number;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
  completedAt: IsoTimestamp | null;
}

export type ItemEventKind =
  | 'created'
  | 'dispatched'
  | 'progress'
  | 'deliverable'
  | 'owner_comment'
  | 'tina_reply'
  | 'approval_created'
  | 'approval_resolved'
  | 'status_changed';

export type ItemEventAuthorRole = 'owner' | 'tina' | 'bot' | 'system';

export type ItemTinaWakeStatus = 'running' | 'idle' | 'error';

export interface ItemEvent {
  id: string;
  itemId: string;
  kind: ItemEventKind;
  authorRole: ItemEventAuthorRole;
  authorBotId?: string | null;
  linkedSessionId?: string | null;
  content: string;
  metadata?: Record<string, unknown> | null;
  createdAt: IsoTimestamp;
}

export type BotRole = 'coordinator' | 'specialist' | 'triage';
export type BotRuntimeStatus = 'idle' | 'running' | 'paused' | 'error';

export interface Bot {
  id: string;
  slug: string;
  name: string;
  role: BotRole;
  description: string | null;
  systemPrompt?: string | null;
  avatar: string | null;
  defaultHarnessId: HarnessId | null;
  defaultModelId: string | null;
  defaultThinkingLevel: ThinkingLevel;
  soulPath: string;
  memoryPath: string;
  maxHops: number;
  tokenBudget: number;
  isSystem: boolean;
  isBuiltin?: boolean;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
}

export type SessionKind = 'bot_main' | 'item_primary' | 'item_fork' | 'direct';
export type SessionStatus =
  | 'idle'
  | 'streaming'
  | 'waiting_approval'
  | 'aborted'
  | 'archived';

export type DeliveryMode = 'queue' | 'interrupt';

export interface QueuedMessageAttachment {
  path: string;
  mimeType?: string;
}

export interface QueuedMessage {
  queueId: string;
  sessionId: string;
  content: string;
  attachments?: QueuedMessageAttachment[];
  modelOverride?: string | null;
  effortOverride?: ThinkingLevel | null;
  harnessOverride?: HarnessId | null;
  linkedItemId?: string | null;
  cwd?: string;
  createdAt: IsoTimestamp;
}

export interface Session {
  id: string;
  botId: string;
  itemId: string | null;
  projectId: string | null;
  kind: SessionKind;
  title: string | null;
  harnessId: HarnessId | null;
  modelId: string | null;
  thinkingLevel: ThinkingLevel;
  worktreePath: string | null;
  branchName: string | null;
  repoPath?: string | null;
  baseRef?: string | null;
  jsonlPath: string;
  parentSessionId: string | null;
  forkFromTurnId: string | null;
  externalSessionId: string | null;
  handoffSummary?: string | null;
  status: SessionStatus;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
  lastActivityAt: IsoTimestamp | null;
  archivedAt?: IsoTimestamp | null;
}

export type WorkerStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface Worker {
  id: string;
  sessionId: string;
  botId: string;
  itemId: string | null;
  harnessId: HarnessId;
  modelId: string | null;
  pid: number | null;
  worktreePath: string | null;
  branchName?: string | null;
  repoPath?: string | null;
  baseRef?: string | null;
  status: WorkerStatus;
  startedAt: IsoTimestamp;
  finishedAt: IsoTimestamp | null;
  durationMs: number | null;
  exitCode: number | null;
  errorMessage: string | null;
}

export type BotHopStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'tripped'
  | 'failed'
  | 'cancelled';

export interface BotHop {
  id: string;
  /** Mandatory item_id guarantees every cross-bot hop is traceable and bounded. */
  itemId: string;
  fromBotId: string;
  toBotId: string;
  fromSessionId: string;
  toSessionId: string | null;
  hopDepth: number;
  tokensUsed: number;
  cumulativeTokens: number;
  reason: string;
  status: BotHopStatus;
  approvalId: string | null;
  createdAt: IsoTimestamp;
  resolvedAt: IsoTimestamp | null;
}

export type ApprovalKind =
  | 'decision'
  | 'circuit_breaker'
  | 'external_action'
  | 'conflict';

export type ApprovalStatus = 'pending' | 'resolved' | 'cancelled';

export type ApprovalSelectionMode = 'single' | 'multi' | 'multiple';

export interface ApprovalOption {
  id: string;
  label: string;
  description?: string;
  style?: 'primary' | 'secondary' | 'danger';
}

export interface Approval {
  id: string;
  /** Approvals (Needs you cards) are strictly scoped to an Item. */
  itemId: string;
  sessionId: string | null;
  botId: string;
  kind: ApprovalKind;
  title: string;
  prompt: string;
  options: ApprovalOption[];
  recommendedOptionId: string | null;
  selectionMode: ApprovalSelectionMode;
  selectedOptionId: string | null;
  selectedOptionIds: string[];
  userNote: string | null;
  status: ApprovalStatus;
  metadata: Record<string, unknown> | null;
  createdAt: IsoTimestamp;
  resolvedAt: IsoTimestamp | null;
}

/** UI-facing alias for an Item-scoped Approval decision card. */
export type NeedsYouCard = Approval;

export type ChannelType = 'feishu_ws' | 'webhook' | 'local_cli';
export type ChannelStatus = 'disconnected' | 'connecting' | 'connected' | 'error';

export interface Channel {
  id: string;
  name: string;
  type: ChannelType;
  enabled: boolean;
  configJson: string;
  debounceMs: number;
  status: ChannelStatus;
  lastError: string | null;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
}

export type FilterRuleAction = 'allow' | 'drop' | 'route_bot' | 'create_item';

export interface FilterRule {
  id: string;
  channelId: string;
  name: string;
  priority: number;
  enabled: boolean;
  matchPattern: string | null;
  senderAllowlistJson: string | null;
  chatAllowlistJson: string | null;
  action: FilterRuleAction;
  targetBotId: string | null;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
}

export type CronRunStatus = 'idle' | 'running' | 'succeeded' | 'failed';

export interface CronJob {
  id: string;
  name: string;
  enabled: boolean;
  scheduleExpr: string;
  timezone: string;
  botId: string;
  projectId: string | null;
  promptTemplate: string;
  lastRunAt: IsoTimestamp | null;
  nextRunAt: IsoTimestamp | null;
  lastStatus: CronRunStatus;
  lastError?: string | null;
  lastSessionId?: string | null;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
}

export interface UsageLedgerEntry {
  id: string;
  sessionId: string;
  workerId: string | null;
  botId: string;
  itemId: string | null;
  harnessId: HarnessId;
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  estimatedCostUsd: number;
  durationMs: number;
  createdAt: IsoTimestamp;
}

export interface DiffPreviewTarget {
  kind: 'diff';
  sessionId: string;
  scope: 'worktree' | 'turn' | 'commit';
  worktreePath?: string;
  turnId?: string;
  commitSha?: string;
  filePath?: string;
  title?: string;
}

export interface FilePreviewTarget {
  kind: 'file';
  path: string;
  baseDir?: string;
  sessionId?: string;
  lineStart?: number;
  lineEnd?: number;
  mimeType?: string;
  title?: string;
}

export interface UrlPreviewTarget {
  kind: 'url';
  url: string;
  sessionId?: string;
  title?: string;
}

/**
 * Discriminated union for the on-demand Preview Split Pane.
 * Hidden by default; slides out next to the active conversation on click.
 */
export type PreviewTarget =
  | DiffPreviewTarget
  | FilePreviewTarget
  | UrlPreviewTarget;

export interface WorktreeInfo {
  worktreePath: string;
  branchName: string;
  repoPath: string;
  baseRef: string;
  headSha: string | null;
  itemId: string | null;
  sessionId: string | null;
  workerId: string | null;
  slug: string;
  exists: boolean;
  createdAt: IsoTimestamp;
}

export interface WorktreeStatusSummary {
  worktreePath: string;
  repoPath: string | null;
  branchName: string | null;
  baseRef: string | null;
  headSha: string | null;
  exists: boolean;
  isClean: boolean;
  isBranchMerged: boolean;
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
  filesChanged: number;
  additions: number;
  deletions: number;
}

export interface WorktreeCleanupResult {
  worktreePath: string;
  branchName: string | null;
  removedWorktree: boolean;
  pruned: boolean;
  branchMerged: boolean;
  branchDeleted: boolean;
  branchPreservedReason: string | null;
}

export interface TurnDiffFileSummary {
  path: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  additions: number;
  deletions: number;
}

export interface TurnDiffSummary {
  worktreePath: string;
  branchName: string | null;
  commitSha?: string | null;
  filesChanged: number;
  additions: number;
  deletions: number;
  files: TurnDiffFileSummary[];
}

export interface ToolCallRecord {
  toolCallId: string;
  toolName: string;
  status?: 'running' | 'completed' | 'error' | 'interrupted';
  inputSummary?: string;
  rawInput?: unknown;
  ok?: boolean;
  outputSummary?: string;
  rawOutput?: unknown;
  durationMs?: number;
  startedAt?: IsoTimestamp;
  endedAt?: IsoTimestamp;
}

export interface TurnThinkingStep {
  id: string;
  kind: 'thinking';
  content: string;
  thinkingTokens?: number;
  startedAt: IsoTimestamp;
  endedAt?: IsoTimestamp;
  durationMs?: number;
  status: 'running' | 'completed' | 'interrupted';
}

export interface TurnToolsStep {
  id: string;
  kind: 'tools';
  toolCalls: ToolCallRecord[];
  startedAt: IsoTimestamp;
  endedAt?: IsoTimestamp;
  durationMs?: number;
  status: 'running' | 'completed' | 'failed' | 'interrupted';
}

export type TurnStep = TurnThinkingStep | TurnToolsStep;

export interface MemoryInjectionSummary {
  global: boolean;
  botSoul: boolean;
  botMemory: boolean;
  project: boolean;
}

export interface MemoryDistillationWrite {
  layer: 'bot_memory' | 'project';
  targetPath: string;
  botSlug?: string;
  projectId?: string;
  entry: string;
  added: boolean;
}

export interface MemoryDistillationResult {
  itemId: string;
  writes: MemoryDistillationWrite[];
  addedCount: number;
  skippedDuplicateCount: number;
}

export type SessionRolloverReason = 'manual' | 'max_turns' | 'max_tokens';

export interface SessionRolloverResult {
  archivedSession: Session;
  newSession: Session;
  reason: SessionRolloverReason;
  activeItemsIncluded: number;
  handoffSummary: string;
}

export interface ItemCloseResult {
  item: Item;
  archivedSessions: Session[];
  worktreeCleanups: WorktreeCleanupResult[];
  distillation: MemoryDistillationResult;
}

export interface CronTriggerResult {
  job: CronJob;
  sessionId: string | null;
  status: 'succeeded' | 'failed';
  outputText: string | null;
  errorMessage: string | null;
  triggeredAt: IsoTimestamp;
  nextRunAt: IsoTimestamp | null;
}

export type InboundPlatform = 'webhook' | 'feishu_ws' | 'local_cli';

export interface InboundMessage {
  channelId: string;
  platform: InboundPlatform;
  messageId: string;
  conversationId: string;
  conversationName?: string | null;
  senderId: string;
  senderName?: string | null;
  text: string;
  mentionsBot: boolean;
  receivedAt: IsoTimestamp;
  metadata?: Record<string, unknown> | null;
}

export type IngressForcedAction = 'create_item' | 'route_bot';

export interface CoalescedInboundMessage extends InboundMessage {
  mergedCount: number;
  mergedMessageIds: string[];
  forcedAction?: IngressForcedAction | null;
  targetBotId?: string | null;
  matchedRuleId?: string | null;
}

export type TriageDecision = 'IGNORE' | 'UPDATE_ITEM' | 'NEW_ITEM';

export interface IngressPrefilterOutcome {
  action: 'blocked' | 'deduped' | 'queued' | 'passed';
  reason: string;
  matchedRuleId?: string | null;
  forcedAction?: IngressForcedAction | null;
  targetBotId?: string | null;
}

export interface TriageResult {
  channelId: string;
  messageId: string;
  mergedCount: number;
  decision: TriageDecision;
  reason: string;
  itemId: string | null;
  sessionId: string | null;
  targetBotId?: string | null;
  matchedRuleId?: string | null;
  replyDraft: string | null;
  processedAt: IsoTimestamp;
}

export interface IngressProcessResult {
  prefilter: IngressPrefilterOutcome;
  triage: TriageResult | null;
}

export interface IngressChannelStats {
  channelId: string;
  received: number;
  blocked: number;
  deduped: number;
  merged: number;
  passed: number;
  ignored: number;
  updatedItem: number;
  createdItem: number;
  lastEventAt: IsoTimestamp | null;
}

export interface IngressAggregateStats {
  received: number;
  blocked: number;
  deduped: number;
  merged: number;
  passed: number;
  ignored: number;
  updatedItem: number;
  createdItem: number;
  byChannel: IngressChannelStats[];
}
