import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  DEFAULT_BOT_HOP_MAX_DEPTH,
  DEFAULT_BOT_HOP_TOKEN_BUDGET,
  JsonRpcErrorCode,
  TINA_SYSTEM_BOT_ID,
  type AccentPalette,
  type Approval,
  type Bot,
  type Channel,
  type ChannelType,
  type CronJob,
  type CronTriggerResult,
  type DaemonEventEnvelope,
  type DeliveryMode,
  type FilterRule,
  type FilterRuleAction,
  type GlobalGuardrailSettings,
  type GlobalSettings,
  type HarnessDescriptor,
  type HarnessId,
  type IngressAggregateStats,
  type IngressProcessResult,
  type Item,
  type ItemCloseResult,
  type ItemEvent,
  type ItemPriority,
  type ItemStatus,
  type ItemTinaWakeStatus,
  type MemoryLayer,
  type PreviewDiffResult,
  type PreviewFileResult,
  type PreviewTarget,
  type Project,
  type QueuedMessage,
  type Session,
  type SessionRolloverResult,
  type ThemeMode,
  type ThinkingLevel,
  type ToolCallRecord,
  type TranscriptTurnSummary,
  type TriageResult,
  type TurnStep,
  type TurnThinkingStep,
  type TurnToolsStep,
  type UsageLedgerEntry,
} from '@tina/core';
import {
  DaemonRpcError,
  TinaDaemonClient,
  type ConnectionState,
  type TinaDaemonClientLike,
} from '../lib/daemon-client.js';
import { modelMatchesId } from '../lib/model-helpers.js';

const THEME_STORAGE_KEY = 'tina.theme';
const ACCENT_STORAGE_KEY = 'tina.accent';

export interface StreamingToolCall {
  toolCallId: string;
  toolName: string;
  status: 'running' | 'completed' | 'error';
  inputSummary?: string;
  rawInput?: unknown;
  ok?: boolean;
  outputSummary?: string;
  rawOutput?: unknown;
  durationMs?: number;
  startedAt: number;
}

export type StreamingPhase = 'starting' | 'thinking' | 'tool' | 'responding';

export interface StreamingBuffer {
  turnId: string;
  startedAt: number;
  phase: StreamingPhase;
  activeToolName?: string;
  text: string;
  reasoning: string;
  reasoningStartedAt?: number;
  reasoningEndedAt?: number;
  thinkingTokens?: number;
  toolCalls: StreamingToolCall[];
  steps: TurnStep[];
  active: boolean;
}

function parseIsoMs(iso: string | undefined, fallbackMs: number): number {
  if (!iso) return fallbackMs;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : fallbackMs;
}

interface BootstrapSnapshot {
  httpUrl: string;
  projects: Project[];
  bots: Bot[];
  items: Item[];
  approvals: Approval[];
  harnesses: HarnessDescriptor[];
  globalSettings: GlobalSettings | null;
  sessions: Session[];
  preferredMainId: string | null;
}

// Single-flight bootstrap deduplication keyed by client instance so React
// <StrictMode> double-mount effects never race two cold-start `Tina · Main` creations.
const inFlightBootstrapByClient = new WeakMap<
  TinaDaemonClientLike,
  Promise<BootstrapSnapshot>
>();

function closeActiveStepInSteps(
  steps: readonly TurnStep[],
  nowMs: number,
  options?: { onlyIfToolsIdle?: boolean; mode?: 'completed' | 'interrupted' },
): TurnStep[] {
  if (steps.length === 0) return [];
  const last = steps[steps.length - 1]!;
  if (last.status !== 'running') {
    return steps.map((s) =>
      s.kind === 'thinking'
        ? { ...s }
        : { ...s, toolCalls: s.toolCalls.map((tc) => ({ ...tc })) },
    );
  }
  if (
    options?.onlyIfToolsIdle &&
    last.kind === 'tools' &&
    last.toolCalls.some((tc) => tc.status === 'running')
  ) {
    return steps.map((s) =>
      s.kind === 'thinking'
        ? { ...s }
        : { ...s, toolCalls: s.toolCalls.map((tc) => ({ ...tc })) },
    );
  }

  const endedAt = new Date(nowMs).toISOString();
  const mode = options?.mode ?? 'completed';
  const startMs = parseIsoMs(last.startedAt, nowMs);
  const wallMs = Math.max(0, nowMs - startMs);

  let closedLast: TurnStep;
  if (last.kind === 'thinking') {
    closedLast = {
      ...last,
      endedAt,
      durationMs: Math.max(1, wallMs),
      status: mode === 'interrupted' ? 'interrupted' : 'completed',
    };
  } else {
    const settledCalls: ToolCallRecord[] = last.toolCalls.map((tc) =>
      tc.status === 'running'
        ? {
            ...tc,
            endedAt,
            status:
              mode === 'interrupted'
                ? 'interrupted'
                : tc.ok === false
                  ? 'error'
                  : 'completed',
          }
        : { ...tc },
    );
    const hasFailure = settledCalls.some(
      (tc) => tc.status === 'error' || tc.ok === false,
    );
    const hasInterrupted =
      mode === 'interrupted' ||
      settledCalls.some((tc) => tc.status === 'interrupted');
    const maxToolMs = settledCalls.reduce(
      (max, tc) => Math.max(max, tc.durationMs ?? 0),
      0,
    );
    closedLast = {
      ...last,
      toolCalls: settledCalls,
      endedAt,
      durationMs: wallMs > 0 ? wallMs : maxToolMs,
      status: hasInterrupted
        ? 'interrupted'
        : hasFailure
          ? 'failed'
          : 'completed',
    };
  }

  return [...steps.slice(0, -1), closedLast];
}

function applyReasoningToSteps(
  prevSteps: readonly TurnStep[],
  input: { stepId?: string; text: string },
  nowMs: number,
): TurnStep[] {
  if (!input.text) return [...prevSteps];

  if (input.stepId) {
    const existingIdx = prevSteps.findIndex(
      (s) => s.id === input.stepId && s.kind === 'thinking',
    );
    if (existingIdx >= 0) {
      return prevSteps.map((step, i) =>
        i === existingIdx && step.kind === 'thinking'
          ? {
              ...step,
              content: step.content + input.text,
              status: 'running',
              endedAt: undefined,
            }
          : step,
      );
    }
    const cleaned = input.text.replace(/^\n+/, '');
    if (!cleaned) return [...prevSteps];
    const settled = closeActiveStepInSteps(prevSteps, nowMs);
    const nextStep: TurnThinkingStep = {
      id: input.stepId,
      kind: 'thinking',
      content: cleaned,
      startedAt: new Date(nowMs).toISOString(),
      status: 'running',
    };
    return [...settled, nextStep];
  }

  const last = prevSteps[prevSteps.length - 1];
  if (last && last.kind === 'thinking' && last.status === 'running') {
    return [
      ...prevSteps.slice(0, -1),
      {
        ...last,
        content: last.content + input.text,
      },
    ];
  }

  const cleaned = input.text.replace(/^\n+/, '');
  if (!cleaned) return [...prevSteps];
  const settled = closeActiveStepInSteps(prevSteps, nowMs);
  const nextStep: TurnThinkingStep = {
    id: `step_${settled.length + 1}`,
    kind: 'thinking',
    content: cleaned,
    startedAt: new Date(nowMs).toISOString(),
    status: 'running',
  };
  return [...settled, nextStep];
}

function applyToolCallToSteps(
  prevSteps: readonly TurnStep[],
  input: {
    stepId?: string;
    toolCallId: string;
    toolName: string;
    inputSummary?: string;
    rawInput?: unknown;
  },
  nowMs: number,
): TurnStep[] {
  const nowIso = new Date(nowMs).toISOString();

  // Update in-place if this toolCallId already exists in any tools step.
  const existingStepIdx = prevSteps.findIndex(
    (s) =>
      s.kind === 'tools' &&
      s.toolCalls.some((tc) => tc.toolCallId === input.toolCallId),
  );
  if (existingStepIdx >= 0) {
    return prevSteps.map((step, i) => {
      if (i !== existingStepIdx || step.kind !== 'tools') return step;
      return {
        ...step,
        status: 'running',
        endedAt: undefined,
        toolCalls: step.toolCalls.map((tc) =>
          tc.toolCallId === input.toolCallId
            ? {
                ...tc,
                toolName: input.toolName || tc.toolName,
                ...(input.inputSummary !== undefined
                  ? { inputSummary: input.inputSummary }
                  : {}),
                ...(input.rawInput !== undefined ? { rawInput: input.rawInput } : {}),
              }
            : tc,
        ),
      };
    });
  }

  const newRecord: ToolCallRecord = {
    toolCallId: input.toolCallId,
    toolName: input.toolName,
    status: 'running',
    ...(input.inputSummary !== undefined ? { inputSummary: input.inputSummary } : {}),
    ...(input.rawInput !== undefined ? { rawInput: input.rawInput } : {}),
    startedAt: nowIso,
  };

  if (input.stepId) {
    const matchIdx = prevSteps.findIndex(
      (s) => s.id === input.stepId && s.kind === 'tools',
    );
    if (matchIdx >= 0) {
      return prevSteps.map((step, i) =>
        i === matchIdx && step.kind === 'tools'
          ? {
              ...step,
              status: 'running',
              endedAt: undefined,
              toolCalls: [...step.toolCalls, newRecord],
            }
          : step,
      );
    }
    const settled = closeActiveStepInSteps(prevSteps, nowMs);
    const nextStep: TurnToolsStep = {
      id: input.stepId,
      kind: 'tools',
      toolCalls: [newRecord],
      startedAt: nowIso,
      status: 'running',
    };
    return [...settled, nextStep];
  }

  const last = prevSteps[prevSteps.length - 1];
  if (last && last.kind === 'tools') {
    return [
      ...prevSteps.slice(0, -1),
      {
        ...last,
        status: 'running',
        endedAt: undefined,
        toolCalls: [...last.toolCalls, newRecord],
      },
    ];
  }

  const settled = closeActiveStepInSteps(prevSteps, nowMs);
  const nextStep: TurnToolsStep = {
    id: `step_${settled.length + 1}`,
    kind: 'tools',
    toolCalls: [newRecord],
    startedAt: nowIso,
    status: 'running',
  };
  return [...settled, nextStep];
}

function applyToolResultToSteps(
  prevSteps: readonly TurnStep[],
  input: {
    stepId?: string;
    toolCallId: string;
    toolName?: string;
    ok: boolean;
    outputSummary?: string;
    rawOutput?: unknown;
    durationMs?: number;
  },
  nowMs: number,
): TurnStep[] {
  const nowIso = new Date(nowMs).toISOString();

  const matchIdx = prevSteps.findIndex(
    (s) =>
      s.kind === 'tools' &&
      (s.toolCalls.some((tc) => tc.toolCallId === input.toolCallId) ||
        (input.stepId !== undefined && s.id === input.stepId)),
  );

  if (matchIdx >= 0) {
    return prevSteps.map((step, i) => {
      if (i !== matchIdx || step.kind !== 'tools') return step;
      const hasCall = step.toolCalls.some(
        (tc) => tc.toolCallId === input.toolCallId,
      );
      const nextCalls: ToolCallRecord[] = hasCall
        ? step.toolCalls.map((tc) => {
            if (tc.toolCallId !== input.toolCallId) return tc;
            const callStartMs = parseIsoMs(tc.startedAt, nowMs);
            return {
              ...tc,
              toolName: input.toolName || tc.toolName,
              status: input.ok ? 'completed' : 'error',
              ok: input.ok,
              ...(input.outputSummary !== undefined
                ? { outputSummary: input.outputSummary }
                : {}),
              ...(input.rawOutput !== undefined ? { rawOutput: input.rawOutput } : {}),
              durationMs: input.durationMs ?? Math.max(0, nowMs - callStartMs),
              endedAt: nowIso,
            };
          })
        : [
            ...step.toolCalls,
            {
              toolCallId: input.toolCallId,
              toolName: input.toolName ?? 'tool',
              status: input.ok ? 'completed' : 'error',
              ok: input.ok,
              ...(input.outputSummary !== undefined
                ? { outputSummary: input.outputSummary }
                : {}),
              ...(input.rawOutput !== undefined ? { rawOutput: input.rawOutput } : {}),
              durationMs: input.durationMs ?? 0,
              startedAt: nowIso,
              endedAt: nowIso,
            },
          ];

      const stillRunning = nextCalls.some((tc) => tc.status === 'running');
      const hasFailure = nextCalls.some(
        (tc) => tc.status === 'error' || tc.ok === false,
      );
      const stepStartMs = parseIsoMs(step.startedAt, nowMs);
      const wallMs = Math.max(0, nowMs - stepStartMs);
      const maxToolMs = nextCalls.reduce(
        (max, tc) => Math.max(max, tc.durationMs ?? 0),
        0,
      );

      return {
        ...step,
        toolCalls: nextCalls,
        ...(stillRunning
          ? { status: 'running' as const, endedAt: undefined }
          : {
              status: hasFailure ? ('failed' as const) : ('completed' as const),
              endedAt: nowIso,
              durationMs: wallMs > 0 ? wallMs : maxToolMs,
            }),
      };
    });
  }

  const settled = closeActiveStepInSteps(prevSteps, nowMs);
  const nextStep: TurnToolsStep = {
    id: input.stepId ?? `step_${settled.length + 1}`,
    kind: 'tools',
    toolCalls: [
      {
        toolCallId: input.toolCallId,
        toolName: input.toolName ?? 'tool',
        status: input.ok ? 'completed' : 'error',
        ok: input.ok,
        ...(input.outputSummary !== undefined
          ? { outputSummary: input.outputSummary }
          : {}),
        ...(input.rawOutput !== undefined ? { rawOutput: input.rawOutput } : {}),
        durationMs: input.durationMs ?? 0,
        startedAt: nowIso,
        endedAt: nowIso,
      },
    ],
    startedAt: nowIso,
    endedAt: nowIso,
    durationMs: input.durationMs ?? 0,
    status: input.ok ? 'completed' : 'failed',
  };
  return [...settled, nextStep];
}

export interface PendingItemOptimisticTurn {
  prompt: string;
  startedAt: number;
  timestamp: string;
}

export interface ItemWakeState {
  status: ItemTinaWakeStatus;
  error?: string;
}

export interface PreviewTab {
  id: string;
  title: string;
  target: PreviewTarget;
  inlinePatch?: string;
}

export interface ToastNotice {
  id: string;
  level: 'info' | 'success' | 'warning' | 'error';
  message: string;
}

export interface UsageSummaryData {
  totalInputTokens: number;
  totalOutputTokens: number;
  totalTokens: number;
  totalCostUsd: number;
  entries: UsageLedgerEntry[];
}

export interface TinaStoreValue {
  // Appearance
  theme: ThemeMode;
  accent: AccentPalette;
  setTheme: (theme: ThemeMode) => void;
  setAccent: (accent: AccentPalette) => void;

  // Connection & Status
  connectionState: ConnectionState;
  daemonHttpUrl: string;
  loading: boolean;
  toast: ToastNotice | null;
  notify: (message: string, level?: ToastNotice['level']) => void;
  clearToast: () => void;

  // Domain State
  projects: Project[];
  bots: Bot[];
  sessions: Session[];
  items: Item[];
  approvals: Approval[];
  harnesses: HarnessDescriptor[];
  usageSummary: UsageSummaryData;
  cronJobs: CronJob[];
  channels: Channel[];
  filterRules: FilterRule[];
  ingressStats: IngressAggregateStats;
  recentTriageResults: TriageResult[];
  globalSettings: GlobalSettings;

  // Active Navigation
  activeSessionId: string | null;
  activeSession: Session | null;
  activeBot: Bot | null;
  selectedItemId: string | null;
  selectedItem: Item | null;
  projectFilterId: string | null;
  sidebarCollapsed: boolean;
  settingsOpen: boolean;
  settingsTab: SettingsTabId;
  commandPaletteOpen: boolean;

  setActiveSessionId: (sessionId: string | null) => void;
  setSelectedItemId: (itemId: string | null) => void;
  setProjectFilterId: (projectId: string | null) => void;
  setSidebarCollapsed: (collapsed: boolean | ((prev: boolean) => boolean)) => void;
  openSettings: (tab?: SettingsTabId) => void;
  setSettingsOpen: (open: boolean) => void;
  setSettingsTab: (tab: SettingsTabId) => void;
  setCommandPaletteOpen: (open: boolean | ((prev: boolean) => boolean)) => void;

  // Transcripts, Item Events & Streaming
  turnsBySessionId: Record<string, TranscriptTurnSummary[]>;
  streamingBySessionId: Record<string, StreamingBuffer>;
  queueBySessionId: Record<string, QueuedMessage[]>;
  itemEventsByItemId: Record<string, ItemEvent[]>;
  itemWakeStatusByItemId: Record<string, ItemWakeState>;
  pendingItemByItemId: Record<string, PendingItemOptimisticTurn>;
  liveSessionIdByItemId: Record<string, string>;
  itemErrorsByItemId: Record<string, string>;
  stepExpandedByKey: Record<string, boolean>;
  toolDetailExpandedByKey: Record<string, boolean>;
  toggleTurnStepOpen: (stepKey: string) => void;
  toggleTurnStepToolDetailOpen: (toolDetailKey: string) => void;
  loadSessionHistory: (sessionId: string) => Promise<TranscriptTurnSummary[]>;
  loadSessionQueue: (sessionId: string) => Promise<QueuedMessage[]>;
  loadItemEvents: (itemId: string) => Promise<ItemEvent[]>;
  commentOnItem: (
    itemId: string,
    content: string,
    attachments?: Array<{ path: string; mimeType?: string }>,
  ) => Promise<void>;
  openBotSession: (sessionId: string) => Promise<void>;
  removeQueuedMessage: (sessionId: string, queueId: string) => Promise<void>;
  interruptNowQueuedMessage: (sessionId: string, queueId: string) => Promise<void>;

  // Preview Split Pane (multi-tab)
  previewTabs: PreviewTab[];
  activePreviewTabId: string | null;
  openPreview: (target: PreviewTarget, inlinePatch?: string) => void;
  selectPreviewTab: (tabId: string) => void;
  closePreviewTab: (tabId: string) => void;
  closeAllPreviews: () => void;
  readPreviewFile: (
    path: string,
    baseDir?: string,
    sessionId?: string,
  ) => Promise<PreviewFileResult>;
  readPreviewDiff: (params: {
    sessionId?: string;
    worktreePath?: string;
    commitSha?: string;
    filePath?: string;
  }) => Promise<PreviewDiffResult>;

  // RPC Actions
  refreshAll: () => Promise<void>;
  refreshUsageAndAutomation: () => Promise<void>;
  selectBot: (botId: string) => Promise<Session>;
  createSession: (botId: string, title?: string) => Promise<Session>;
  renameSession: (sessionId: string, title: string) => Promise<Session | null>;
  deleteSession: (sessionId: string) => Promise<void>;
  sendMessage: (params: {
    sessionId: string;
    prompt: string;
    linkedItemId?: string | null;
    attachments?: Array<{ path: string; mimeType?: string }>;
    harnessId?: HarnessId;
    modelId?: string;
    thinkingLevel?: ThinkingLevel;
    deliveryMode?: DeliveryMode;
  }) => Promise<void>;
  sendItemMessage: (itemId: string, prompt: string) => Promise<void>;
  stopSession: (sessionId: string) => Promise<void>;
  rolloverSession: (sessionId?: string) => Promise<SessionRolloverResult | null>;
  forkSession: (sessionId: string, fromTurnId: string) => Promise<Session>;
  rewindSession: (sessionId: string, toTurnId: string) => Promise<void>;
  switchSessionModel: (
    sessionId: string,
    modelId: string,
    thinkingLevel?: ThinkingLevel,
  ) => Promise<void>;
  switchSessionHarness: (
    sessionId: string,
    harnessId: HarnessId,
    modelId?: string,
    thinkingLevel?: ThinkingLevel,
  ) => Promise<void>;

  createBot: (params: {
    slug?: string;
    name: string;
    description?: string;
    systemPrompt?: string | null;
    defaultHarnessId?: HarnessId | null;
    defaultModelId?: string | null;
    defaultThinkingLevel?: ThinkingLevel;
    maxHops?: number;
    tokenBudget?: number;
  }) => Promise<Bot>;
  updateBot: (params: {
    botId: string;
    name?: string;
    description?: string | null;
    systemPrompt?: string | null;
    defaultHarnessId?: HarnessId | null;
    defaultModelId?: string | null;
    defaultThinkingLevel?: ThinkingLevel;
    maxHops?: number;
    tokenBudget?: number;
  }) => Promise<Bot>;
  deleteBot: (botId: string) => Promise<void>;
  updateGlobalSettings: (params: {
    guardrails?: Partial<GlobalGuardrailSettings>;
  }) => Promise<GlobalSettings>;

  createItem: (params: {
    title: string;
    summary?: string;
    projectId?: string | null;
    priority?: ItemPriority;
  }) => Promise<Item>;
  updateItemStatus: (item: Item, status: ItemStatus) => Promise<Item>;
  closeItem: (itemId: string) => Promise<ItemCloseResult | null>;
  resolveApproval: (params: {
    approvalId: string;
    selectedOptionId?: string;
    selectedOptionIds?: string[];
    userNote?: string;
  }) => Promise<{ ok: boolean; conflict?: boolean; message?: string }>;

  scanHarnesses: (forceRescan?: boolean) => Promise<HarnessDescriptor[]>;

  readMemory: (params: {
    layer: MemoryLayer;
    botSlug?: string;
    projectId?: string;
    projectRoot?: string;
  }) => Promise<{ path: string; content: string; exists: boolean }>;
  writeMemory: (params: {
    layer: MemoryLayer;
    content: string;
    botSlug?: string;
    projectId?: string;
    projectRoot?: string;
  }) => Promise<void>;
  rememberRedline: (params: {
    layer: Exclude<MemoryLayer, 'bot_soul'>;
    text: string;
    botSlug?: string;
    projectId?: string;
    projectRoot?: string;
  }) => Promise<void>;
  forgetMemory: (params: {
    layer: Exclude<MemoryLayer, 'bot_soul'>;
    query: string;
    botSlug?: string;
    projectId?: string;
    projectRoot?: string;
  }) => Promise<number>;

  createCronJob: (params: {
    name: string;
    scheduleExpr: string;
    timezone?: string;
    botId?: string;
    projectId?: string | null;
    promptTemplate: string;
    enabled?: boolean;
  }) => Promise<CronJob | null>;
  updateCronJob: (params: {
    cronJobId: string;
    name?: string;
    scheduleExpr?: string;
    timezone?: string;
    botId?: string;
    promptTemplate?: string;
    enabled?: boolean;
  }) => Promise<CronJob | null>;
  toggleCronJob: (job: CronJob) => Promise<void>;
  deleteCronJob: (cronJobId: string) => Promise<void>;
  triggerCronJob: (cronJobId: string) => Promise<CronTriggerResult | null>;

  createChannel: (params: {
    name: string;
    type: ChannelType;
    enabled?: boolean;
    configJson?: string;
    debounceMs?: number;
  }) => Promise<Channel | null>;
  updateChannel: (params: {
    channelId: string;
    name?: string;
    enabled?: boolean;
    configJson?: string;
    debounceMs?: number;
  }) => Promise<Channel | null>;
  toggleChannel: (channel: Channel) => Promise<void>;
  deleteChannel: (channelId: string) => Promise<void>;
  createFilterRule: (params: {
    channelId: string;
    name: string;
    matchPattern?: string;
    senderAllowlistJson?: string | null;
    chatAllowlistJson?: string | null;
    action: FilterRuleAction;
    targetBotId?: string | null;
  }) => Promise<void>;
  updateFilterRule: (params: {
    filterRuleId: string;
    name?: string;
    matchPattern?: string | null;
    senderAllowlistJson?: string | null;
    chatAllowlistJson?: string | null;
    action?: FilterRuleAction;
    targetBotId?: string | null;
    enabled?: boolean;
  }) => Promise<void>;
  deleteFilterRule: (filterRuleId: string) => Promise<void>;
  simulateIngressMessage: (params: {
    channelId: string;
    conversationId?: string;
    conversationName?: string;
    senderId?: string;
    senderName?: string;
    text: string;
    mentionsBot?: boolean;
    bypassDebounce?: boolean;
  }) => Promise<IngressProcessResult | null>;
}

export type SettingsTabId =
  | 'appearance'
  | 'tina'
  | 'harnesses'
  | 'channels'
  | 'cron';

const TinaStoreContext = createContext<TinaStoreValue | null>(null);

function readStoredTheme(): ThemeMode {
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    return raw === 'dark' ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

function readStoredAccent(): AccentPalette {
  try {
    const raw = window.localStorage.getItem(ACCENT_STORAGE_KEY);
    return raw === 'terracotta' ? 'terracotta' : 'slate';
  } catch {
    return 'slate';
  }
}

function previewTabKey(target: PreviewTarget): string {
  switch (target.kind) {
    case 'diff':
      return `diff:${target.sessionId}:${target.scope}:${target.commitSha ?? target.turnId ?? target.filePath ?? 'worktree'}`;
    case 'file': {
      const isAbsolute =
        target.path.startsWith('/') ||
        /^[a-zA-Z]:[\\/]/.test(target.path) ||
        target.path.startsWith('\\\\');
      if (!isAbsolute && (target.baseDir || target.sessionId)) {
        return `file:${target.baseDir ?? target.sessionId}:${target.path}`;
      }
      return `file:${target.path}`;
    }
    case 'url':
      return `url:${target.url}`;
  }
}

function isApprovalConflictError(err: unknown): boolean {
  const conflictCodes = new Set<number>([
    JsonRpcErrorCode.OPTIMISTIC_LOCK_CONFLICT,
    JsonRpcErrorCode.APPROVAL_ALREADY_RESOLVED,
  ]);
  if (err instanceof DaemonRpcError && conflictCodes.has(err.code)) {
    return true;
  }
  if (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    typeof (err as { code?: unknown }).code === 'number' &&
    conflictCodes.has((err as { code: number }).code)
  ) {
    return true;
  }
  if (err instanceof Error) {
    return /\bCONFLICT\b|already\s+(?:resolved|cancelled)/i.test(err.message);
  }
  return false;
}

export function isCronSession(
  session: Pick<Session, 'id' | 'kind' | 'title'>,
  cronSessionIds?: ReadonlySet<string>,
): boolean {
  if (cronSessionIds?.has(session.id)) return true;
  if (session.kind === 'direct') return true;
  if (typeof session.title === 'string' && /^Cron\s*[·:]/i.test(session.title.trim())) {
    return true;
  }
  return false;
}

export function findLatestActiveSessionForBot(
  sessionList: readonly Session[],
  botId: string,
  cronSessionIds?: ReadonlySet<string>,
): Session | null {
  const active = sessionList.filter(
    (s) =>
      s.botId === botId &&
      s.status !== 'archived' &&
      !isCronSession(s, cronSessionIds) &&
      !(s.kind === 'item_primary' && s.botId === TINA_SYSTEM_BOT_ID),
  );
  if (active.length === 0) return null;
  active.sort((a, b) => {
    // Strictly prefer `bot_main` sessions (especially for Tina) over forks/item sessions
    const aRank = a.kind === 'bot_main' ? 0 : a.kind === 'item_primary' ? 2 : 1;
    const bRank = b.kind === 'bot_main' ? 0 : b.kind === 'item_primary' ? 2 : 1;
    if (aRank !== bRank) return aRank - bRank;
    return b.updatedAt.localeCompare(a.updatedAt);
  });
  return active[0] ?? null;
}

export function resolvePreferredHarnessAndModel(
  harnesses: readonly HarnessDescriptor[],
  preferredHarnessId?: HarnessId | null,
  preferredModelId?: string | null,
): { harnessId: HarnessId; modelId: string } {
  const available = harnesses.filter((h) => h.available);
  const preferredAvailable = preferredHarnessId
    ? available.find((h) => h.id === preferredHarnessId)
    : undefined;

  let chosenHarness: HarnessDescriptor | undefined;
  if (preferredAvailable) {
    chosenHarness = preferredAvailable;
  } else if (available.length > 0) {
    chosenHarness = available.find((h) => h.id !== 'mock') ?? available[0];
  } else if (preferredHarnessId) {
    chosenHarness = harnesses.find((h) => h.id === preferredHarnessId);
  }

  const harnessId: HarnessId = chosenHarness?.id ?? preferredHarnessId ?? 'mock';
  const models = chosenHarness?.models ?? [];
  const trimmedModel = preferredModelId?.trim() ?? '';

  if (
    trimmedModel &&
    trimmedModel !== 'default' &&
    (models.length === 0 || models.some((m) => modelMatchesId(m, trimmedModel)))
  ) {
    return { harnessId, modelId: trimmedModel };
  }

  if (models.length > 0) {
    return { harnessId, modelId: models[0]!.id };
  }

  return { harnessId, modelId: trimmedModel || 'default' };
}

export interface TinaStoreProviderProps {
  client?: TinaDaemonClientLike;
  children: ReactNode;
}

export function TinaStoreProvider({ client: providedClient, children }: TinaStoreProviderProps) {
  const clientRef = useRef<TinaDaemonClientLike>(providedClient ?? new TinaDaemonClient());
  const client = clientRef.current;

  const [theme, setThemeState] = useState<ThemeMode>(readStoredTheme);
  const [accent, setAccentState] = useState<AccentPalette>(readStoredAccent);
  const [connectionState, setConnectionState] = useState<ConnectionState>('connecting');
  const [daemonHttpUrl, setDaemonHttpUrl] = useState<string>(client.httpUrl);
  const [loading, setLoading] = useState<boolean>(true);
  const [toast, setToast] = useState<ToastNotice | null>(null);

  const [projects, setProjects] = useState<Project[]>([]);
  const [bots, setBots] = useState<Bot[]>([]);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [items, setItems] = useState<Item[]>([]);
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [harnesses, setHarnesses] = useState<HarnessDescriptor[]>([]);
  const [usageSummary, setUsageSummary] = useState<UsageSummaryData>({
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalTokens: 0,
    totalCostUsd: 0,
    entries: [],
  });
  const [cronJobs, setCronJobs] = useState<CronJob[]>([]);
  const [channels, setChannels] = useState<Channel[]>([]);
  const [filterRules, setFilterRules] = useState<FilterRule[]>([]);
  const [ingressStats, setIngressStats] = useState<IngressAggregateStats>({
    received: 0,
    blocked: 0,
    deduped: 0,
    merged: 0,
    passed: 0,
    ignored: 0,
    updatedItem: 0,
    createdItem: 0,
    byChannel: [],
  });
  const [recentTriageResults, setRecentTriageResults] = useState<TriageResult[]>([]);
  const [globalSettings, setGlobalSettings] = useState<GlobalSettings>({
    guardrails: {
      maxHops: DEFAULT_BOT_HOP_MAX_DEPTH,
      tokenBudget: DEFAULT_BOT_HOP_TOKEN_BUDGET,
    },
  });

  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
  const [projectFilterId, setProjectFilterId] = useState<string | null>(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(false);
  const [settingsOpen, setSettingsOpen] = useState<boolean>(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTabId>('appearance');
  const [commandPaletteOpen, setCommandPaletteOpen] = useState<boolean>(false);

  const [turnsBySessionId, setTurnsBySessionId] = useState<
    Record<string, TranscriptTurnSummary[]>
  >({});
  const [streamingBySessionId, setStreamingBySessionId] = useState<
    Record<string, StreamingBuffer>
  >({});
  const [queueBySessionId, setQueueBySessionId] = useState<
    Record<string, QueuedMessage[]>
  >({});
  const [itemEventsByItemId, setItemEventsByItemId] = useState<
    Record<string, ItemEvent[]>
  >({});
  const [itemWakeStatusByItemId, setItemWakeStatusByItemId] = useState<
    Record<string, ItemWakeState>
  >({});
  const [pendingItemByItemId] = useState<
    Record<string, PendingItemOptimisticTurn>
  >({});
  const [liveSessionIdByItemId, setLiveSessionIdByItemId] = useState<Record<string, string>>({});
  const [itemErrorsByItemId, setItemErrorsByItemId] = useState<Record<string, string>>({});
  const [stepExpandedByKey, setStepExpandedByKey] = useState<Record<string, boolean>>({});
  const [toolDetailExpandedByKey, setToolDetailExpandedByKey] = useState<
    Record<string, boolean>
  >({});

  const toggleTurnStepOpen = useCallback((stepKey: string) => {
    setStepExpandedByKey((prev) => ({
      ...prev,
      [stepKey]: !prev[stepKey],
    }));
  }, []);

  const toggleTurnStepToolDetailOpen = useCallback((toolDetailKey: string) => {
    setToolDetailExpandedByKey((prev) => ({
      ...prev,
      [toolDetailKey]: !prev[toolDetailKey],
    }));
  }, []);

  const migratePendingTurnUiKey = useCallback(
    (sessionId: string, prevTurnId: string | undefined, nextTurnId: string) => {
      if (!prevTurnId || prevTurnId === nextTurnId || !prevTurnId.startsWith('pending_')) {
        return;
      }
      const fromPrefix = `${sessionId}:${prevTurnId}:`;
      const toPrefix = `${sessionId}:${nextTurnId}:`;
      const migrateRecord = (prev: Record<string, boolean>): Record<string, boolean> => {
        let changed = false;
        const next: Record<string, boolean> = {};
        for (const [k, v] of Object.entries(prev)) {
          if (k.startsWith(fromPrefix)) {
            changed = true;
            const migratedKey = `${toPrefix}${k.slice(fromPrefix.length)}`;
            next[migratedKey] = prev[migratedKey] ?? v;
          } else {
            next[k] = v;
          }
        }
        return changed ? next : prev;
      };
      setStepExpandedByKey(migrateRecord);
      setToolDetailExpandedByKey(migrateRecord);
    },
    [],
  );

  const [previewTabs, setPreviewTabs] = useState<PreviewTab[]>([]);
  const [activePreviewTabId, setActivePreviewTabId] = useState<string | null>(null);

  const sessionsRef = useRef<Session[]>(sessions);
  sessionsRef.current = sessions;
  const approvalsRef = useRef<Approval[]>(approvals);
  approvalsRef.current = approvals;
  const activeSessionIdRef = useRef<string | null>(activeSessionId);
  activeSessionIdRef.current = activeSessionId;
  const selectedItemIdRef = useRef<string | null>(selectedItemId);
  selectedItemIdRef.current = selectedItemId;
  const prevConnectionStateRef = useRef<ConnectionState>('connecting');
  const streamingBySessionIdRef = useRef<Record<string, StreamingBuffer>>(streamingBySessionId);
  streamingBySessionIdRef.current = streamingBySessionId;
  const cancelledTurnIdsRef = useRef<Set<string>>(new Set());
  const cancelledWorkerIdsRef = useRef<Set<string>>(new Set());
  const stoppingSessionIdsRef = useRef<Set<string>>(new Set());

  const rememberCancelledTurnId = useCallback((turnId?: string | null) => {
    if (!turnId || turnId.startsWith('pending_')) return;
    const set = cancelledTurnIdsRef.current;
    set.add(turnId);
    if (set.size > 200) {
      const oldest = set.values().next().value;
      if (oldest) set.delete(oldest);
    }
  }, []);

  const rememberCancelledWorkerId = useCallback((workerId?: string | null) => {
    if (!workerId) return;
    const set = cancelledWorkerIdsRef.current;
    set.add(workerId);
    if (set.size > 200) {
      const oldest = set.values().next().value;
      if (oldest) set.delete(oldest);
    }
  }, []);

  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const notify = useCallback((message: string, level: ToastNotice['level'] = 'info') => {
    const id = `toast_${Date.now()}`;
    setToast({ id, level, message });
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => {
      setToast((curr) => (curr?.id === id ? null : curr));
    }, 3600);
  }, []);

  const clearToast = useCallback(() => setToast(null), []);

  const setTheme = useCallback((next: ThemeMode) => {
    setThemeState(next);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // Ignore storage failures in restricted contexts.
    }
  }, []);

  const setAccent = useCallback((next: AccentPalette) => {
    setAccentState(next);
    try {
      window.localStorage.setItem(ACCENT_STORAGE_KEY, next);
    } catch {
      // Ignore storage failures.
    }
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle('dark', theme === 'dark');
    root.dataset['theme'] = theme;
    root.dataset['accent'] = accent;
  }, [theme, accent]);

  const loadSessionHistory = useCallback(
    async (sessionId: string): Promise<TranscriptTurnSummary[]> => {
      try {
        const res = await client.call('sessions.history', { sessionId });
        const turns = res.activeTurns ?? [];
        setTurnsBySessionId((prev) => {
          const existing = prev[sessionId] ?? [];
          const isActivelyStreaming = Boolean(streamingBySessionIdRef.current[sessionId]?.active);
          if (isActivelyStreaming) {
            const optimisticPending = existing.filter(
              (t) => t.role === 'user' && t.turnId.startsWith('pending_'),
            );
            const missingOptimistic = optimisticPending.filter(
              (opt) =>
                !turns.some(
                  (persisted) =>
                    persisted.role === 'user' && persisted.content === opt.content,
                ),
            );
            if (missingOptimistic.length > 0) {
              return {
                ...prev,
                [sessionId]: [...turns, ...missingOptimistic],
              };
            }
          }
          return {
            ...prev,
            [sessionId]: turns,
          };
        });
        return turns;
      } catch {
        // Session may have just been created or deleted.
        return [];
      }
    },
    [client],
  );

  const loadSessionQueue = useCallback(
    async (sessionId: string): Promise<QueuedMessage[]> => {
      try {
        const res = await client.call('sessions.queueList', { sessionId });
        const queue = Array.isArray(res?.queue) ? res.queue : [];
        setQueueBySessionId((prev) => ({
          ...prev,
          [sessionId]: queue,
        }));
        return queue;
      } catch {
        return [];
      }
    },
    [client],
  );

  const loadItemEvents = useCallback(
    async (itemId: string): Promise<ItemEvent[]> => {
      try {
        const res = await client.call('items.events', { itemId });
        const events = Array.isArray(res?.events) ? res.events : [];
        setItemEventsByItemId((prev) => ({
          ...prev,
          [itemId]: events,
        }));
        if (res?.item) {
          setItems((prev) =>
            prev.some((i) => i.id === res.item.id)
              ? prev.map((i) => (i.id === res.item.id ? res.item : i))
              : [res.item, ...prev],
          );
        }
        if (Array.isArray(res?.approvals)) {
          setApprovals((prev) => {
            const others = prev.filter((a) => a.itemId !== itemId);
            return [...res.approvals, ...others];
          });
        }
        return events;
      } catch {
        return [];
      }
    },
    [client],
  );

  const removeQueuedMessage = useCallback(
    async (sessionId: string, queueId: string): Promise<void> => {
      try {
        const res = await client.call('sessions.queueRemove', { sessionId, queueId });
        if (Array.isArray(res?.queue)) {
          setQueueBySessionId((prev) => ({
            ...prev,
            [sessionId]: res.queue,
          }));
        } else {
          setQueueBySessionId((prev) => ({
            ...prev,
            [sessionId]: (prev[sessionId] ?? []).filter((q) => q.queueId !== queueId),
          }));
        }
      } catch (err) {
        notify(
          err instanceof Error ? err.message : 'Failed to remove queued message',
          'error',
        );
      }
    },
    [client, notify],
  );

  const interruptNowQueuedMessage = useCallback(
    async (sessionId: string, queueId: string): Promise<void> => {
      try {
        const res = await client.call('sessions.queueInterruptNow', {
          sessionId,
          queueId,
        });
        if (Array.isArray(res?.queue)) {
          setQueueBySessionId((prev) => ({
            ...prev,
            [sessionId]: res.queue,
          }));
        } else {
          setQueueBySessionId((prev) => ({
            ...prev,
            [sessionId]: (prev[sessionId] ?? []).filter((q) => q.queueId !== queueId),
          }));
        }
        if (res?.session) {
          setSessions((prev) =>
            prev.map((s) => (s.id === res.session.id ? res.session : s)),
          );
        }
        void loadSessionHistory(sessionId);
      } catch (err) {
        notify(
          err instanceof Error ? err.message : 'Failed to interrupt with queued message',
          'error',
        );
      }
    },
    [client, loadSessionHistory, notify],
  );

  const refreshUsageAndAutomation = useCallback(async () => {
    try {
      const [usageRes, cronRes, chanRes, ruleRes, statsRes, recentRes] = await Promise.all([
        client.call('usage.summary'),
        client.call('cronJobs.list'),
        client.call('channels.list'),
        client.call('filterRules.list'),
        client.call('ingress.stats').catch(() => null),
        client.call('ingress.recent', { limit: 20 }).catch(() => null),
      ]);
      setUsageSummary(usageRes);
      setCronJobs(cronRes.jobs);
      setChannels(chanRes.channels);
      setFilterRules(ruleRes.filterRules);
      if (statsRes?.stats) {
        setIngressStats(statsRes.stats);
      }
      if (recentRes?.results) {
        setRecentTriageResults(recentRes.results);
      }
    } catch {
      // Non-fatal during disconnected mode.
    }
  }, [client]);

  const refreshAll = useCallback(async () => {
    setLoading(true);
    try {
      let pending = inFlightBootstrapByClient.get(client);
      if (!pending) {
        pending = (async (): Promise<BootstrapSnapshot> => {
          const ep = await client.init();

          const [
            projectsRes,
            botsRes,
            sessionsRes,
            itemsRes,
            approvalsRes,
            harnessesRes,
            settingsRes,
          ] = await Promise.all([
            client.call('projects.list'),
            client.call('bots.list'),
            client.call('sessions.list'),
            client.call('items.list'),
            client.call('approvals.list'),
            client.call('harness.scan', { forceRescan: false }),
            client.call('settings.get').catch(() => null),
          ]);

          let nextSessions = sessionsRes.sessions;
          const tinaBot = botsRes.bots.find((b) => b.id === TINA_SYSTEM_BOT_ID);
          // Ensure Tina always has a primary non-archived workspace chat session ready on first boot.
          const existingTinaActive = findLatestActiveSessionForBot(
            nextSessions,
            TINA_SYSTEM_BOT_ID,
          );
          if (!existingTinaActive) {
            const resolved = resolvePreferredHarnessAndModel(
              harnessesRes.harnesses,
              tinaBot?.defaultHarnessId,
              tinaBot?.defaultModelId,
            );
            const created = await client.call('sessions.create', {
              botId: TINA_SYSTEM_BOT_ID,
              kind: 'bot_main',
              title: 'Tina · Main',
              harnessId: resolved.harnessId,
              modelId: resolved.modelId,
            });
            nextSessions = nextSessions.some((s) => s.id === created.session.id)
              ? nextSessions
              : [created.session, ...nextSessions];
          }

          const preferredMain =
            findLatestActiveSessionForBot(nextSessions, TINA_SYSTEM_BOT_ID) ??
            nextSessions.find(
              (s) => s.status !== 'archived' && s.kind !== 'item_primary' && !isCronSession(s),
            ) ??
            nextSessions.find((s) => s.status !== 'archived' && !isCronSession(s)) ??
            nextSessions.find((s) => s.status !== 'archived') ??
            null;

          if (preferredMain && harnessesRes.harnesses.length > 0) {
            const resolved = resolvePreferredHarnessAndModel(
              harnessesRes.harnesses,
              preferredMain.harnessId,
              preferredMain.modelId,
            );
            if (
              resolved.harnessId !== preferredMain.harnessId ||
              resolved.modelId !== preferredMain.modelId
            ) {
              try {
                const updatedRes = await client.call('sessions.update', {
                  sessionId: preferredMain.id,
                  harnessId: resolved.harnessId,
                  modelId: resolved.modelId,
                });
                if (updatedRes?.session) {
                  nextSessions = nextSessions.map((s) =>
                    s.id === updatedRes.session.id ? updatedRes.session : s,
                  );
                } else {
                  nextSessions = nextSessions.map((s) =>
                    s.id === preferredMain.id
                      ? { ...s, harnessId: resolved.harnessId, modelId: resolved.modelId }
                      : s,
                  );
                }
              } catch {
                // Non-fatal if sessions.update is unavailable on an older daemon or mock.
              }
            }
          }

          return {
            httpUrl: ep.httpUrl,
            projects: projectsRes.projects,
            bots: botsRes.bots,
            items: itemsRes.items,
            approvals: approvalsRes.approvals,
            harnesses: harnessesRes.harnesses,
            globalSettings: settingsRes?.settings ?? null,
            sessions: nextSessions,
            preferredMainId: preferredMain?.id ?? null,
          };
        })().finally(() => {
          if (inFlightBootstrapByClient.get(client) === pending) {
            inFlightBootstrapByClient.delete(client);
          }
        });
        inFlightBootstrapByClient.set(client, pending);
      }

      const snapshot = await pending;
      setDaemonHttpUrl(snapshot.httpUrl);
      setProjects(snapshot.projects);
      setBots(snapshot.bots);
      setItems(snapshot.items);
      setApprovals(snapshot.approvals);
      setHarnesses(snapshot.harnesses);
      if (snapshot.globalSettings) {
        setGlobalSettings(snapshot.globalSettings);
      }

      setSessions(snapshot.sessions);
      sessionsRef.current = snapshot.sessions;
      setActiveSessionId((curr) => {
        if (
          curr &&
          snapshot.sessions.some((s) => s.id === curr && s.status !== 'archived')
        ) {
          return curr;
        }
        return snapshot.preferredMainId;
      });

      await refreshUsageAndAutomation();
    } catch (err) {
      notify(
        err instanceof Error ? `Daemon unreachable: ${err.message}` : 'Failed to connect to Daemon',
        'warning',
      );
    } finally {
      setLoading(false);
    }
  }, [client, notify, refreshUsageAndAutomation]);

  const refreshAllRef = useRef(refreshAll);
  refreshAllRef.current = refreshAll;
  const loadSessionHistoryRef = useRef(loadSessionHistory);
  loadSessionHistoryRef.current = loadSessionHistory;
  const loadSessionQueueRef = useRef(loadSessionQueue);
  loadSessionQueueRef.current = loadSessionQueue;
  const loadItemEventsRef = useRef(loadItemEvents);
  loadItemEventsRef.current = loadItemEvents;

  const syncAfterReconnect = useCallback(() => {
    void refreshAllRef.current();
    const activeSid = activeSessionIdRef.current;
    if (activeSid) {
      void loadSessionHistoryRef.current(activeSid);
      void loadSessionQueueRef.current(activeSid);
    }
    const openItemId = selectedItemIdRef.current;
    if (openItemId) {
      void loadItemEventsRef.current(openItemId);
    }
  }, []);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  // Load history & pending queue whenever active main session changes
  useEffect(() => {
    if (activeSessionId) {
      void loadSessionHistory(activeSessionId);
      void loadSessionQueue(activeSessionId);
    }
  }, [activeSessionId, loadSessionHistory, loadSessionQueue]);

  // Load chronological item_events whenever an Item is opened in the right pane
  useEffect(() => {
    if (!selectedItemId) return;
    void loadItemEvents(selectedItemId);
  }, [selectedItemId, loadItemEvents]);

  // Real-time event stream (WS with SSE fallback & auto-reconnect)
  useEffect(() => {
    let lastSyncedReconnectAt = 0;
    const triggerReconnectSync = () => {
      const now = Date.now();
      if (now - lastSyncedReconnectAt < 200) return;
      lastSyncedReconnectAt = now;
      syncAfterReconnect();
    };

    const unsubscribe = client.subscribeEvents(
      (envelope: DaemonEventEnvelope) => {
        const ev = envelope.event;
        if (
          envelope.itemId &&
          'sessionId' in ev &&
          typeof ev.sessionId === 'string' &&
          (ev.type === 'session.delta' ||
            ev.type === 'session.reasoning' ||
            ev.type === 'session.tool_call' ||
            ev.type === 'session.tool_result' ||
            ev.type === 'worker.status')
        ) {
          const itemKey = envelope.itemId;
          const sid = ev.sessionId;
          setLiveSessionIdByItemId((prev) =>
            prev[itemKey] === sid ? prev : { ...prev, [itemKey]: sid },
          );
        }
        switch (ev.type) {
          case 'session.created': {
            setSessions((prev) => {
              const next = prev.some((s) => s.id === ev.session.id)
                ? prev.map((s) => (s.id === ev.session.id ? ev.session : s))
                : [ev.session, ...prev];
              sessionsRef.current = next;
              return next;
            });
            break;
          }

          case 'session.updated': {
            setSessions((prev) => {
              const next = prev.some((s) => s.id === ev.session.id)
                ? prev.map((s) => (s.id === ev.session.id ? ev.session : s))
                : [ev.session, ...prev];
              sessionsRef.current = next;
              return next;
            });
            break;
          }

          case 'session.deleted': {
            const deletedId = ev.sessionId;
            const remaining = sessionsRef.current.filter((s) => s.id !== deletedId);
            sessionsRef.current = remaining;
            setSessions((prev) => prev.filter((s) => s.id !== deletedId));
            setStreamingBySessionId((prev) => {
              if (!(deletedId in prev)) return prev;
              const copy = { ...prev };
              delete copy[deletedId];
              return copy;
            });
            setTurnsBySessionId((prev) => {
              if (!(deletedId in prev)) return prev;
              const copy = { ...prev };
              delete copy[deletedId];
              return copy;
            });
            setQueueBySessionId((prev) => {
              if (!(deletedId in prev)) return prev;
              const copy = { ...prev };
              delete copy[deletedId];
              return copy;
            });
            if (activeSessionIdRef.current === deletedId) {
              const fallback =
                (ev.botId
                  ? findLatestActiveSessionForBot(remaining, ev.botId)
                  : null) ??
                findLatestActiveSessionForBot(remaining, TINA_SYSTEM_BOT_ID) ??
                remaining.find(
                  (s) => s.status !== 'archived' && s.kind !== 'item_primary',
                ) ??
                null;
              activeSessionIdRef.current = fallback?.id ?? null;
              setActiveSessionId(fallback?.id ?? null);
            }
            break;
          }

          case 'session.delta': {
            if (
              cancelledTurnIdsRef.current.has(ev.turnId) ||
              stoppingSessionIdsRef.current.has(ev.sessionId)
            ) {
              rememberCancelledTurnId(ev.turnId);
              break;
            }
            const prevPending = streamingBySessionIdRef.current[ev.sessionId]?.turnId;
            migratePendingTurnUiKey(ev.sessionId, prevPending, ev.turnId);
            setStreamingBySessionId((prev) => {
              const curr = prev[ev.sessionId];
              const isContinuation =
                curr &&
                (curr.turnId === ev.turnId || curr.turnId.startsWith('pending_'));
              const nowMs = Date.now();
              const prevSteps = isContinuation ? curr.steps : [];
              const nextSteps = closeActiveStepInSteps(prevSteps, nowMs, {
                onlyIfToolsIdle: true,
              });
              return {
                ...prev,
                [ev.sessionId]: {
                  turnId: ev.turnId,
                  startedAt: isContinuation ? curr.startedAt : nowMs,
                  phase: 'responding',
                  text: (isContinuation ? curr.text : '') + ev.text,
                  reasoning: isContinuation ? curr.reasoning : '',
                  reasoningStartedAt: isContinuation ? curr.reasoningStartedAt : undefined,
                  reasoningEndedAt:
                    isContinuation && curr.reasoningStartedAt && !curr.reasoningEndedAt
                      ? nowMs
                      : isContinuation
                        ? curr.reasoningEndedAt
                        : undefined,
                  thinkingTokens: isContinuation ? curr.thinkingTokens : undefined,
                  toolCalls: isContinuation ? curr.toolCalls : [],
                  steps: nextSteps,
                  active: true,
                },
              };
            });
            break;
          }

          case 'session.reasoning': {
            if (
              cancelledTurnIdsRef.current.has(ev.turnId) ||
              stoppingSessionIdsRef.current.has(ev.sessionId)
            ) {
              rememberCancelledTurnId(ev.turnId);
              break;
            }
            const prevPending = streamingBySessionIdRef.current[ev.sessionId]?.turnId;
            migratePendingTurnUiKey(ev.sessionId, prevPending, ev.turnId);
            setStreamingBySessionId((prev) => {
              const curr = prev[ev.sessionId];
              const isContinuation =
                curr &&
                (curr.turnId === ev.turnId || curr.turnId.startsWith('pending_'));
              const nowMs = Date.now();
              const prevSteps = isContinuation ? curr.steps : [];
              const nextSteps = applyReasoningToSteps(
                prevSteps,
                { stepId: ev.stepId, text: ev.text },
                nowMs,
              );
              return {
                ...prev,
                [ev.sessionId]: {
                  turnId: ev.turnId,
                  startedAt: isContinuation ? curr.startedAt : nowMs,
                  phase: 'thinking',
                  activeToolName: isContinuation ? curr.activeToolName : undefined,
                  text: isContinuation ? curr.text : '',
                  reasoning: (isContinuation ? curr.reasoning : '') + ev.text,
                  reasoningStartedAt:
                    isContinuation && curr.reasoningStartedAt
                      ? curr.reasoningStartedAt
                      : nowMs,
                  reasoningEndedAt: undefined,
                  thinkingTokens: isContinuation ? curr.thinkingTokens : undefined,
                  toolCalls: isContinuation ? curr.toolCalls : [],
                  steps: nextSteps,
                  active: true,
                },
              };
            });
            break;
          }

          case 'session.tool_call': {
            if (
              cancelledTurnIdsRef.current.has(ev.turnId) ||
              stoppingSessionIdsRef.current.has(ev.sessionId)
            ) {
              rememberCancelledTurnId(ev.turnId);
              break;
            }
            const prevPending = streamingBySessionIdRef.current[ev.sessionId]?.turnId;
            migratePendingTurnUiKey(ev.sessionId, prevPending, ev.turnId);
            setStreamingBySessionId((prev) => {
              const curr = prev[ev.sessionId];
              const isContinuation =
                curr &&
                (curr.turnId === ev.turnId || curr.turnId.startsWith('pending_'));
              const nowMs = Date.now();
              const prevTools = isContinuation ? curr.toolCalls : [];
              const inputSummary = ev.inputSummary ?? ev.argsSummary;
              const existingIdx = prevTools.findIndex(
                (tc) => tc.toolCallId === ev.toolCallId,
              );
              const nextTool: StreamingToolCall = {
                toolCallId: ev.toolCallId,
                toolName: ev.toolName,
                status: 'running',
                ...(inputSummary !== undefined ? { inputSummary } : {}),
                ...(ev.rawInput !== undefined ? { rawInput: ev.rawInput } : {}),
                startedAt:
                  existingIdx >= 0 ? prevTools[existingIdx]!.startedAt : nowMs,
              };
              const nextTools =
                existingIdx >= 0
                  ? prevTools.map((tc, i) => (i === existingIdx ? { ...tc, ...nextTool } : tc))
                  : [...prevTools, nextTool];
              const prevSteps = isContinuation ? curr.steps : [];
              const nextSteps = applyToolCallToSteps(
                prevSteps,
                {
                  stepId: ev.stepId,
                  toolCallId: ev.toolCallId,
                  toolName: ev.toolName,
                  ...(inputSummary !== undefined ? { inputSummary } : {}),
                  ...(ev.rawInput !== undefined ? { rawInput: ev.rawInput } : {}),
                },
                nowMs,
              );

              return {
                ...prev,
                [ev.sessionId]: {
                  turnId: ev.turnId,
                  startedAt: isContinuation ? curr.startedAt : nowMs,
                  phase: 'tool',
                  activeToolName: ev.toolName,
                  text: isContinuation ? curr.text : '',
                  reasoning: isContinuation ? curr.reasoning : '',
                  reasoningStartedAt: isContinuation ? curr.reasoningStartedAt : undefined,
                  reasoningEndedAt:
                    isContinuation && curr.reasoningStartedAt && !curr.reasoningEndedAt
                      ? nowMs
                      : isContinuation
                        ? curr.reasoningEndedAt
                        : undefined,
                  thinkingTokens: isContinuation ? curr.thinkingTokens : undefined,
                  toolCalls: nextTools,
                  steps: nextSteps,
                  active: true,
                },
              };
            });
            break;
          }

          case 'session.tool_result': {
            if (
              cancelledTurnIdsRef.current.has(ev.turnId) ||
              stoppingSessionIdsRef.current.has(ev.sessionId)
            ) {
              rememberCancelledTurnId(ev.turnId);
              break;
            }
            const prevPending = streamingBySessionIdRef.current[ev.sessionId]?.turnId;
            migratePendingTurnUiKey(ev.sessionId, prevPending, ev.turnId);
            setStreamingBySessionId((prev) => {
              const curr = prev[ev.sessionId];
              const isContinuation =
                curr &&
                (curr.turnId === ev.turnId || curr.turnId.startsWith('pending_'));
              const nowMs = Date.now();
              const prevTools = isContinuation ? curr.toolCalls : [];
              const hasMatch = prevTools.some((tc) => tc.toolCallId === ev.toolCallId);
              const nextTools: StreamingToolCall[] = hasMatch
                ? prevTools.map((tc) =>
                    tc.toolCallId === ev.toolCallId
                      ? {
                          ...tc,
                          toolName: ev.toolName || tc.toolName,
                          status: ev.ok ? 'completed' : 'error',
                          ok: ev.ok,
                          ...(ev.outputSummary !== undefined
                            ? { outputSummary: ev.outputSummary }
                            : {}),
                          ...(ev.rawOutput !== undefined
                            ? { rawOutput: ev.rawOutput }
                            : {}),
                          durationMs:
                            ev.durationMs ?? Math.max(0, nowMs - tc.startedAt),
                        }
                      : tc,
                  )
                : [
                    ...prevTools,
                    {
                      toolCallId: ev.toolCallId,
                      toolName: ev.toolName ?? 'tool',
                      status: ev.ok ? 'completed' : 'error',
                      ok: ev.ok,
                      ...(ev.outputSummary !== undefined
                        ? { outputSummary: ev.outputSummary }
                        : {}),
                      ...(ev.rawOutput !== undefined
                        ? { rawOutput: ev.rawOutput }
                        : {}),
                      durationMs: ev.durationMs ?? 0,
                      startedAt: nowMs,
                    },
                  ];

              const stillRunning = nextTools.find((tc) => tc.status === 'running');
              const nextPhase: StreamingPhase = stillRunning
                ? 'tool'
                : isContinuation && curr.text
                  ? 'responding'
                  : 'thinking';
              const prevSteps = isContinuation ? curr.steps : [];
              const nextSteps = applyToolResultToSteps(
                prevSteps,
                {
                  stepId: ev.stepId,
                  toolCallId: ev.toolCallId,
                  toolName: ev.toolName,
                  ok: ev.ok,
                  ...(ev.outputSummary !== undefined
                    ? { outputSummary: ev.outputSummary }
                    : {}),
                  ...(ev.rawOutput !== undefined ? { rawOutput: ev.rawOutput } : {}),
                  ...(ev.durationMs !== undefined ? { durationMs: ev.durationMs } : {}),
                },
                nowMs,
              );

              return {
                ...prev,
                [ev.sessionId]: {
                  turnId: ev.turnId,
                  startedAt: isContinuation ? curr.startedAt : nowMs,
                  phase: nextPhase,
                  activeToolName: stillRunning?.toolName,
                  text: isContinuation ? curr.text : '',
                  reasoning: isContinuation ? curr.reasoning : '',
                  reasoningStartedAt: isContinuation ? curr.reasoningStartedAt : undefined,
                  reasoningEndedAt: isContinuation ? curr.reasoningEndedAt : undefined,
                  thinkingTokens: isContinuation ? curr.thinkingTokens : undefined,
                  toolCalls: nextTools,
                  steps: nextSteps,
                  active: true,
                },
              };
            });
            break;
          }

          case 'session.aborted': {
            const completedTurnId = ev.turnId;
            rememberCancelledTurnId(ev.turnId);
            rememberCancelledWorkerId(ev.workerId);
            setSessions((prev) =>
              prev.map((s) =>
                s.id === ev.sessionId ? { ...s, status: 'aborted' } : s,
              ),
            );
            setStreamingBySessionId((prev) => {
              const curr = prev[ev.sessionId];
              if (!curr) return prev;
              if (
                completedTurnId &&
                curr.turnId !== completedTurnId &&
                !curr.turnId.startsWith('pending_')
              ) {
                return prev;
              }
              const copy = { ...prev };
              delete copy[ev.sessionId];
              return copy;
            });
            void loadSessionHistory(ev.sessionId);
            void refreshUsageAndAutomation();
            break;
          }

          case 'session.queue_updated': {
            setQueueBySessionId((prev) => ({
              ...prev,
              [ev.sessionId]: ev.queue,
            }));
            break;
          }

          case 'session.turn_completed': {
            const completedTurnId = ev.turnId;
            if (Array.isArray(ev.steps) && ev.steps.length > 0) {
              const authoritativeSteps = ev.steps;
              setStreamingBySessionId((prev) => {
                const curr = prev[ev.sessionId];
                if (!curr) return prev;
                if (
                  completedTurnId &&
                  curr.turnId !== completedTurnId &&
                  !curr.turnId.startsWith('pending_')
                ) {
                  return prev;
                }
                return {
                  ...prev,
                  [ev.sessionId]: {
                    ...curr,
                    turnId: completedTurnId || curr.turnId,
                    steps: authoritativeSteps,
                  },
                };
              });
            }
            setSessions((prev) =>
              prev.map((s) =>
                s.id === ev.sessionId ? { ...s, status: 'idle' } : s,
              ),
            );
            void loadSessionHistory(ev.sessionId).finally(() => {
              setStreamingBySessionId((prev) => {
                const curr = prev[ev.sessionId];
                if (!curr) return prev;
                if (
                  completedTurnId &&
                  curr.turnId !== completedTurnId &&
                  !curr.turnId.startsWith('pending_')
                ) {
                  return prev;
                }
                const copy = { ...prev };
                delete copy[ev.sessionId];
                return copy;
              });
            });
            void refreshUsageAndAutomation();
            break;
          }

          case 'session.error': {
            const errorTurn: TranscriptTurnSummary = {
              turnId: ev.turnId ? `err_${ev.turnId}` : `err_${Date.now()}`,
              role: 'system',
              level: 'error',
              content: ev.message,
              timestamp: envelope.timestamp,
            };
            setStreamingBySessionId((prev) => {
              const copy = { ...prev };
              delete copy[ev.sessionId];
              return copy;
            });
            setSessions((prev) =>
              prev.map((s) => (s.id === ev.sessionId ? { ...s, status: 'idle' } : s)),
            );
            const ensureErrorPresent = (list: TranscriptTurnSummary[]) => {
              const last = list[list.length - 1];
              if (
                last &&
                last.role === 'system' &&
                last.level === 'error' &&
                last.content === ev.message
              ) {
                return list;
              }
              return [...list, errorTurn];
            };
            setTurnsBySessionId((prev) => ({
              ...prev,
              [ev.sessionId]: ensureErrorPresent(prev[ev.sessionId] ?? []),
            }));
            void loadSessionHistory(ev.sessionId).then((reloaded) => {
              const hasPersisted = reloaded.some(
                (t) =>
                  t.role === 'system' && t.level === 'error' && t.content === ev.message,
              );
              if (!hasPersisted) {
                setTurnsBySessionId((prev) => ({
                  ...prev,
                  [ev.sessionId]: ensureErrorPresent(prev[ev.sessionId] ?? reloaded),
                }));
              }
            });
            break;
          }

          case 'session.model_switched':
          case 'session.harness_switched':
            setSessions((prev) =>
              prev.map((s) => (s.id === ev.session.id ? ev.session : s)),
            );
            break;

          case 'session.rewound':
            void loadSessionHistory(ev.sessionId);
            break;

          case 'session.forked':
            setSessions((prev) =>
              prev.some((s) => s.id === ev.childSession.id)
                ? prev
                : [ev.childSession, ...prev],
            );
            break;

          case 'session.archived':
            setSessions((prev) =>
              prev.map((s) => (s.id === ev.session.id ? ev.session : s)),
            );
            break;

          case 'session.rolled_over':
            setSessions((prev) => {
              const updated = prev.map((s) =>
                s.id === ev.archivedSession.id ? ev.archivedSession : s,
              );
              return updated.some((s) => s.id === ev.newSession.id)
                ? updated.map((s) => (s.id === ev.newSession.id ? ev.newSession : s))
                : [ev.newSession, ...updated];
            });
            setActiveSessionId((curr) =>
              curr === ev.archivedSession.id ? ev.newSession.id : curr,
            );
            setTurnsBySessionId((prev) => ({
              ...prev,
              [ev.newSession.id]: prev[ev.newSession.id] ?? [],
            }));
            notify(
              ev.activeItemsIncluded > 0
                ? `Rolled over to fresh Home session (${ev.activeItemsIncluded} active items carried)`
                : 'Rolled over to fresh Home session',
              'info',
            );
            break;

          case 'memory.distilled':
            if (ev.addedCount > 0) {
              notify(
                `Distilled ${ev.addedCount} memory ${ev.addedCount === 1 ? 'entry' : 'entries'}`,
                'info',
              );
            }
            break;

          case 'bot.created':
            setBots((prev) =>
              prev.some((b) => b.id === ev.bot.id)
                ? prev.map((b) => (b.id === ev.bot.id ? ev.bot : b))
                : [...prev, ev.bot],
            );
            break;

          case 'bot.updated':
            setBots((prev) =>
              prev.some((b) => b.id === ev.bot.id)
                ? prev.map((b) => (b.id === ev.bot.id ? ev.bot : b))
                : [...prev, ev.bot],
            );
            break;

          case 'bot.deleted': {
            const removedSessionIds = new Set(
              sessionsRef.current
                .filter((s) => s.botId === ev.botId)
                .map((s) => s.id),
            );
            setBots((prev) => prev.filter((b) => b.id !== ev.botId));
            const remaining = sessionsRef.current.filter((s) => s.botId !== ev.botId);
            sessionsRef.current = remaining;
            setSessions((prev) => prev.filter((s) => s.botId !== ev.botId));
            if (removedSessionIds.size > 0) {
              setStreamingBySessionId((prev) => {
                let changed = false;
                const next = { ...prev };
                for (const sid of removedSessionIds) {
                  if (sid in next) {
                    delete next[sid];
                    changed = true;
                  }
                }
                return changed ? next : prev;
              });
              setQueueBySessionId((prev) => {
                let changed = false;
                const next = { ...prev };
                for (const sid of removedSessionIds) {
                  if (sid in next) {
                    delete next[sid];
                    changed = true;
                  }
                }
                return changed ? next : prev;
              });
            }
            if (
              activeSessionIdRef.current &&
              removedSessionIds.has(activeSessionIdRef.current)
            ) {
              const nextTina = findLatestActiveSessionForBot(
                remaining,
                TINA_SYSTEM_BOT_ID,
              );
              if (nextTina) {
                activeSessionIdRef.current = nextTina.id;
                setActiveSessionId(nextTina.id);
              }
            }
            break;
          }

          case 'item.created':
            setItems((prev) =>
              prev.some((i) => i.id === ev.item.id)
                ? prev.map((i) => (i.id === ev.item.id ? ev.item : i))
                : [ev.item, ...prev],
            );
            break;

          case 'item.updated':
            setItems((prev) =>
              prev.some((i) => i.id === ev.item.id)
                ? prev.map((i) => (i.id === ev.item.id ? ev.item : i))
                : [ev.item, ...prev],
            );
            break;

          case 'item.deleted':
            setItems((prev) => prev.filter((i) => i.id !== ev.itemId));
            setSelectedItemId((curr) => (curr === ev.itemId ? null : curr));
            setItemEventsByItemId((prev) => {
              if (!(ev.itemId in prev)) return prev;
              const copy = { ...prev };
              delete copy[ev.itemId];
              return copy;
            });
            setItemWakeStatusByItemId((prev) => {
              if (!(ev.itemId in prev)) return prev;
              const copy = { ...prev };
              delete copy[ev.itemId];
              return copy;
            });
            break;

          case 'item.event_created':
            setItemEventsByItemId((prev) => {
              const curr = prev[ev.itemId] ?? [];
              if (curr.some((e) => e.id === ev.event.id)) {
                return prev;
              }
              return {
                ...prev,
                [ev.itemId]: [...curr, ev.event],
              };
            });
            if (ev.event.kind === 'tina_reply') {
              setItemErrorsByItemId((prev) => {
                if (!prev[ev.itemId]) return prev;
                const copy = { ...prev };
                delete copy[ev.itemId];
                return copy;
              });
            }
            break;

          case 'item.tina_wake_status':
            setItemWakeStatusByItemId((prev) => ({
              ...prev,
              [ev.itemId]: {
                status: ev.status,
                ...(ev.error ? { error: ev.error } : {}),
              },
            }));
            if (ev.status === 'error' && ev.error) {
              setItemErrorsByItemId((prev) => ({
                ...prev,
                [ev.itemId]: ev.error!,
              }));
            } else if (ev.status === 'running' || ev.status === 'idle') {
              setItemErrorsByItemId((prev) => {
                if (!prev[ev.itemId]) return prev;
                const copy = { ...prev };
                delete copy[ev.itemId];
                return copy;
              });
            }
            break;

          case 'item.message_synced':
            void client.call('sessions.list').then((res) => setSessions(res.sessions));
            void loadSessionHistory(ev.targetSessionId);
            break;

          case 'approval.created':
            setApprovals((prev) =>
              prev.some((a) => a.id === ev.approval.id) ? prev : [ev.approval, ...prev],
            );
            break;

          case 'approval.resolved':
          case 'approval.cancelled':
          case 'approval.updated':
            setApprovals((prev) =>
              prev.some((a) => a.id === ev.approval.id)
                ? prev.map((a) => (a.id === ev.approval.id ? ev.approval : a))
                : [ev.approval, ...prev],
            );
            break;

          case 'bot_hop.tripped':
            setApprovals((prev) =>
              prev.some((a) => a.id === ev.approval.id) ? prev : [ev.approval, ...prev],
            );
            notify(`Circuit breaker tripped: ${ev.approval.title}`, 'warning');
            break;

          case 'worker.status':
            if (ev.status === 'failed' || ev.status === 'cancelled') {
              if (ev.status === 'cancelled') {
                rememberCancelledWorkerId(ev.workerId);
                const activeTurnId = streamingBySessionIdRef.current[ev.sessionId]?.turnId;
                rememberCancelledTurnId(activeTurnId);
              }
              setStreamingBySessionId((prev) => {
                if (!prev[ev.sessionId]) return prev;
                const copy = { ...prev };
                delete copy[ev.sessionId];
                return copy;
              });
            } else if (ev.status === 'running') {
              if (
                cancelledWorkerIdsRef.current.has(ev.workerId) ||
                stoppingSessionIdsRef.current.has(ev.sessionId)
              ) {
                rememberCancelledWorkerId(ev.workerId);
                break;
              }
              setStreamingBySessionId((prev) => {
                if (prev[ev.sessionId]?.active) return prev;
                return {
                  ...prev,
                  [ev.sessionId]: {
                    turnId: `pending_worker_${ev.workerId}`,
                    startedAt: Date.now(),
                    phase: 'starting',
                    text: '',
                    reasoning: '',
                    toolCalls: [],
                    steps: [],
                    active: true,
                  },
                };
              });
              void loadSessionHistory(ev.sessionId);
            }
            setSessions((prev) =>
              prev.map((s) =>
                s.id === ev.sessionId
                  ? {
                      ...s,
                      status:
                        ev.status === 'running'
                          ? 'streaming'
                          : ev.status === 'cancelled'
                            ? 'aborted'
                            : 'idle',
                    }
                  : s,
              ),
            );
            break;

          case 'cron.triggered':
          case 'cron.completed':
            setCronJobs((prev) =>
              prev.map((j) => (j.id === ev.job.id ? ev.job : j)),
            );
            if (ev.type === 'cron.completed') {
              void client.call('sessions.list').then((res) => setSessions(res.sessions));
            }
            break;

          case 'channel.status':
            setChannels((prev) =>
              prev.map((c) =>
                c.id === ev.channelId
                  ? { ...c, status: ev.status, lastError: ev.lastError ?? null }
                  : c,
              ),
            );
            break;

          case 'ingress.triaged':
            setRecentTriageResults((prev) => [ev.result, ...prev].slice(0, 30));
            void client
              .call('ingress.stats')
              .then((res) => setIngressStats(res.stats))
              .catch(() => undefined);
            break;

          case 'ingress.received':
            void client
              .call('ingress.stats')
              .then((res) => setIngressStats(res.stats))
              .catch(() => undefined);
            break;

          default:
            break;
        }
      },
      (state) => {
        const prev = prevConnectionStateRef.current;
        prevConnectionStateRef.current = state;
        setConnectionState(state);
        if (
          state === 'connected' &&
          (prev === 'reconnecting' || prev === 'disconnected')
        ) {
          triggerReconnectSync();
        }
      },
      () => {
        triggerReconnectSync();
      },
    );

    return unsubscribe;
  }, [
    client,
    loadSessionHistory,
    migratePendingTurnUiKey,
    notify,
    refreshUsageAndAutomation,
    rememberCancelledTurnId,
    rememberCancelledWorkerId,
    syncAfterReconnect,
  ]);

  // Preview Split Pane operations
  const openPreview = useCallback((target: PreviewTarget, inlinePatch?: string) => {
    const id = previewTabKey(target);
    const title =
      target.title ??
      (target.kind === 'diff'
        ? target.filePath ?? 'Working tree diff'
        : target.kind === 'file'
          ? target.path.split('/').pop() ?? target.path
          : target.url);

    setPreviewTabs((prev) => {
      const exists = prev.find((t) => t.id === id);
      if (exists) {
        return prev.map((t) =>
          t.id === id ? { ...t, target, title, ...(inlinePatch ? { inlinePatch } : {}) } : t,
        );
      }
      return [...prev, { id, title, target, inlinePatch }];
    });
    setActivePreviewTabId(id);
  }, []);

  const selectPreviewTab = useCallback((tabId: string) => {
    setActivePreviewTabId(tabId);
  }, []);

  const closePreviewTab = useCallback((tabId: string) => {
    setPreviewTabs((prev) => {
      const next = prev.filter((t) => t.id !== tabId);
      setActivePreviewTabId((curr) => {
        if (curr !== tabId) return curr;
        return next[next.length - 1]?.id ?? null;
      });
      return next;
    });
  }, []);

  const closeAllPreviews = useCallback(() => {
    setPreviewTabs([]);
    setActivePreviewTabId(null);
  }, []);

  const openSettings = useCallback((tab: SettingsTabId = 'appearance') => {
    setSettingsTab(tab);
    setSettingsOpen(true);
  }, []);

  // RPC Actions
  const createSession = useCallback(
    async (botId: string, title?: string): Promise<Session> => {
      const bot = bots.find((b) => b.id === botId);
      const resolved = resolvePreferredHarnessAndModel(
        harnesses,
        bot?.defaultHarnessId,
        bot?.defaultModelId,
      );
      const res = await client.call('sessions.create', {
        botId,
        kind: 'bot_main',
        title: title ?? `${bot?.name ?? 'Bot'} · New session`,
        harnessId: resolved.harnessId,
        modelId: resolved.modelId,
      });
      setSessions((prev) => {
        const next = prev.some((s) => s.id === res.session.id)
          ? prev
          : [res.session, ...prev];
        sessionsRef.current = next;
        return next;
      });
      activeSessionIdRef.current = res.session.id;
      setActiveSessionId(res.session.id);
      setTurnsBySessionId((prev) => ({ ...prev, [res.session.id]: [] }));
      return res.session;
    },
    [bots, client, harnesses],
  );

  const selectBot = useCallback(
    async (botId: string): Promise<Session> => {
      const existing = findLatestActiveSessionForBot(sessionsRef.current, botId);
      if (existing) {
        activeSessionIdRef.current = existing.id;
        setActiveSessionId(existing.id);
        return existing;
      }
      return createSession(botId);
    },
    [createSession],
  );

  const renameSession = useCallback(
    async (sessionId: string, title: string): Promise<Session | null> => {
      const trimmed = title.trim();
      if (!trimmed) {
        notify('会话标题不能为空', 'warning');
        return null;
      }
      try {
        const res = await client.call('sessions.update', {
          sessionId,
          title: trimmed,
        });
        const updated = res.session;
        setSessions((prev) => {
          const next = prev.map((s) => (s.id === updated.id ? updated : s));
          sessionsRef.current = next;
          return next;
        });
        return updated;
      } catch (err) {
        notify(
          err instanceof Error ? `重命名失败：${err.message}` : '重命名会话失败',
          'error',
        );
        return null;
      }
    },
    [client, notify],
  );

  const deleteSession = useCallback(
    async (sessionId: string): Promise<void> => {
      const target = sessionsRef.current.find((s) => s.id === sessionId) ?? null;
      const wasActive = activeSessionIdRef.current === sessionId;

      await client.call('sessions.delete', { sessionId });

      setStreamingBySessionId((prev) => {
        if (!prev[sessionId]) return prev;
        const copy = { ...prev };
        delete copy[sessionId];
        return copy;
      });
      setTurnsBySessionId((prev) => {
        if (!(sessionId in prev)) return prev;
        const copy = { ...prev };
        delete copy[sessionId];
        return copy;
      });
      setQueueBySessionId((prev) => {
        if (!(sessionId in prev)) return prev;
        const copy = { ...prev };
        delete copy[sessionId];
        return copy;
      });

      const remaining = sessionsRef.current.filter((s) => s.id !== sessionId);
      sessionsRef.current = remaining;
      setSessions((prev) => prev.filter((s) => s.id !== sessionId));

      const targetBotId = target?.botId ?? TINA_SYSTEM_BOT_ID;
      const nextActiveForBot = findLatestActiveSessionForBot(remaining, targetBotId);
      const deletedNonArchived = target !== null && target.status !== 'archived';

      if (
        !nextActiveForBot &&
        (deletedNonArchived || wasActive || targetBotId === TINA_SYSTEM_BOT_ID)
      ) {
        await createSession(targetBotId);
        return;
      }

      if (wasActive) {
        if (nextActiveForBot) {
          activeSessionIdRef.current = nextActiveForBot.id;
          setActiveSessionId(nextActiveForBot.id);
        } else {
          const fallbackActive =
            findLatestActiveSessionForBot(remaining, TINA_SYSTEM_BOT_ID) ??
            remaining.find(
              (s) => s.status !== 'archived' && s.kind !== 'item_primary',
            ) ??
            null;
          if (fallbackActive) {
            activeSessionIdRef.current = fallbackActive.id;
            setActiveSessionId(fallbackActive.id);
          } else {
            await createSession(TINA_SYSTEM_BOT_ID);
          }
        }
      }
    },
    [client, createSession],
  );

  const sendMessage = useCallback(
    async (params: {
      sessionId: string;
      prompt: string;
      linkedItemId?: string | null;
      attachments?: Array<{ path: string; mimeType?: string }>;
      harnessId?: HarnessId;
      modelId?: string;
      thinkingLevel?: ThinkingLevel;
      deliveryMode?: DeliveryMode;
    }) => {
      const isCurrentlyStreaming =
        Boolean(streamingBySessionIdRef.current[params.sessionId]?.active) ||
        sessionsRef.current.some(
          (s) => s.id === params.sessionId && s.status === 'streaming',
        );

      // Default queue path when a turn is already actively running:
      // never overwrite active streaming state or inject a premature user bubble.
      if (isCurrentlyStreaming && params.deliveryMode !== 'interrupt') {
        try {
          const res = await client.call('sessions.send', {
            ...params,
            deliveryMode: params.deliveryMode ?? 'queue',
          });
          if (res?.queued && res.queueItem) {
            const added = res.queueItem;
            setQueueBySessionId((prev) => {
              const existing = prev[params.sessionId] ?? [];
              if (existing.some((q) => q.queueId === added.queueId)) {
                return prev;
              }
              return {
                ...prev,
                [params.sessionId]: [...existing, added],
              };
            });
            return;
          }
          if (res?.session) {
            setSessions((prev) =>
              prev.map((s) => (s.id === res.session.id ? res.session : s)),
            );
          }
          await loadSessionHistory(params.sessionId);
        } catch (err) {
          const errorMsg = err instanceof Error ? err.message : 'Failed to queue message';
          notify(errorMsg, 'error');
        }
        return;
      }

      const nowMs = Date.now();
      const optimisticId = `pending_${nowMs}`;
      setTurnsBySessionId((prev) => ({
        ...prev,
        [params.sessionId]: [
          ...(prev[params.sessionId] ?? []),
          {
            turnId: optimisticId,
            role: 'user',
            content: params.prompt,
            timestamp: new Date(nowMs).toISOString(),
            attachments: params.attachments,
          },
        ],
      }));
      setStreamingBySessionId((prev) => ({
        ...prev,
        [params.sessionId]: {
          turnId: optimisticId,
          startedAt: nowMs,
          phase: 'starting',
          text: '',
          reasoning: '',
          toolCalls: [],
          steps: [],
          active: true,
        },
      }));
      setSessions((prev) =>
        prev.map((s) => (s.id === params.sessionId ? { ...s, status: 'streaming' } : s)),
      );

      try {
        const res = await client.call('sessions.send', params);
        if (res?.queued && res.queueItem) {
          const added = res.queueItem;
          setTurnsBySessionId((prev) => ({
            ...prev,
            [params.sessionId]: (prev[params.sessionId] ?? []).filter(
              (t) => t.turnId !== optimisticId,
            ),
          }));
          setQueueBySessionId((prev) => {
            const existing = prev[params.sessionId] ?? [];
            if (existing.some((q) => q.queueId === added.queueId)) {
              return prev;
            }
            return {
              ...prev,
              [params.sessionId]: [...existing, added],
            };
          });
          await loadSessionHistory(params.sessionId);
          return;
        }
        setSessions((prev) => {
          let next = prev.map((s) => (s.id === res.session.id ? res.session : s));
          if (res.rollover) {
            const { archivedSession, newSession } = res.rollover;
            next = next.map((s) => (s.id === archivedSession.id ? archivedSession : s));
            if (!next.some((s) => s.id === newSession.id)) {
              next = [newSession, ...next];
            }
          }
          return next;
        });
        // Clear streaming flag before loading final persisted history so optimistic user turn deduplicates cleanly
        setStreamingBySessionId((prev) => {
          const curr = prev[params.sessionId];
          if (!curr) return prev;
          if (
            res.turn?.turnId &&
            curr.turnId !== res.turn.turnId &&
            curr.turnId !== optimisticId &&
            !curr.turnId.startsWith('pending_')
          ) {
            return prev;
          }
          const copy = { ...prev };
          delete copy[params.sessionId];
          return copy;
        });
        await loadSessionHistory(params.sessionId);
        if (res.rollover) {
          setActiveSessionId(res.rollover.newSession.id);
          setTurnsBySessionId((prev) => ({
            ...prev,
            [res.rollover!.newSession.id]: [],
          }));
        }
        if (res.syncedSessionId) {
          const allSessions = await client.call('sessions.list');
          setSessions(allSessions.sessions);
          await loadSessionHistory(res.syncedSessionId);
        }
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : 'Failed to send message';
        setStreamingBySessionId((prev) => {
          if (!prev[params.sessionId]) return prev;
          const copy = { ...prev };
          delete copy[params.sessionId];
          return copy;
        });
        setSessions((prev) =>
          prev.map((s) => (s.id === params.sessionId ? { ...s, status: 'idle' } : s)),
        );
        const reloaded = await loadSessionHistory(params.sessionId);
        const hasPersistedError = reloaded.some(
          (t) => t.role === 'system' && t.level === 'error' && t.content === errorMsg,
        );
        if (!hasPersistedError) {
          setTurnsBySessionId((prev) => {
            const current = prev[params.sessionId] ?? [];
            const last = current[current.length - 1];
            if (
              last &&
              last.role === 'system' &&
              last.level === 'error' &&
              last.content === errorMsg
            ) {
              return prev;
            }
            return {
              ...prev,
              [params.sessionId]: [
                ...current,
                {
                  turnId: `err_${Date.now()}`,
                  role: 'system',
                  level: 'error',
                  content: errorMsg,
                  timestamp: new Date().toISOString(),
                },
              ],
            };
          });
        }
        notify(errorMsg, 'error');
      }
    },
    [client, loadSessionHistory, notify],
  );

  const commentOnItem = useCallback(
    async (
      itemId: string,
      content: string,
      attachments?: Array<{ path: string; mimeType?: string }>,
    ) => {
      const trimmed = content.trim();
      if (!trimmed) return;

      setItemErrorsByItemId((prev) => {
        if (!prev[itemId]) return prev;
        const copy = { ...prev };
        delete copy[itemId];
        return copy;
      });

      try {
        const res = await client.call('items.comment', {
          itemId,
          content: trimmed,
          ...(attachments && attachments.length > 0 ? { attachments } : {}),
        });
        if (res?.event) {
          setItemEventsByItemId((prev) => {
            const curr = prev[itemId] ?? [];
            if (curr.some((e) => e.id === res.event.id)) {
              return prev;
            }
            return {
              ...prev,
              [itemId]: [...curr, res.event],
            };
          });
        }
        if (res?.wakeTriggered) {
          setItemWakeStatusByItemId((prev) => {
            const curr = prev[itemId];
            if (curr?.status === 'running') return prev;
            return {
              ...prev,
              [itemId]: { status: 'running' },
            };
          });
        }
      } catch (err) {
        const errorMsg =
          err instanceof Error ? err.message : '发送待办批示失败';
        setItemErrorsByItemId((prev) => ({ ...prev, [itemId]: errorMsg }));
        notify(errorMsg, 'error');
      }
    },
    [client, notify],
  );

  const sendItemMessage = useCallback(
    async (itemId: string, prompt: string) => {
      await commentOnItem(itemId, prompt);
    },
    [commentOnItem],
  );

  const openBotSession = useCallback(
    async (sessionId: string) => {
      if (!sessionId) return;
      const existsLocally = sessionsRef.current.some((s) => s.id === sessionId);
      if (!existsLocally) {
        try {
          const res = await client.call('sessions.get', { sessionId });
          if (res?.session) {
            setSessions((prev) => {
              const next = prev.some((s) => s.id === res.session.id)
                ? prev.map((s) => (s.id === res.session.id ? res.session : s))
                : [res.session, ...prev];
              sessionsRef.current = next;
              return next;
            });
          }
        } catch {
          try {
            const listRes = await client.call('sessions.list', { includeArchived: true });
            if (Array.isArray(listRes?.sessions)) {
              sessionsRef.current = listRes.sessions;
              setSessions(listRes.sessions);
            }
          } catch {
            // Fall through and select the requested sessionId anyway.
          }
        }
      }
      activeSessionIdRef.current = sessionId;
      setActiveSessionId(sessionId);
      void loadSessionHistory(sessionId);
      void loadSessionQueue(sessionId);
    },
    [client, loadSessionHistory, loadSessionQueue],
  );

  const stopSession = useCallback(
    async (sessionId: string) => {
      const currentStreaming = streamingBySessionIdRef.current[sessionId];
      rememberCancelledTurnId(currentStreaming?.turnId);
      stoppingSessionIdsRef.current.add(sessionId);
      setStreamingBySessionId((prev) => {
        if (!prev[sessionId]) return prev;
        const copy = { ...prev };
        delete copy[sessionId];
        return copy;
      });
      setSessions((prev) =>
        prev.map((s) => (s.id === sessionId ? { ...s, status: 'aborted' } : s)),
      );
      try {
        const res = await client.call('sessions.stop', { sessionId, reason: 'user_stop' });
        for (const wid of res.workerIds ?? []) {
          rememberCancelledWorkerId(wid);
        }
      } finally {
        stoppingSessionIdsRef.current.delete(sessionId);
      }
      const afterStreaming = streamingBySessionIdRef.current[sessionId];
      if (
        afterStreaming &&
        (afterStreaming.turnId === currentStreaming?.turnId ||
          cancelledTurnIdsRef.current.has(afterStreaming.turnId) ||
          afterStreaming.turnId.startsWith('pending_'))
      ) {
        rememberCancelledTurnId(afterStreaming.turnId);
        setStreamingBySessionId((prev) => {
          if (!prev[sessionId]) return prev;
          const copy = { ...prev };
          delete copy[sessionId];
          return copy;
        });
      }
      await loadSessionHistory(sessionId);
      notify('Generation stopped', 'info');
    },
    [client, loadSessionHistory, notify, rememberCancelledTurnId, rememberCancelledWorkerId],
  );

  const rolloverSession = useCallback(
    async (sessionId?: string): Promise<SessionRolloverResult | null> => {
      try {
        const res = await client.call('sessions.rollover', {
          sessionId,
          reason: 'manual',
        });
        setSessions((prev) => {
          const updated = prev.map((s) =>
            s.id === res.archivedSession.id ? res.archivedSession : s,
          );
          return updated.some((s) => s.id === res.newSession.id)
            ? updated.map((s) => (s.id === res.newSession.id ? res.newSession : s))
            : [res.newSession, ...updated];
        });
        setActiveSessionId(res.newSession.id);
        setTurnsBySessionId((prev) => ({ ...prev, [res.newSession.id]: [] }));
        notify(
          res.activeItemsIncluded > 0
            ? `Started fresh Home session with ${res.activeItemsIncluded} active items`
            : 'Started fresh Home session',
          'success',
        );
        return res;
      } catch (err) {
        notify(
          err instanceof Error ? err.message : 'Failed to roll over session',
          'error',
        );
        return null;
      }
    },
    [client, notify],
  );

  const forkSession = useCallback(
    async (sessionId: string, fromTurnId: string): Promise<Session> => {
      const res = await client.call('sessions.fork', { sessionId, fromTurnId });
      setSessions((prev) =>
        prev.some((s) => s.id === res.session.id) ? prev : [res.session, ...prev],
      );
      setActiveSessionId(res.session.id);
      await loadSessionHistory(res.session.id);
      notify('Forked into new session', 'success');
      return res.session;
    },
    [client, loadSessionHistory, notify],
  );

  const rewindSession = useCallback(
    async (sessionId: string, toTurnId: string) => {
      const res = await client.call('sessions.rewind', {
        sessionId,
        toTurnId,
        reason: 'user_rewind',
      });
      setTurnsBySessionId((prev) => ({
        ...prev,
        [sessionId]: res.activeTurns,
      }));
      notify('Rewound session to selected turn', 'info');
    },
    [client, notify],
  );

  const switchSessionModel = useCallback(
    async (sessionId: string, modelId: string, thinkingLevel?: ThinkingLevel) => {
      const res = await client.call('sessions.switchModel', {
        sessionId,
        modelId,
        thinkingLevel,
      });
      setSessions((prev) =>
        prev.map((s) => (s.id === res.session.id ? res.session : s)),
      );
    },
    [client],
  );

  const switchSessionHarness = useCallback(
    async (
      sessionId: string,
      harnessId: HarnessId,
      modelId?: string,
      thinkingLevel?: ThinkingLevel,
    ) => {
      const res = await client.call('sessions.switchHarness', {
        sessionId,
        harnessId,
        modelId,
        thinkingLevel,
      });
      setSessions((prev) =>
        prev.map((s) => (s.id === res.session.id ? res.session : s)),
      );
      notify(`Switched harness to ${harnessId}`, 'info');
    },
    [client, notify],
  );

  const updateGlobalSettings = useCallback(
    async (params: {
      guardrails?: Partial<GlobalGuardrailSettings>;
    }): Promise<GlobalSettings> => {
      const res = await client.call('settings.update', params);
      setGlobalSettings(res.settings);
      notify('已更新全局协作安全上限', 'success');
      return res.settings;
    },
    [client, notify],
  );

  const createBot = useCallback(
    async (params: Parameters<TinaStoreValue['createBot']>[0]) => {
      const res = await client.call('bots.create', params);
      setBots((prev) =>
        prev.some((b) => b.id === res.bot.id)
          ? prev.map((b) => (b.id === res.bot.id ? res.bot : b))
          : [...prev, res.bot],
      );
      notify(`Created Bot ${res.bot.name}`, 'success');
      return res.bot;
    },
    [client, notify],
  );

  const updateBot = useCallback(
    async (params: Parameters<TinaStoreValue['updateBot']>[0]) => {
      const res = await client.call('bots.update', params);
      setBots((prev) => prev.map((b) => (b.id === res.bot.id ? res.bot : b)));
      notify(`Updated Bot ${res.bot.name}`, 'success');
      return res.bot;
    },
    [client, notify],
  );

  const deleteBot = useCallback(
    async (botId: string) => {
      const removedSessionIds = new Set(
        sessionsRef.current.filter((s) => s.botId === botId).map((s) => s.id),
      );
      await client.call('bots.delete', { botId });
      setBots((prev) => prev.filter((b) => b.id !== botId));
      const remaining = sessionsRef.current.filter((s) => s.botId !== botId);
      sessionsRef.current = remaining;
      setSessions((prev) => prev.filter((s) => s.botId !== botId));
      if (removedSessionIds.size > 0) {
        setStreamingBySessionId((prev) => {
          const next = { ...prev };
          for (const sid of removedSessionIds) {
            delete next[sid];
          }
          return next;
        });
        setQueueBySessionId((prev) => {
          const next = { ...prev };
          for (const sid of removedSessionIds) {
            delete next[sid];
          }
          return next;
        });
      }

      const activeStillExists = remaining.some(
        (s) => s.id === activeSessionIdRef.current,
      );
      if (!activeStillExists) {
        const nextTina = findLatestActiveSessionForBot(remaining, TINA_SYSTEM_BOT_ID);
        if (nextTina) {
          activeSessionIdRef.current = nextTina.id;
          setActiveSessionId(nextTina.id);
        } else {
          await createSession(TINA_SYSTEM_BOT_ID);
        }
      }
      notify('Deleted Bot', 'info');
    },
    [client, createSession, notify],
  );

  const createItem = useCallback(
    async (params: Parameters<TinaStoreValue['createItem']>[0]) => {
      const res = await client.call('items.create', params);
      setItems((prev) =>
        prev.some((i) => i.id === res.item.id) ? prev : [res.item, ...prev],
      );
      return res.item;
    },
    [client],
  );

  const updateItemStatus = useCallback(
    async (item: Item, status: ItemStatus) => {
      const res = await client.call('items.update', {
        itemId: item.id,
        expectedVersion: item.version,
        status,
      });
      setItems((prev) => prev.map((i) => (i.id === res.item.id ? res.item : i)));
      return res.item;
    },
    [client],
  );

  const closeItem = useCallback(
    async (itemId: string): Promise<ItemCloseResult | null> => {
      try {
        const res = await client.call('items.close', { itemId });
        setItems((prev) => prev.map((i) => (i.id === res.item.id ? res.item : i)));
        if (res.archivedSessions.length > 0) {
          const archivedMap = new Map(res.archivedSessions.map((s) => [s.id, s]));
          setSessions((prev) => prev.map((s) => archivedMap.get(s.id) ?? s));
        }
        notify(`Closed item: ${res.item.title}`, 'success');
        return res;
      } catch (err) {
        notify(
          err instanceof Error ? err.message : 'Failed to close item',
          'error',
        );
        return null;
      }
    },
    [client, notify],
  );

  const resolveApproval = useCallback(
    async (params: {
      approvalId: string;
      selectedOptionId?: string;
      selectedOptionIds?: string[];
      userNote?: string;
    }): Promise<{ ok: boolean; conflict?: boolean; message?: string }> => {
      try {
        const res = await client.call('approvals.resolve', params);
        setApprovals((prev) =>
          prev.map((a) => (a.id === res.approval.id ? res.approval : a)),
        );
        setItems((prev) => prev.map((i) => (i.id === res.item.id ? res.item : i)));
        notify('Decision recorded', 'success');
        return { ok: true };
      } catch (err) {
        const isConflict = isApprovalConflictError(err);
        const message = isConflict
          ? '该决策已被其他窗口处理，已为你刷新最新状态'
          : err instanceof Error
            ? `提交决策失败：${err.message}`
            : '提交决策失败，已刷新最新状态';

        const targetItemId =
          approvalsRef.current.find((a) => a.id === params.approvalId)?.itemId ??
          selectedItemIdRef.current;

        await Promise.allSettled([
          client.call('items.list').then((r) => setItems(r.items)),
          client.call('approvals.list').then((r) => setApprovals(r.approvals)),
          targetItemId ? loadItemEvents(targetItemId) : Promise.resolve(),
        ]);

        notify(message, isConflict ? 'warning' : 'error');
        return { ok: false, conflict: isConflict, message };
      }
    },
    [client, loadItemEvents, notify],
  );

  const scanHarnesses = useCallback(
    async (forceRescan = true) => {
      const res = await client.call('harness.scan', { forceRescan });
      setHarnesses(res.harnesses);
      return res.harnesses;
    },
    [client],
  );

  const readMemory = useCallback(
    (params: Parameters<TinaStoreValue['readMemory']>[0]) =>
      client.call('memory.read', params),
    [client],
  );

  const writeMemory = useCallback(
    async (params: Parameters<TinaStoreValue['writeMemory']>[0]) => {
      await client.call('memory.write', params);
      notify('Memory saved', 'success');
    },
    [client, notify],
  );

  const rememberRedline = useCallback(
    async (params: Parameters<TinaStoreValue['rememberRedline']>[0]) => {
      const res = await client.call('memory.remember', params);
      notify(res.added ? 'Saved to memory redlines' : 'Already in memory', 'success');
    },
    [client, notify],
  );

  const forgetMemory = useCallback(
    async (params: Parameters<TinaStoreValue['forgetMemory']>[0]) => {
      const res = await client.call('memory.forget', params);
      notify(`Removed ${res.removedCount} matching memory entries`, 'info');
      return res.removedCount;
    },
    [client, notify],
  );

  const createCronJob = useCallback(
    async (params: Parameters<TinaStoreValue['createCronJob']>[0]) => {
      try {
        const res = await client.call('cronJobs.create', params);
        setCronJobs((prev) => [res.job, ...prev]);
        notify(`Added cron job ${res.job.name}`, 'success');
        return res.job;
      } catch (err) {
        notify(
          err instanceof Error ? err.message : 'Failed to create cron job',
          'error',
        );
        return null;
      }
    },
    [client, notify],
  );

  const updateCronJob = useCallback(
    async (params: Parameters<TinaStoreValue['updateCronJob']>[0]) => {
      try {
        const res = await client.call('cronJobs.update', params);
        setCronJobs((prev) => prev.map((j) => (j.id === res.job.id ? res.job : j)));
        notify(`Updated cron job ${res.job.name}`, 'success');
        return res.job;
      } catch (err) {
        notify(
          err instanceof Error ? err.message : 'Failed to update cron job',
          'error',
        );
        return null;
      }
    },
    [client, notify],
  );

  const toggleCronJob = useCallback(
    async (job: CronJob) => {
      const res = await client.call('cronJobs.update', {
        cronJobId: job.id,
        enabled: !job.enabled,
      });
      setCronJobs((prev) => prev.map((j) => (j.id === res.job.id ? res.job : j)));
    },
    [client],
  );

  const deleteCronJob = useCallback(
    async (cronJobId: string) => {
      await client.call('cronJobs.delete', { cronJobId });
      setCronJobs((prev) => prev.filter((j) => j.id !== cronJobId));
    },
    [client],
  );

  const triggerCronJob = useCallback(
    async (cronJobId: string): Promise<CronTriggerResult | null> => {
      try {
        const res = await client.call('cronJobs.trigger', { cronJobId });
        setCronJobs((prev) => prev.map((j) => (j.id === res.job.id ? res.job : j)));
        if (res.sessionId) {
          const allSessions = await client.call('sessions.list');
          setSessions(allSessions.sessions);
        }
        notify(
          res.status === 'succeeded'
            ? `Cron "${res.job.name}" executed`
            : `Cron "${res.job.name}" failed: ${res.errorMessage ?? 'error'}`,
          res.status === 'succeeded' ? 'success' : 'error',
        );
        return res;
      } catch (err) {
        notify(
          err instanceof Error ? err.message : 'Failed to trigger cron job',
          'error',
        );
        return null;
      }
    },
    [client, notify],
  );

  const createChannel = useCallback(
    async (params: Parameters<TinaStoreValue['createChannel']>[0]) => {
      try {
        const res = await client.call('channels.create', params);
        setChannels((prev) => [res.channel, ...prev]);
        notify(`Added channel ${res.channel.name}`, 'success');
        return res.channel;
      } catch (err) {
        notify(
          err instanceof Error ? err.message : 'Failed to create channel',
          'error',
        );
        return null;
      }
    },
    [client, notify],
  );

  const updateChannel = useCallback(
    async (params: Parameters<TinaStoreValue['updateChannel']>[0]) => {
      try {
        const res = await client.call('channels.update', params);
        setChannels((prev) =>
          prev.map((c) => (c.id === res.channel.id ? res.channel : c)),
        );
        notify(`Updated channel ${res.channel.name}`, 'success');
        return res.channel;
      } catch (err) {
        notify(
          err instanceof Error ? err.message : 'Failed to update channel',
          'error',
        );
        return null;
      }
    },
    [client, notify],
  );

  const toggleChannel = useCallback(
    async (channel: Channel) => {
      const res = await client.call('channels.update', {
        channelId: channel.id,
        enabled: !channel.enabled,
      });
      setChannels((prev) =>
        prev.map((c) => (c.id === res.channel.id ? res.channel : c)),
      );
    },
    [client],
  );

  const deleteChannel = useCallback(
    async (channelId: string) => {
      await client.call('channels.delete', { channelId });
      setChannels((prev) => prev.filter((c) => c.id !== channelId));
      setFilterRules((prev) => prev.filter((r) => r.channelId !== channelId));
    },
    [client],
  );

  const createFilterRule = useCallback(
    async (params: Parameters<TinaStoreValue['createFilterRule']>[0]) => {
      const res = await client.call('filterRules.create', params);
      setFilterRules((prev) => [...prev, res.filterRule]);
    },
    [client],
  );

  const updateFilterRule = useCallback(
    async (params: Parameters<TinaStoreValue['updateFilterRule']>[0]) => {
      const res = await client.call('filterRules.update', params);
      setFilterRules((prev) =>
        prev.map((r) => (r.id === res.filterRule.id ? res.filterRule : r)),
      );
    },
    [client],
  );

  const deleteFilterRule = useCallback(
    async (filterRuleId: string) => {
      await client.call('filterRules.delete', { filterRuleId });
      setFilterRules((prev) => prev.filter((r) => r.id !== filterRuleId));
    },
    [client],
  );

  const simulateIngressMessage = useCallback(
    async (
      params: Parameters<TinaStoreValue['simulateIngressMessage']>[0],
    ): Promise<IngressProcessResult | null> => {
      try {
        const res = await client.call('ingress.simulate', params);
        const [statsRes, itemsRes, sessionsRes] = await Promise.all([
          client.call('ingress.stats').catch(() => null),
          client.call('items.list').catch(() => null),
          client.call('sessions.list').catch(() => null),
        ]);
        if (statsRes?.stats) setIngressStats(statsRes.stats);
        if (itemsRes?.items) setItems(itemsRes.items);
        if (sessionsRes?.sessions) setSessions(sessionsRes.sessions);
        if (res.triage) {
          setRecentTriageResults((prev) => [res.triage!, ...prev].slice(0, 30));
          if (res.triage.sessionId) {
            await loadSessionHistory(res.triage.sessionId);
          }
        }
        return res;
      } catch (err) {
        notify(
          err instanceof Error ? err.message : 'Simulation failed',
          'error',
        );
        return null;
      }
    },
    [client, loadSessionHistory, notify],
  );

  const readPreviewFile = useCallback(
    (path: string, baseDir?: string, sessionId?: string) =>
      client.call('preview.readFile', {
        path,
        ...(baseDir !== undefined ? { baseDir } : {}),
        ...(sessionId !== undefined ? { sessionId } : {}),
      }),
    [client],
  );

  const readPreviewDiff = useCallback(
    (params: {
      sessionId?: string;
      worktreePath?: string;
      commitSha?: string;
      filePath?: string;
    }) => client.call('preview.readDiff', params),
    [client],
  );

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? null,
    [sessions, activeSessionId],
  );

  const activeBot = useMemo(
    () =>
      bots.find((b) => b.id === (activeSession?.botId ?? TINA_SYSTEM_BOT_ID)) ??
      bots[0] ??
      null,
    [bots, activeSession],
  );

  const selectedItem = useMemo(
    () => items.find((i) => i.id === selectedItemId) ?? null,
    [items, selectedItemId],
  );

  const value: TinaStoreValue = {
    theme,
    accent,
    setTheme,
    setAccent,
    connectionState,
    daemonHttpUrl,
    loading,
    toast,
    notify,
    clearToast,
    projects,
    bots,
    sessions,
    items,
    approvals,
    harnesses,
    usageSummary,
    cronJobs,
    channels,
    filterRules,
    ingressStats,
    recentTriageResults,
    globalSettings,
    activeSessionId,
    activeSession,
    activeBot,
    selectedItemId,
    selectedItem,
    projectFilterId,
    sidebarCollapsed,
    settingsOpen,
    settingsTab,
    commandPaletteOpen,
    setActiveSessionId,
    setSelectedItemId,
    setProjectFilterId,
    setSidebarCollapsed,
    openSettings,
    setSettingsOpen,
    setSettingsTab,
    setCommandPaletteOpen,
    turnsBySessionId,
    streamingBySessionId,
    queueBySessionId,
    itemEventsByItemId,
    itemWakeStatusByItemId,
    pendingItemByItemId,
    liveSessionIdByItemId,
    itemErrorsByItemId,
    stepExpandedByKey,
    toolDetailExpandedByKey,
    toggleTurnStepOpen,
    toggleTurnStepToolDetailOpen,
    loadSessionHistory,
    loadSessionQueue,
    loadItemEvents,
    commentOnItem,
    openBotSession,
    removeQueuedMessage,
    interruptNowQueuedMessage,
    previewTabs,
    activePreviewTabId,
    openPreview,
    selectPreviewTab,
    closePreviewTab,
    closeAllPreviews,
    readPreviewFile,
    readPreviewDiff,
    refreshAll,
    refreshUsageAndAutomation,
    selectBot,
    createSession,
    renameSession,
    deleteSession,
    sendMessage,
    sendItemMessage,
    stopSession,
    rolloverSession,
    forkSession,
    rewindSession,
    switchSessionModel,
    switchSessionHarness,
    createBot,
    updateBot,
    deleteBot,
    updateGlobalSettings,
    createItem,
    updateItemStatus,
    closeItem,
    resolveApproval,
    scanHarnesses,
    readMemory,
    writeMemory,
    rememberRedline,
    forgetMemory,
    createCronJob,
    updateCronJob,
    toggleCronJob,
    deleteCronJob,
    triggerCronJob,
    createChannel,
    updateChannel,
    toggleChannel,
    deleteChannel,
    createFilterRule,
    updateFilterRule,
    deleteFilterRule,
    simulateIngressMessage,
  };

  return createElement(TinaStoreContext.Provider, { value }, children);
}

export function useTinaStore(): TinaStoreValue {
  const ctx = useContext(TinaStoreContext);
  if (!ctx) {
    throw new Error('useTinaStore must be used inside TinaStoreProvider');
  }
  return ctx;
}

export function useOptionalTinaStore(): TinaStoreValue | null {
  return useContext(TinaStoreContext);
}
