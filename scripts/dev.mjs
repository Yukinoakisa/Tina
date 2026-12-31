#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mode = process.argv[2] === 'start' ? 'start' : 'dev';

const daemonHost = process.env['TINA_HTTP_HOST'] || '127.0.0.1';
const daemonPort = process.env['TINA_HTTP_PORT'] || '17420';
const daemonBaseUrl = `http://${daemonHost}:${daemonPort}`;
const dataDir = path.resolve(
  process.env['TINA_DATA_DIR'] ||
    process.env['TINA_HOME'] ||
    path.join(os.homedir(), '.tina'),
);
const runtimeInfoPath = path.join(dataDir, 'run', 'daemon.json');
const devPort = process.env['TINA_DESKTOP_DEV_PORT'] || '5173';
const devUrl = process.env['TINA_DESKTOP_DEV_URL'] || `http://127.0.0.1:${devPort}`;

function readRuntimeAuthToken() {
  try {
    const raw = fs.readFileSync(runtimeInfoPath, 'utf8');
    const parsed = JSON.parse(raw);
    return typeof parsed?.authToken === 'string' && parsed.authToken.trim()
      ? parsed.authToken.trim()
      : null;
  } catch {
    return null;
  }
}

const sharedEnv = {
  ...process.env,
  TINA_NODE_EXECUTABLE: process.env['TINA_NODE_EXECUTABLE'] || process.execPath,
  TINA_DATA_DIR: dataDir,
  TINA_HTTP_HOST: daemonHost,
  TINA_HTTP_PORT: daemonPort,
  TINA_DESKTOP_DEV_PORT: devPort,
};

const managedChildren = [];
let shuttingDown = false;

function runBuildStep(label, args) {
  process.stderr.write(`[tina:${mode}] building ${label}...\n`);
  const result = spawnSync('pnpm', args, {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    env: sharedEnv,
    shell: process.platform === 'win32',
  });
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

function ensureBuildArtifacts() {
  const coreEntry = path.join(REPO_ROOT, 'packages', 'core', 'dist', 'index.js');
  const daemonEntry = path.join(REPO_ROOT, 'apps', 'daemon', 'dist', 'index.js');
  const desktopHtml = path.join(REPO_ROOT, 'apps', 'desktop', 'dist', 'index.html');
  const electronMain = path.join(REPO_ROOT, 'apps', 'desktop', 'dist-electron', 'main.js');
  const electronPreload = path.join(REPO_ROOT, 'apps', 'desktop', 'dist-electron', 'preload.cjs');

  if (mode === 'start') {
    const missing = [coreEntry, daemonEntry, desktopHtml, electronMain, electronPreload].some(
      (filePath) => !fs.existsSync(filePath),
    );
    if (missing) {
      runBuildStep('workspace packages', ['build']);
    }
    return;
  }

  if (!fs.existsSync(coreEntry)) {
    runBuildStep('@tina/core', ['--filter', '@tina/core', 'build']);
  }
  if (!fs.existsSync(electronMain) || !fs.existsSync(electronPreload)) {
    runBuildStep('@tina/desktop electron main/preload', ['--filter', '@tina/desktop', 'build:electron']);
  }
}

async function probeDaemonHealth() {
  try {
    const res = await fetch(`${daemonBaseUrl}/health`, {
      signal: AbortSignal.timeout(1000),
    });
    if (!res.ok) return false;
    const body = await res.json();
    return Boolean(body && body.ok === true && body.service === 'tina-daemon');
  } catch {
    return false;
  }
}

async function probeHttpReady(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(1000) });
    return res.ok;
  } catch {
    return false;
  }
}

async function waitForReady(checkFn, label, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (shuttingDown) return false;
    if (await checkFn()) return true;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

function terminateEntry(entry, signal) {
  if (entry.exited || !entry.child.pid) return;
  try {
    if (process.platform !== 'win32') {
      process.kill(-entry.child.pid, signal);
    } else {
      entry.child.kill(signal);
    }
  } catch {
    try {
      entry.child.kill(signal);
    } catch {
      // Ignore already exited child.
    }
  }
}

async function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;

  for (const entry of managedChildren) {
    terminateEntry(entry, 'SIGTERM');
  }

  const deadline = Date.now() + 2500;
  while (Date.now() < deadline && managedChildren.some((e) => !e.exited)) {
    await new Promise((resolve) => setTimeout(resolve, 80));
  }

  for (const entry of managedChildren) {
    if (!entry.exited) {
      terminateEntry(entry, 'SIGKILL');
    }
  }

  process.exit(exitCode);
}

function launch(name, command, args, env = sharedEnv, { isPrimary = false } = {}) {
  const child = spawn(command, args, {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    env,
    detached: process.platform !== 'win32',
    shell: process.platform === 'win32',
  });
  const entry = { name, child, exited: false };
  managedChildren.push(entry);

  child.on('exit', (code, signal) => {
    entry.exited = true;
    if (shuttingDown) return;

    if (isPrimary) {
      void shutdown(code ?? (signal ? 1 : 0));
      return;
    }

    if (code && code !== 0) {
      process.stderr.write(`[tina:${name}] exited with code ${code}\n`);
      void shutdown(code);
    }
  });

  return entry;
}

process.once('SIGINT', () => {
  void shutdown(0);
});
process.once('SIGTERM', () => {
  void shutdown(0);
});

async function main() {
  ensureBuildArtifacts();

  const daemonAlreadyRunning = await probeDaemonHealth();
  let resolvedAuthToken =
    process.env['TINA_AUTH_TOKEN']?.trim() || readRuntimeAuthToken() || null;

  if (!daemonAlreadyRunning) {
    if (!resolvedAuthToken) {
      resolvedAuthToken = crypto.randomBytes(32).toString('hex');
    }
    const daemonEnv = {
      ...sharedEnv,
      TINA_AUTH_TOKEN: resolvedAuthToken,
    };
    if (mode === 'start') {
      launch(
        'daemon',
        process.execPath,
        [path.join(REPO_ROOT, 'apps', 'daemon', 'dist', 'index.js')],
        daemonEnv,
      );
    } else {
      launch('daemon', 'pnpm', ['--filter', '@tina/daemon', 'dev'], daemonEnv);
    }
    await waitForReady(probeDaemonHealth, `tina-daemon (${daemonBaseUrl}/health)`);
    resolvedAuthToken = readRuntimeAuthToken() || resolvedAuthToken;
  }

  const runtimeEnv = {
    ...sharedEnv,
    ...(resolvedAuthToken ? { TINA_AUTH_TOKEN: resolvedAuthToken } : {}),
  };

  if (mode === 'start') {
    const startEnv = { ...runtimeEnv };
    delete startEnv['TINA_DESKTOP_DEV_URL'];
    launch(
      'desktop',
      'pnpm',
      ['--filter', '@tina/desktop', 'exec', 'electron', '.'],
      startEnv,
      { isPrimary: true },
    );
  } else {
    const viteEnv = {
      ...runtimeEnv,
      ...(resolvedAuthToken ? { VITE_TINA_AUTH_TOKEN: resolvedAuthToken } : {}),
    };
    launch('vite', 'pnpm', ['--filter', '@tina/desktop', 'dev'], viteEnv);
    await waitForReady(() => probeHttpReady(devUrl), `desktop Vite dev server (${devUrl})`);
    launch(
      'desktop',
      'pnpm',
      ['--filter', '@tina/desktop', 'exec', 'electron', '.'],
      { ...runtimeEnv, TINA_DESKTOP_DEV_URL: devUrl },
      { isPrimary: true },
    );
  }
}

void main().catch((err) => {
  process.stderr.write(
    `[tina:${mode}] startup error: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  void shutdown(1);
});
