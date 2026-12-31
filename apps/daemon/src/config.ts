import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_HOME_ROLLOVER_MAX_TOKENS,
  DEFAULT_HOME_ROLLOVER_MAX_TURNS,
  resolveTinaDataDir,
} from '@tina/core';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export const DEFAULT_DAEMON_HTTP_PORT = 17420;

export interface DaemonConfig {
  dataDir: string;
  socketPath: string;
  runtimeInfoPath: string;
  httpHost: string;
  httpPort: number;
  authToken: string;
  dbPath: string;
  transcriptsDir: string;
  memoryDir: string;
  worktreesDir: string;
  homeRolloverMaxTurns: number;
  homeRolloverMaxTokens: number;
  logLevel: LogLevel;
}

export function loadDaemonConfig(
  env: NodeJS.ProcessEnv = process.env,
): DaemonConfig {
  const dataDir = path.resolve(
    resolveTinaDataDir({
      overrideDir: env['TINA_DATA_DIR'] || env['TINA_HOME'],
      homeDir: os.homedir(),
    }),
  );
  const parsedPort = Number.parseInt(
    env['TINA_HTTP_PORT'] ?? String(DEFAULT_DAEMON_HTTP_PORT),
    10,
  );
  const httpPort =
    Number.isFinite(parsedPort) && parsedPort >= 0
      ? parsedPort
      : DEFAULT_DAEMON_HTTP_PORT;

  const rawLevel = env['TINA_LOG_LEVEL'];
  const logLevel: LogLevel =
    rawLevel === 'debug' ||
    rawLevel === 'info' ||
    rawLevel === 'warn' ||
    rawLevel === 'error'
      ? rawLevel
      : 'info';

  const parsedMaxTurns = Number.parseInt(
    env['TINA_HOME_ROLLOVER_MAX_TURNS'] ?? String(DEFAULT_HOME_ROLLOVER_MAX_TURNS),
    10,
  );
  const homeRolloverMaxTurns =
    Number.isFinite(parsedMaxTurns) && parsedMaxTurns > 0
      ? parsedMaxTurns
      : DEFAULT_HOME_ROLLOVER_MAX_TURNS;

  const parsedMaxTokens = Number.parseInt(
    env['TINA_HOME_ROLLOVER_MAX_TOKENS'] ?? String(DEFAULT_HOME_ROLLOVER_MAX_TOKENS),
    10,
  );
  const homeRolloverMaxTokens =
    Number.isFinite(parsedMaxTokens) && parsedMaxTokens > 0
      ? parsedMaxTokens
      : DEFAULT_HOME_ROLLOVER_MAX_TOKENS;

  const explicitToken = env['TINA_AUTH_TOKEN']?.trim();
  const authToken =
    explicitToken && explicitToken.length > 0
      ? explicitToken
      : crypto.randomBytes(32).toString('hex');

  return {
    dataDir,
    socketPath: env['TINA_SOCKET_PATH'] || path.join(dataDir, 'run', 'daemon.sock'),
    runtimeInfoPath: path.join(dataDir, 'run', 'daemon.json'),
    httpHost: env['TINA_HTTP_HOST'] || '127.0.0.1',
    httpPort,
    authToken,
    dbPath: env['TINA_DB_PATH'] || path.join(dataDir, 'state', 'tina.db'),
    transcriptsDir: path.join(dataDir, 'transcripts'),
    memoryDir: path.join(dataDir, 'memory'),
    worktreesDir: path.join(dataDir, 'worktrees'),
    homeRolloverMaxTurns,
    homeRolloverMaxTokens,
    logLevel,
  };
}
