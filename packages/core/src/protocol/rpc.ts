import type {
  Approval,
  Bot,
  Channel,
  CronJob,
  FilterRule,
  HarnessId,
  Item,
  ItemPriority,
  ItemStatus,
  PreviewTarget,
  Project,
  Session,
  ThinkingLevel,
  UsageLedgerEntry,
} from '../domain/types.js';
import type { HarnessDescriptor, HarnessModelDescriptor } from '../harness/adapter.js';
import type { MemoryLayer } from '../memory/paths.js';
import type { TranscriptEntry } from '../transcript/jsonl.js';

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
  startedAt: string;
  socketPath: string;
  httpUrl: string;
  dbPath: string;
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
  'project.list': {
    params: Record<string, never> | undefined;
    result: { projects: Project[] };
  };
  'project.create': {
    params: { name: string; rootPath: string; defaultBranch?: string };
    result: { project: Project };
  };
  'bot.list': {
    params: Record<string, never> | undefined;
    result: { bots: Bot[] };
  };
  'bot.create': {
    params: {
      slug: string;
      name: string;
      role?: Bot['role'];
      description?: string;
      defaultHarnessId?: HarnessId;
      defaultModelId?: string;
    };
    result: { bot: Bot };
  };
  'item.list': {
    params: { projectId?: string; status?: ItemStatus } | undefined;
    result: { items: Item[] };
  };
  'item.get': {
    params: { itemId: string };
    result: { item: Item; approvals: Approval[] };
  };
  'item.create': {
    params: {
      title: string;
      summary?: string;
      projectId?: string;
      ownerBotId: string;
      priority?: ItemPriority;
    };
    result: { item: Item };
  };
  'item.update': {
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
  'session.list': {
    params: { botId?: string; itemId?: string } | undefined;
    result: { sessions: Session[] };
  };
  'session.resolve': {
    params: { botId: string; itemId: string; projectId?: string };
    result: { session: Session; created: boolean };
  };
  'session.send': {
    params: {
      sessionId: string;
      content: string;
      harnessId?: HarnessId;
      modelId?: string;
      thinkingLevel?: ThinkingLevel;
      attachments?: Array<{ path: string; mimeType?: string }>;
    };
    result: { turnId: string; workerId: string };
  };
  'session.stop': {
    params: { sessionId: string };
    result: { stopped: boolean; workerIds: string[] };
  };
  'session.switchModel': {
    params: {
      sessionId: string;
      harnessId: HarnessId;
      modelId: string;
      thinkingLevel?: ThinkingLevel;
    };
    result: { session: Session; requiresHandoff: boolean };
  };
  'session.fork': {
    params: { sessionId: string; fromTurnId: string; title?: string };
    result: { session: Session };
  };
  'session.rewind': {
    params: { sessionId: string; toTurnId: string; reason?: string };
    result: { sessionId: string; activeTurnCount: number };
  };
  'session.readTranscript': {
    params: { sessionId: string; includeRewound?: boolean };
    result: { entries: TranscriptEntry[] };
  };
  'approval.list': {
    params: { itemId?: string; status?: Approval['status'] } | undefined;
    result: { approvals: Approval[] };
  };
  'approval.resolve': {
    params: {
      approvalId: string;
      decision: 'approved' | 'rejected';
      selectedOptionId?: string;
      userNote?: string;
    };
    result: { approval: Approval };
  };
  'harness.discover': {
    params: { forceRescan?: boolean } | undefined;
    result: { harnesses: HarnessDescriptor[] };
  };
  'harness.models': {
    params: { harnessId?: HarnessId } | undefined;
    result: { models: HarnessModelDescriptor[] };
  };
  'memory.read': {
    params: { layer: MemoryLayer; botSlug?: string; projectId?: string };
    result: { path: string; content: string; exists: boolean };
  };
  'memory.write': {
    params: {
      layer: MemoryLayer;
      botSlug?: string;
      projectId?: string;
      content: string;
    };
    result: { path: string; bytesWritten: number };
  };
  'channel.list': {
    params: Record<string, never> | undefined;
    result: { channels: Channel[]; filterRules: FilterRule[] };
  };
  'cron.list': {
    params: Record<string, never> | undefined;
    result: { jobs: CronJob[] };
  };
  'preview.resolve': {
    params: { target: PreviewTarget };
    result: {
      target: PreviewTarget;
      content?: string;
      mimeType?: string;
      diffStats?: { additions: number; deletions: number; filesChanged: number };
    };
  };
  'usage.summary': {
    params: { itemId?: string; botId?: string; since?: string } | undefined;
    result: {
      totalInputTokens: number;
      totalOutputTokens: number;
      totalCostUsd: number;
      entries: UsageLedgerEntry[];
    };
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
