import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_DAEMON_HOST = '127.0.0.1';
export const DEFAULT_DAEMON_PORT = 17420;

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

/**
 * Resolves `@tina/daemon`'s compiled entry point relative to this Electron module
 * directory (`apps/desktop/electron` or `apps/desktop/dist-electron`).
 */
export function resolveDefaultDaemonEntryPath(baseDir: string = MODULE_DIR): string {
  return path.resolve(baseDir, '..', '..', 'daemon', 'dist', 'index.js');
}

/**
 * Resolves the Node.js binary used to launch `@tina/daemon`.
 * Inside Electron main (`process.versions.electron` present), `process.execPath`
 * points to the Electron app binary rather than Node.js (and uses a different ABI
 * for native addons such as `better-sqlite3`), so prefer an explicit Node binary.
 */
export function resolveDefaultNodeExecutable(
  env: NodeJS.ProcessEnv = process.env,
  versions: Pick<NodeJS.ProcessVersions, 'electron'> = process.versions,
  execPath: string = process.execPath,
): string {
  if (env['TINA_NODE_EXECUTABLE']) {
    return env['TINA_NODE_EXECUTABLE'];
  }
  if (versions.electron) {
    return env['npm_node_execpath'] || 'node';
  }
  return execPath;
}

export interface DaemonEndpointInfo {
  httpUrl: string;
  wsUrl: string;
  socketPath: string | null;
  authToken: string | null;
  pid: number | null;
  version: string | null;
  spawned: boolean;
  healthy: boolean;
}

export interface DaemonRuntimeInfoFile {
  pid?: number;
  version?: string;
  httpUrl?: string;
  wsUrl?: string;
  socketPath?: string;
  authToken?: string;
}

export interface DaemonHealthResponse {
  ok: boolean;
  service?: string;
  version?: string;
  pid?: number;
  httpUrl?: string;
  wsUrl?: string;
  socketPath?: string;
  startedAt?: string;
}

export type FetchLike = (
  input: string,
  init?: { method?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

export type SpawnLike = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => Pick<ChildProcess, 'pid' | 'unref'>;

export interface DaemonManagerOptions {
  httpHost?: string;
  httpPort?: number;
  dataDir?: string;
  socketPath?: string;
  daemonEntryPath?: string;
  nodeExecutable?: string;
  startupTimeoutMs?: number;
  pollIntervalMs?: number;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchLike;
  spawnImpl?: SpawnLike;
  sleepImpl?: (ms: number) => Promise<void>;
  fileExistsImpl?: (filePath: string) => boolean;
  readFileImpl?: (filePath: string) => string | null;
}

/**
 * Manages discovery and detached background startup of `@tina/daemon`.
 *
 * Closing the Electron window NEVER terminates the managed daemon so active
 * agent sessions and real-time streams continue uninterrupted and reattach when
 * the user reopens the window.
 */
export class DaemonManager {
  private readonly host: string;
  private readonly port: number;
  private readonly dataDir: string;
  private readonly socketPath: string;
  private readonly daemonEntryPath: string;
  private readonly nodeExecutable: string;
  private readonly startupTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly env: NodeJS.ProcessEnv;
  private readonly fetchImpl: FetchLike;
  private readonly spawnImpl: SpawnLike;
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private readonly fileExistsImpl: (filePath: string) => boolean;
  private readonly readFileImpl: (filePath: string) => string | null;

  private lastEndpoint: DaemonEndpointInfo | null = null;
  private spawnedPid: number | null = null;
  private resolvedAuthToken: string | null = null;

  constructor(options: DaemonManagerOptions = {}) {
    const env = options.env ?? process.env;
    this.env = env;
    this.host = options.httpHost ?? env['TINA_HTTP_HOST'] ?? DEFAULT_DAEMON_HOST;

    const parsedPort = Number.parseInt(
      env['TINA_HTTP_PORT'] ?? String(DEFAULT_DAEMON_PORT),
      10,
    );
    this.port =
      options.httpPort ??
      (Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : DEFAULT_DAEMON_PORT);

    this.dataDir = path.resolve(
      options.dataDir ??
        env['TINA_DATA_DIR'] ??
        env['TINA_HOME'] ??
        path.join(os.homedir(), '.tina'),
    );
    this.socketPath =
      options.socketPath ??
      env['TINA_SOCKET_PATH'] ??
      path.join(this.dataDir, 'run', 'daemon.sock');

    this.daemonEntryPath =
      options.daemonEntryPath ??
      env['TINA_DAEMON_ENTRY'] ??
      resolveDefaultDaemonEntryPath();
    this.nodeExecutable =
      options.nodeExecutable ?? resolveDefaultNodeExecutable(env);
    this.startupTimeoutMs = options.startupTimeoutMs ?? 10_000;
    this.pollIntervalMs = options.pollIntervalMs ?? 150;
    this.fetchImpl =
      options.fetchImpl ??
      ((url, init) => fetch(url, init) as Promise<{ ok: boolean; json(): Promise<unknown> }>);
    this.spawnImpl =
      options.spawnImpl ??
      ((cmd, args, opts) => spawn(cmd, args, opts));
    this.sleepImpl =
      options.sleepImpl ??
      ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.fileExistsImpl = options.fileExistsImpl ?? ((p) => fs.existsSync(p));
    this.readFileImpl =
      options.readFileImpl ??
      ((p) => {
        try {
          return fs.readFileSync(p, 'utf8');
        } catch {
          return null;
        }
      });
    this.resolvedAuthToken = env['TINA_AUTH_TOKEN']?.trim() || null;
  }

  get runtimeInfoPath(): string {
    return path.join(this.dataDir, 'run', 'daemon.json');
  }

  get authToken(): string | null {
    const runtime = this.readRuntimeInfo();
    if (runtime?.authToken) {
      this.resolvedAuthToken = runtime.authToken;
      return runtime.authToken;
    }
    return this.lastEndpoint?.authToken ?? this.resolvedAuthToken;
  }

  readRuntimeInfo(): DaemonRuntimeInfoFile | null {
    const raw = this.readFileImpl(this.runtimeInfoPath);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as DaemonRuntimeInfoFile;
      if (parsed && typeof parsed === 'object') {
        return parsed;
      }
    } catch {
      // Ignore partial or malformed runtime info file.
    }
    return null;
  }

  get baseUrl(): string {
    return `http://${this.host}:${this.port}`;
  }

  get wsUrl(): string {
    return `ws://${this.host}:${this.port}/ws`;
  }

  get currentEndpoint(): DaemonEndpointInfo {
    const runtime = this.readRuntimeInfo();
    const token =
      runtime?.authToken ?? this.lastEndpoint?.authToken ?? this.resolvedAuthToken;
    return (
      this.lastEndpoint ?? {
        httpUrl: runtime?.httpUrl ?? this.baseUrl,
        wsUrl: runtime?.wsUrl ?? this.wsUrl,
        socketPath: runtime?.socketPath ?? this.socketPath,
        authToken: token,
        pid: runtime?.pid ?? this.spawnedPid,
        version: runtime?.version ?? null,
        spawned: this.spawnedPid !== null,
        healthy: false,
      }
    );
  }

  async probeHealth(timeoutMs = 1500): Promise<DaemonHealthResponse | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/health`, {
        method: 'GET',
        signal: controller.signal,
      });
      if (!res.ok) return null;
      const body = (await res.json()) as DaemonHealthResponse;
      if (!body || body.ok !== true || body.service !== 'tina-daemon') {
        return null;
      }
      return body;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async ensureRunning(): Promise<DaemonEndpointInfo> {
    const existing = await this.probeHealth();
    if (existing) {
      const runtime = this.readRuntimeInfo();
      const authToken = runtime?.authToken ?? this.resolvedAuthToken ?? null;
      if (authToken) {
        this.resolvedAuthToken = authToken;
      }
      this.lastEndpoint = {
        httpUrl: existing.httpUrl ?? runtime?.httpUrl ?? this.baseUrl,
        wsUrl: existing.wsUrl ?? runtime?.wsUrl ?? this.wsUrl,
        socketPath: existing.socketPath ?? runtime?.socketPath ?? this.socketPath,
        authToken,
        pid: existing.pid ?? runtime?.pid ?? null,
        version: existing.version ?? runtime?.version ?? null,
        spawned: false,
        healthy: true,
      };
      return this.lastEndpoint;
    }

    if (!this.fileExistsImpl(this.daemonEntryPath)) {
      throw new Error(
        `Daemon entry script not found at ${this.daemonEntryPath}. Run pnpm --filter @tina/daemon build first.`,
      );
    }

    const spawnAuthToken =
      this.env['TINA_AUTH_TOKEN']?.trim() || crypto.randomBytes(32).toString('hex');
    this.resolvedAuthToken = spawnAuthToken;

    const child = this.spawnImpl(this.nodeExecutable, [this.daemonEntryPath], {
      detached: true,
      stdio: 'ignore',
      env: {
        ...this.env,
        TINA_DATA_DIR: this.dataDir,
        TINA_SOCKET_PATH: this.socketPath,
        TINA_HTTP_HOST: this.host,
        TINA_HTTP_PORT: String(this.port),
        TINA_AUTH_TOKEN: spawnAuthToken,
      },
    });
    child.unref();
    this.spawnedPid = child.pid ?? null;

    const deadline = Date.now() + this.startupTimeoutMs;
    while (Date.now() <= deadline) {
      const health = await this.probeHealth();
      if (health) {
        const runtime = this.readRuntimeInfo();
        const authToken = runtime?.authToken ?? spawnAuthToken;
        this.resolvedAuthToken = authToken;
        this.lastEndpoint = {
          httpUrl: health.httpUrl ?? runtime?.httpUrl ?? this.baseUrl,
          wsUrl: health.wsUrl ?? runtime?.wsUrl ?? this.wsUrl,
          socketPath: health.socketPath ?? runtime?.socketPath ?? this.socketPath,
          authToken,
          pid: health.pid ?? runtime?.pid ?? this.spawnedPid,
          version: health.version ?? runtime?.version ?? null,
          spawned: true,
          healthy: true,
        };
        return this.lastEndpoint;
      }
      await this.sleepImpl(this.pollIntervalMs);
    }

    throw new Error(
      `Timed out waiting for Tina daemon at ${this.baseUrl}/health after ${this.startupTimeoutMs}ms`,
    );
  }

  /**
   * Called when UI windows close. Intentionally keeps the detached background
   * daemon running so active workers and sessions survive window closure.
   */
  onAllWindowsClosed(): { daemonKeptAlive: true; pid: number | null } {
    return {
      daemonKeptAlive: true,
      pid: this.lastEndpoint?.pid ?? this.spawnedPid,
    };
  }
}
