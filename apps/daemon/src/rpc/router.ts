import {
  createRpcError,
  createRpcSuccess,
  JSONRPC_VERSION,
  JsonRpcErrorCode,
  TinaError,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type RpcMethodMap,
  type RpcMethodName,
  type TinaErrorCode,
} from '@tina/core';

export type RpcHandler<M extends RpcMethodName> = (
  params: RpcMethodMap[M]['params'],
) => Promise<RpcMethodMap[M]['result']> | RpcMethodMap[M]['result'];

export class RpcRouter {
  private readonly handlers = new Map<string, (params: unknown) => Promise<unknown>>();

  register<M extends RpcMethodName>(method: M, handler: RpcHandler<M>): this {
    this.handlers.set(method, async (params) =>
      handler(params as RpcMethodMap[M]['params']),
    );
    return this;
  }

  has(method: string): boolean {
    return this.handlers.has(method);
  }

  async dispatch(payload: unknown): Promise<JsonRpcResponse> {
    if (!isJsonRpcRequest(payload)) {
      return createRpcError(
        null,
        JsonRpcErrorCode.INVALID_REQUEST,
        'Invalid JSON-RPC 2.0 request envelope',
      );
    }

    const handler = this.handlers.get(payload.method);
    if (!handler) {
      return createRpcError(
        payload.id,
        JsonRpcErrorCode.METHOD_NOT_FOUND,
        `Method not found: ${payload.method}`,
      );
    }

    try {
      const result = await handler(payload.params);
      return createRpcSuccess(payload.id, result);
    } catch (err) {
      if (err instanceof TinaError) {
        return createRpcError(
          payload.id,
          mapTinaErrorToRpcCode(err.code),
          err.message,
          { errorCode: err.code, ...(err.details !== undefined ? { details: err.details } : {}) },
        );
      }
      const message = err instanceof Error ? err.message : 'Internal daemon error';
      return createRpcError(payload.id, JsonRpcErrorCode.INTERNAL_ERROR, message);
    }
  }
}

function mapTinaErrorToRpcCode(code: TinaErrorCode): number {
  switch (code) {
    case 'NOT_FOUND':
      return JsonRpcErrorCode.NOT_FOUND;
    case 'CONFLICT':
      return JsonRpcErrorCode.OPTIMISTIC_LOCK_CONFLICT;
    case 'FORBIDDEN':
      return JsonRpcErrorCode.FORBIDDEN;
    case 'VALIDATION_ERROR':
      return JsonRpcErrorCode.INVALID_PARAMS;
    case 'CIRCUIT_BREAKER_TRIPPED':
      return JsonRpcErrorCode.BOT_HOP_CIRCUIT_OPEN;
    case 'HARNESS_UNAVAILABLE':
      return JsonRpcErrorCode.HARNESS_UNAVAILABLE;
    case 'SESSION_BUSY':
      return JsonRpcErrorCode.SESSION_BUSY;
    default:
      return JsonRpcErrorCode.INTERNAL_ERROR;
  }
}

function isJsonRpcRequest(value: unknown): value is JsonRpcRequest {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate['jsonrpc'] === JSONRPC_VERSION &&
    typeof candidate['method'] === 'string' &&
    'id' in candidate
  );
}
