import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  HarnessCapabilities,
  HarnessDescriptor,
  HarnessId,
  HarnessModelDescriptor,
} from '@tina/core';

const execFileAsync = promisify(execFile);

export interface HarnessScanOptions {
  searchPaths?: string[];
  env?: NodeJS.ProcessEnv;
  probeTimeoutMs?: number;
}

interface BuiltinHarnessSpec {
  id: HarnessId;
  name: string;
  binaryName: string;
  capabilities: HarnessCapabilities;
  defaultModels: HarnessModelDescriptor[];
}

export const BUILTIN_HARNESS_SPECS: readonly BuiltinHarnessSpec[] = [
  {
    id: 'agy',
    name: 'agy CLI',
    binaryName: 'agy',
    capabilities: {
      nativeResume: true,
      hotModelSwitch: true,
      streaming: true,
      thinkingLevels: ['low', 'medium', 'high'],
      structuredEvents: true,
      worktreeAware: true,
    },
    defaultModels: [
      {
        id: 'default',
        harnessId: 'agy',
        displayName: 'agy Default',
        supportsThinking: true,
        defaultThinkingLevel: 'medium',
      },
    ],
  },
  {
    id: 'dsh',
    name: 'dsh CLI',
    binaryName: 'dsh',
    capabilities: {
      nativeResume: true,
      hotModelSwitch: true,
      streaming: true,
      thinkingLevels: ['low', 'medium', 'high'],
      structuredEvents: true,
      worktreeAware: true,
    },
    defaultModels: [
      {
        id: 'default',
        harnessId: 'dsh',
        displayName: 'dsh Default',
        supportsThinking: true,
        defaultThinkingLevel: 'medium',
      },
    ],
  },
  {
    id: 'claude',
    name: 'Claude Code CLI',
    binaryName: 'claude',
    capabilities: {
      nativeResume: true,
      hotModelSwitch: true,
      streaming: true,
      thinkingLevels: ['off', 'low', 'medium', 'high'],
      structuredEvents: true,
      worktreeAware: true,
    },
    defaultModels: [
      {
        id: 'claude-opus-4-1',
        harnessId: 'claude',
        displayName: 'Claude Opus 4.1',
        supportsThinking: true,
        defaultThinkingLevel: 'medium',
      },
      {
        id: 'claude-sonnet-4',
        harnessId: 'claude',
        displayName: 'Claude Sonnet 4',
        supportsThinking: true,
        defaultThinkingLevel: 'medium',
      },
    ],
  },
  {
    id: 'codex',
    name: 'Codex CLI',
    binaryName: 'codex',
    capabilities: {
      nativeResume: true,
      hotModelSwitch: true,
      streaming: true,
      thinkingLevels: ['low', 'medium', 'high'],
      structuredEvents: true,
      worktreeAware: true,
    },
    defaultModels: [
      {
        id: 'gpt-5-codex',
        harnessId: 'codex',
        displayName: 'GPT-5 Codex',
        supportsThinking: true,
        defaultThinkingLevel: 'medium',
      },
      {
        id: 'o4-mini',
        harnessId: 'codex',
        displayName: 'o4-mini',
        supportsThinking: true,
        defaultThinkingLevel: 'medium',
      },
    ],
  },
];

export function buildCleanChildEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const cleaned: NodeJS.ProcessEnv = { ...baseEnv };
  delete cleaned['ANTHROPIC_BASE_URL'];
  delete cleaned['ANTHROPIC_AUTH_TOKEN'];
  return cleaned;
}

export function resolveSearchPaths(options?: HarnessScanOptions): string[] {
  if (options?.searchPaths) {
    return options.searchPaths;
  }

  const env = options?.env ?? process.env;
  const fromPath = (env['PATH'] ?? '')
    .split(path.delimiter)
    .map((p) => p.trim())
    .filter(Boolean);

  const home = env['HOME'] ?? os.homedir();
  const standardDirs = [
    path.join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
  ];

  const seen = new Set<string>();
  const combined: string[] = [];
  for (const dir of [...fromPath, ...standardDirs]) {
    if (!seen.has(dir)) {
      seen.add(dir);
      combined.push(dir);
    }
  }
  return combined;
}

export async function findExecutable(
  binaryName: string,
  searchPaths: readonly string[],
): Promise<string | null> {
  for (const dir of searchPaths) {
    const candidate = path.join(dir, binaryName);
    try {
      const stat = await fs.stat(candidate);
      if (!stat.isFile()) continue;
      await fs.access(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Continue searching remaining directories.
    }
  }
  return null;
}

export async function probeBinaryVersion(
  binaryPath: string,
  options?: { env?: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<string | null> {
  try {
    const { stdout, stderr } = await execFileAsync(binaryPath, ['--version'], {
      timeout: options?.timeoutMs ?? 4000,
      env: buildCleanChildEnv(options?.env),
      maxBuffer: 256 * 1024,
    });
    const text = stripAnsiAndCr(`${stdout}\n${stderr}`).trim();
    const firstLine = text
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.length > 0);
    return firstLine ?? null;
  } catch {
    return null;
  }
}

export async function probeAgyModels(
  binaryPath: string,
  options?: { env?: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<HarnessModelDescriptor[]> {
  try {
    const { stdout, stderr } = await execFileAsync(binaryPath, ['models'], {
      timeout: options?.timeoutMs ?? 12000,
      env: buildCleanChildEnv(options?.env),
      maxBuffer: 512 * 1024,
    });
    return parseAgyModelsOutput(`${stdout}\n${stderr}`);
  } catch {
    return [];
  }
}

export function parseAgyModelsOutput(raw: string): HarnessModelDescriptor[] {
  const cleaned = stripAnsiAndCr(raw);
  const models: HarnessModelDescriptor[] = [];

  for (const line of cleaned.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/fetching available models/i.test(trimmed)) continue;

    const match = /^([a-zA-Z0-9._:/-]+)(?:\t+|\s{2,})(.+)$/.exec(trimmed);
    if (!match) continue;
    const id = match[1]?.trim();
    const displayName = match[2]?.trim();
    if (!id || !displayName) continue;

    models.push({
      id,
      harnessId: 'agy',
      displayName,
      supportsThinking: true,
      defaultThinkingLevel: 'medium',
    });
  }

  return models;
}

export async function scanSingleHarness(
  harnessId: HarnessId,
  options?: HarnessScanOptions,
): Promise<HarnessDescriptor> {
  const spec = BUILTIN_HARNESS_SPECS.find((s) => s.id === harnessId);
  const scannedAt = new Date().toISOString();

  if (!spec) {
    return {
      id: harnessId,
      name: String(harnessId),
      binaryPath: null,
      version: null,
      available: false,
      capabilities: {
        nativeResume: false,
        hotModelSwitch: false,
        streaming: false,
        thinkingLevels: [],
        structuredEvents: false,
        worktreeAware: false,
      },
      models: [],
      scannedAt,
    };
  }

  const searchPaths = resolveSearchPaths(options);
  const binaryPath = await findExecutable(spec.binaryName, searchPaths);
  if (!binaryPath) {
    return {
      id: spec.id,
      name: spec.name,
      binaryPath: null,
      version: null,
      available: false,
      capabilities: spec.capabilities,
      models: [],
      scannedAt,
    };
  }

  const version = await probeBinaryVersion(binaryPath, {
    env: options?.env,
    timeoutMs: options?.probeTimeoutMs,
  });

  let models: HarnessModelDescriptor[] = spec.defaultModels;
  if (spec.id === 'agy') {
    const discovered = await probeAgyModels(binaryPath, {
      env: options?.env,
      timeoutMs: options?.probeTimeoutMs,
    });
    if (discovered.length > 0) {
      models = discovered;
    }
  }

  return {
    id: spec.id,
    name: spec.name,
    binaryPath,
    version,
    available: true,
    capabilities: spec.capabilities,
    models,
    scannedAt,
  };
}

/**
 * Non-invasive read-only scan of locally installed coding CLI harnesses
 * (`agy`, `dsh`, `claude`, `codex`). Missing binaries are reported cleanly
 * with `available: false` and never throw.
 */
export async function scanLocalHarnesses(
  options?: HarnessScanOptions,
): Promise<HarnessDescriptor[]> {
  return Promise.all(
    BUILTIN_HARNESS_SPECS.map((spec) => scanSingleHarness(spec.id, options)),
  );
}

function stripAnsiAndCr(input: string): string {
  // Remove ANSI escape sequences and keep the final segment after carriage returns.
  // eslint-disable-next-line no-control-regex
  const noAnsi = input.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '');
  return noAnsi
    .split('\n')
    .map((line) => {
      const parts = line.split('\r');
      return parts[parts.length - 1] ?? '';
    })
    .join('\n');
}
