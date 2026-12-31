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

export const MACOS_DSH_APP_BINARY =
  '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh';

export interface HarnessScanOptions {
  searchPaths?: string[];
  env?: NodeJS.ProcessEnv;
  probeTimeoutMs?: number;
  /** Optional injectable fallback binary paths per harness (used for macOS app bundles and unit tests). */
  fallbackBinaryPaths?: Partial<Record<HarnessId, string[]>>;
  /** Optional platform override for deterministic unit testing. */
  platform?: NodeJS.Platform;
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
  fallbackPaths: readonly string[] = [],
): Promise<string | null> {
  for (const dir of searchPaths) {
    const candidate = path.join(dir, binaryName);
    if (await isExecutableFile(candidate)) {
      return candidate;
    }
  }
  for (const candidate of fallbackPaths) {
    if (await isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) return false;
    await fs.access(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveFallbackBinaryPaths(
  harnessId: HarnessId,
  options?: HarnessScanOptions,
): string[] {
  const custom = options?.fallbackBinaryPaths?.[harnessId];
  if (custom) {
    return [...custom];
  }

  // Keep explicit searchPaths scans hermetic unless fallbackBinaryPaths is also provided.
  if (options?.searchPaths) {
    return [];
  }

  const platform = options?.platform ?? process.platform;
  if (harnessId === 'dsh' && platform === 'darwin') {
    return [MACOS_DSH_APP_BINARY];
  }

  return [];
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

export async function probeDshModels(
  binaryPath: string,
  options?: { env?: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<HarnessModelDescriptor[]> {
  try {
    const { stdout } = await execFileAsync(
      binaryPath,
      ['--profile', 'headless', '--dump-config'],
      {
        timeout: options?.timeoutMs ?? 8000,
        env: buildCleanChildEnv(options?.env),
        maxBuffer: 1024 * 1024,
      },
    );
    return parseDshDumpConfigModels(stdout);
  } catch {
    return [];
  }
}

/**
 * Parses read-only YAML output from `dsh --profile headless --dump-config`
 * to extract declared provider models and default agent model without touching
 * any user configuration files.
 */
export function parseDshDumpConfigModels(raw: string): HarnessModelDescriptor[] {
  const cleaned = stripAnsiAndCr(raw);
  const lines = cleaned.split('\n');

  const discovered = new Map<string, HarnessModelDescriptor>();
  let inModelsIndent: number | null = null;
  let itemIndent: number | null = null;
  let current: {
    id?: string;
    name?: string;
    contextWindow?: number;
    supportsThinking?: boolean;
  } | null = null;

  const flushCurrent = (): void => {
    if (!current?.id) return;
    if (!discovered.has(current.id)) {
      discovered.set(current.id, {
        id: current.id,
        harnessId: 'dsh',
        displayName: current.name ? `${current.name} (${current.id})` : current.id,
        ...(current.contextWindow ? { contextWindow: current.contextWindow } : {}),
        supportsThinking: current.supportsThinking ?? true,
        defaultThinkingLevel: 'medium',
      });
    }
    current = null;
  };

  let inDefaultModelSection = false;
  let defaultModelId: string | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;

    if (trimmed === '- id: agent-default-model') {
      flushCurrent();
      inModelsIndent = null;
      itemIndent = null;
      inDefaultModelSection = true;
      continue;
    }

    if (inDefaultModelSection) {
      if (indent === 0 && trimmed.startsWith('- id:')) {
        inDefaultModelSection = false;
      } else {
        const modelMatch = /^model:\s*['"]?([a-zA-Z0-9._:/-]+)['"]?$/.exec(trimmed);
        if (modelMatch?.[1]) {
          defaultModelId = modelMatch[1];
        }
      }
    }

    if (inModelsIndent !== null) {
      if (indent <= inModelsIndent) {
        flushCurrent();
        inModelsIndent = null;
        itemIndent = null;
      } else if (trimmed.startsWith('- ') && (itemIndent === null || indent === itemIndent)) {
        flushCurrent();
        itemIndent = indent;
        current = {};
        const rest = trimmed.slice(2).trim();
        applyDshModelField(rest, current);
        continue;
      } else if (current) {
        applyDshModelField(trimmed, current);
        continue;
      }
    }

    if (/^models:\s*$/.test(trimmed)) {
      inModelsIndent = indent;
      itemIndent = null;
      current = null;
    }
  }

  flushCurrent();

  if (defaultModelId && !discovered.has(defaultModelId)) {
    discovered.set(defaultModelId, {
      id: defaultModelId,
      harnessId: 'dsh',
      displayName: defaultModelId,
      supportsThinking: true,
      defaultThinkingLevel: 'medium',
    });
  }

  return Array.from(discovered.values());
}

function applyDshModelField(
  line: string,
  target: {
    id?: string;
    name?: string;
    contextWindow?: number;
    supportsThinking?: boolean;
  },
): void {
  const idMatch = /^id:\s*['"]?([a-zA-Z0-9._:/-]+)['"]?$/.exec(line);
  if (idMatch?.[1]) {
    target.id = idMatch[1];
    return;
  }
  const nameMatch = /^name:\s*['"]?(.+?)['"]?$/.exec(line);
  if (nameMatch?.[1]) {
    target.name = nameMatch[1].trim();
    return;
  }
  const ctxMatch = /^contextWindow:\s*(\d+)$/.exec(line);
  if (ctxMatch?.[1]) {
    const parsed = Number.parseInt(ctxMatch[1], 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      target.contextWindow = parsed;
    }
    return;
  }
  const thinkingMatch = /^supportsReasoningEffort:\s*(true|false)$/i.exec(line);
  if (thinkingMatch?.[1]) {
    target.supportsThinking = thinkingMatch[1].toLowerCase() === 'true';
  }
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
  const fallbackPaths = resolveFallbackBinaryPaths(spec.id, options);
  const binaryPath = await findExecutable(spec.binaryName, searchPaths, fallbackPaths);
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
  } else if (spec.id === 'dsh') {
    const discovered = await probeDshModels(binaryPath, {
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
