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
  HarnessModelEffortOption,
  ThinkingLevel,
} from '@tina/core';

const execFileAsync = promisify(execFile);

export const MACOS_DSH_APP_BINARY =
  '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh';

/**
 * Effort suffixes embedded directly in agy model IDs (e.g. `example-model-high`).
 * Passing `--effort` alongside a model ID carrying one of these suffixes causes agy
 * to reject the invocation with a conflicting model/effort error.
 */
export const AGY_EFFORT_SUFFIX_RE = /-(minimal|low|medium|high|xhigh|max)$/i;
const AGY_EFFORT_LABEL_SUFFIX_RE =
  /\s*[(\[]\s*(minimal|low|medium|high|xhigh|max)\s*[)\]]\s*$/i;

const CANONICAL_EFFORT_ORDER = [
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

const EFFORT_LABELS: Record<string, string> = {
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
};

export function formatEffortLabel(level: string): string {
  const normalized = level.trim().toLowerCase();
  if (EFFORT_LABELS[normalized]) {
    return EFFORT_LABELS[normalized]!;
  }
  if (!normalized) return '';
  return normalized.charAt(0).toUpperCase() + normalized.slice(1);
}

export function sortEffortOptions(
  efforts: readonly HarnessModelEffortOption[],
): HarnessModelEffortOption[] {
  const seen = new Set<string>();
  const deduped: HarnessModelEffortOption[] = [];
  for (const item of efforts) {
    const level = item.level.trim().toLowerCase();
    if (!level || seen.has(level)) continue;
    seen.add(level);
    deduped.push({
      level,
      label: item.label?.trim() || formatEffortLabel(level),
      ...(item.resolvedModelId ? { resolvedModelId: item.resolvedModelId } : {}),
    });
  }

  return deduped.sort((a, b) => {
    const idxA = CANONICAL_EFFORT_ORDER.indexOf(
      a.level as (typeof CANONICAL_EFFORT_ORDER)[number],
    );
    const idxB = CANONICAL_EFFORT_ORDER.indexOf(
      b.level as (typeof CANONICAL_EFFORT_ORDER)[number],
    );
    if (idxA === -1 && idxB === -1) return 0;
    if (idxA === -1) return 1;
    if (idxB === -1) return -1;
    return idxA - idxB;
  });
}

export function buildEffortOptions(
  levels: readonly string[],
): HarnessModelEffortOption[] {
  return sortEffortOptions(
    levels.map((level) => ({
      level,
      label: formatEffortLabel(level),
    })),
  );
}

export function pickDefaultThinkingLevel(
  efforts: readonly HarnessModelEffortOption[],
  preferred?: string | null,
): ThinkingLevel | undefined {
  if (efforts.length === 0) return undefined;
  const normalizedPreferred = preferred?.trim().toLowerCase();
  if (
    normalizedPreferred &&
    efforts.some((e) => e.level === normalizedPreferred)
  ) {
    return normalizedPreferred as ThinkingLevel;
  }
  if (efforts.some((e) => e.level === 'medium')) {
    return 'medium';
  }
  return efforts[0]!.level as ThinkingLevel;
}

export interface HarnessScanOptions {
  searchPaths?: string[];
  env?: NodeJS.ProcessEnv;
  probeTimeoutMs?: number;
  /** Optional injectable fallback binary paths per harness (used for macOS app bundles and unit tests). */
  fallbackBinaryPaths?: Partial<Record<HarnessId, string[]>>;
  /** Optional platform override for deterministic unit testing. */
  platform?: NodeJS.Platform;
  /** Optional Codex home directory override for read-only model cache discovery in tests. */
  codexHome?: string;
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
    name: 'Antigravity',
    binaryName: 'agy',
    capabilities: {
      nativeResume: true,
      hotModelSwitch: true,
      streaming: true,
      thinkingLevels: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      structuredEvents: true,
      worktreeAware: true,
    },
    defaultModels: [
      {
        id: 'default',
        baseModelId: 'default',
        harnessId: 'agy',
        providerId: 'agy',
        displayName: 'Antigravity Default',
        supportsThinking: true,
        defaultThinkingLevel: 'medium',
        efforts: buildEffortOptions(['low', 'medium', 'high']),
        supportedThinkingLevels: ['low', 'medium', 'high'],
      },
    ],
  },
  {
    id: 'dsh',
    name: 'DeepSeek Harness',
    binaryName: 'dsh',
    capabilities: {
      nativeResume: true,
      hotModelSwitch: true,
      streaming: true,
      thinkingLevels: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      structuredEvents: true,
      worktreeAware: true,
    },
    defaultModels: [
      {
        id: 'default',
        baseModelId: 'default',
        harnessId: 'dsh',
        providerId: 'dsh',
        displayName: 'DeepSeek Harness Default',
        supportsThinking: true,
        defaultThinkingLevel: 'medium',
        efforts: buildEffortOptions(['low', 'medium', 'high']),
        supportedThinkingLevels: ['low', 'medium', 'high'],
      },
    ],
  },
  {
    id: 'claude',
    name: 'Claude',
    binaryName: 'claude',
    capabilities: {
      nativeResume: true,
      hotModelSwitch: true,
      streaming: true,
      thinkingLevels: ['off', 'low', 'medium', 'high', 'max'],
      structuredEvents: true,
      worktreeAware: true,
    },
    defaultModels: [
      {
        id: 'claude-opus-4-1',
        baseModelId: 'claude-opus-4-1',
        harnessId: 'claude',
        providerId: 'claude',
        displayName: 'Claude Opus 4.1',
        supportsThinking: true,
        defaultThinkingLevel: 'medium',
        efforts: buildEffortOptions(['low', 'medium', 'high', 'max']),
        supportedThinkingLevels: ['low', 'medium', 'high', 'max'],
      },
      {
        id: 'claude-sonnet-4',
        baseModelId: 'claude-sonnet-4',
        harnessId: 'claude',
        providerId: 'claude',
        displayName: 'Claude Sonnet 4',
        supportsThinking: true,
        defaultThinkingLevel: 'medium',
        efforts: buildEffortOptions(['low', 'medium', 'high']),
        supportedThinkingLevels: ['low', 'medium', 'high'],
      },
    ],
  },
  {
    id: 'codex',
    name: 'Codex',
    binaryName: 'codex',
    capabilities: {
      nativeResume: true,
      hotModelSwitch: true,
      streaming: true,
      thinkingLevels: ['minimal', 'low', 'medium', 'high', 'xhigh'],
      structuredEvents: true,
      worktreeAware: true,
    },
    defaultModels: [
      {
        id: 'gpt-5-codex',
        baseModelId: 'gpt-5-codex',
        harnessId: 'codex',
        providerId: 'codex',
        displayName: 'GPT-5 Codex',
        supportsThinking: true,
        defaultThinkingLevel: 'medium',
        efforts: buildEffortOptions(['low', 'medium', 'high']),
        supportedThinkingLevels: ['low', 'medium', 'high'],
      },
      {
        id: 'o4-mini',
        baseModelId: 'o4-mini',
        harnessId: 'codex',
        providerId: 'codex',
        displayName: 'o4-mini',
        supportsThinking: true,
        defaultThinkingLevel: 'medium',
        efforts: buildEffortOptions(['low', 'medium', 'high']),
        supportedThinkingLevels: ['low', 'medium', 'high'],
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
  const groups = new Map<
    string,
    {
      baseModelId: string;
      displayName: string;
      hasBareEntry: boolean;
      efforts: HarnessModelEffortOption[];
    }
  >();

  for (const line of cleaned.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/fetching available models/i.test(trimmed)) continue;

    const match = /^([a-zA-Z0-9._:/-]+)(?:\t+|\s{2,})(.+)$/.exec(trimmed);
    if (!match) continue;
    const id = match[1]?.trim();
    const displayName = match[2]?.trim();
    if (!id || !displayName) continue;

    const suffixMatch = AGY_EFFORT_SUFFIX_RE.exec(id);
    if (suffixMatch?.[1]) {
      const level = suffixMatch[1].toLowerCase();
      const baseModelId = id.slice(0, id.length - suffixMatch[0].length);
      if (!baseModelId) continue;

      const cleanedDisplayName =
        displayName.replace(AGY_EFFORT_LABEL_SUFFIX_RE, '').trim() || displayName;
      let group = groups.get(baseModelId);
      if (!group) {
        group = {
          baseModelId,
          displayName: cleanedDisplayName,
          hasBareEntry: false,
          efforts: [],
        };
        groups.set(baseModelId, group);
      }
      group.efforts.push({
        level,
        label: formatEffortLabel(level),
        resolvedModelId: id,
      });
      continue;
    }

    const existing = groups.get(id);
    if (existing) {
      existing.displayName = displayName;
      existing.hasBareEntry = true;
    } else {
      groups.set(id, {
        baseModelId: id,
        displayName,
        hasBareEntry: true,
        efforts: [],
      });
    }
  }

  return Array.from(groups.values()).map((group) => {
    if (group.efforts.length > 0) {
      const efforts = sortEffortOptions(group.efforts);
      const defaultThinkingLevel = pickDefaultThinkingLevel(efforts);
      return {
        id: group.baseModelId,
        baseModelId: group.baseModelId,
        harnessId: 'agy',
        providerId: 'agy',
        displayName: group.displayName,
        supportsThinking: true,
        ...(defaultThinkingLevel ? { defaultThinkingLevel } : {}),
        efforts,
        supportedThinkingLevels: efforts.map((e) => e.level),
        tags: ['effort-variants'],
      };
    }

    return {
      id: group.baseModelId,
      baseModelId: group.baseModelId,
      harnessId: 'agy',
      providerId: 'agy',
      displayName: group.displayName,
      supportsThinking: false,
      efforts: [],
      supportedThinkingLevels: [],
      tags: ['fixed-effort'],
    };
  });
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
 * to extract declared provider models, provider keys, supported reasoning efforts,
 * and default agent model without touching any user configuration files.
 */
export function parseDshDumpConfigModels(raw: string): HarnessModelDescriptor[] {
  const cleaned = stripAnsiAndCr(raw);
  const lines = cleaned.split('\n');

  const discovered = new Map<string, HarnessModelDescriptor>();
  let inProvidersIndent: number | null = null;
  let currentProviderIndent: number | null = null;
  let currentProvider: string | null = null;
  let inModelsIndent: number | null = null;
  let itemIndent: number | null = null;
  let inReasoningEffortsIndent: number | null = null;
  let current: {
    id?: string;
    name?: string;
    provider?: string;
    contextWindow?: number;
    supportsThinking?: boolean;
    reasoningEfforts?: string[];
  } | null = null;

  const flushCurrent = (): void => {
    if (!current?.id) {
      current = null;
      return;
    }
    if (!discovered.has(current.id)) {
      let efforts: HarnessModelEffortOption[];
      let supportsThinking: boolean;

      if (current.supportsThinking === false) {
        efforts = [];
        supportsThinking = false;
      } else if (current.reasoningEfforts && current.reasoningEfforts.length > 0) {
        efforts = buildEffortOptions(current.reasoningEfforts);
        supportsThinking = true;
      } else if (current.supportsThinking === true) {
        efforts = buildEffortOptions(['low', 'medium', 'high']);
        supportsThinking = true;
      } else {
        efforts = [];
        supportsThinking = false;
      }

      const defaultThinkingLevel = pickDefaultThinkingLevel(efforts);
      const displayName =
        current.name && current.name !== current.id
          ? `${current.name} (${current.id})`
          : current.id;

      discovered.set(current.id, {
        id: current.id,
        baseModelId: current.id,
        harnessId: 'dsh',
        providerId: current.provider ?? 'dsh',
        displayName,
        ...(current.provider ? { provider: current.provider } : {}),
        ...(current.contextWindow ? { contextWindow: current.contextWindow } : {}),
        supportsThinking,
        ...(defaultThinkingLevel ? { defaultThinkingLevel } : {}),
        efforts,
        supportedThinkingLevels: efforts.map((e) => e.level),
      });
    }
    current = null;
  };

  let inDefaultModelSection = false;
  let defaultModelId: string | null = null;
  let defaultProvider: string | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;

    if (trimmed === '- id: agent-default-model') {
      flushCurrent();
      inModelsIndent = null;
      itemIndent = null;
      inReasoningEffortsIndent = null;
      inProvidersIndent = null;
      currentProviderIndent = null;
      currentProvider = null;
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
        const providerMatch = /^provider:\s*['"]?([a-zA-Z0-9._:/-]+)['"]?$/.exec(trimmed);
        if (providerMatch?.[1]) {
          defaultProvider = providerMatch[1];
        }
      }
    }

    if (inProvidersIndent !== null && indent <= inProvidersIndent) {
      flushCurrent();
      inModelsIndent = null;
      itemIndent = null;
      inReasoningEffortsIndent = null;
      inProvidersIndent = null;
      currentProviderIndent = null;
      currentProvider = null;
    }

    if (inReasoningEffortsIndent !== null) {
      if (indent <= inReasoningEffortsIndent) {
        inReasoningEffortsIndent = null;
      } else if (current) {
        const effortMatch = /^([a-zA-Z0-9_-]+):\s*['"]?([a-zA-Z0-9_-]+)['"]?$/.exec(trimmed);
        if (effortMatch?.[1]) {
          current.reasoningEfforts ??= [];
          if (!current.reasoningEfforts.includes(effortMatch[1])) {
            current.reasoningEfforts.push(effortMatch[1]);
          }
        }
        continue;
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
        current = {
          ...(currentProvider ? { provider: currentProvider } : {}),
        };
        const rest = trimmed.slice(2).trim();
        applyDshModelField(rest, current);
        continue;
      } else if (current) {
        if (/^reasoningEfforts:\s*$/.test(trimmed)) {
          inReasoningEffortsIndent = indent;
          continue;
        }
        applyDshModelField(trimmed, current);
        continue;
      }
    }

    if (/^providers:\s*$/.test(trimmed)) {
      inProvidersIndent = indent;
      currentProviderIndent = null;
      currentProvider = null;
      continue;
    }

    if (inProvidersIndent !== null && indent > inProvidersIndent) {
      if (/^models:\s*$/.test(trimmed)) {
        inModelsIndent = indent;
        itemIndent = null;
        current = null;
        continue;
      }
      const providerKeyMatch = /^([a-zA-Z0-9._-]+):\s*$/.exec(trimmed);
      if (
        providerKeyMatch?.[1] &&
        (currentProviderIndent === null || indent <= currentProviderIndent)
      ) {
        currentProviderIndent = indent;
        currentProvider = providerKeyMatch[1];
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

  if (defaultModelId) {
    const existing = discovered.get(defaultModelId);
    if (existing) {
      if (!existing.provider && defaultProvider) {
        existing.provider = defaultProvider;
        existing.providerId = defaultProvider;
      }
      // Keep the configured default model first in the returned list.
      discovered.delete(defaultModelId);
      return [existing, ...Array.from(discovered.values())];
    }
    return [
      {
        id: defaultModelId,
        baseModelId: defaultModelId,
        harnessId: 'dsh',
        providerId: defaultProvider ?? 'dsh',
        displayName: defaultModelId,
        ...(defaultProvider ? { provider: defaultProvider } : {}),
        supportsThinking: false,
        efforts: [],
        supportedThinkingLevels: [],
      },
      ...Array.from(discovered.values()),
    ];
  }

  return Array.from(discovered.values());
}

export async function probeCodexModels(
  options?: { env?: NodeJS.ProcessEnv; codexHome?: string },
): Promise<HarnessModelDescriptor[]> {
  try {
    const env = options?.env ?? process.env;
    const home = env['HOME'] ?? os.homedir();
    const codexHome = options?.codexHome ?? env['CODEX_HOME'] ?? path.join(home, '.codex');
    const cachePath = path.join(codexHome, 'models_cache.json');
    const raw = await fs.readFile(cachePath, 'utf8');
    return parseCodexModelsCache(raw);
  } catch {
    return [];
  }
}

export function parseCodexModelsCache(raw: string): HarnessModelDescriptor[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return [];
    }
    const modelsRaw = (parsed as Record<string, unknown>)['models'];
    if (!Array.isArray(modelsRaw)) {
      return [];
    }

    const models: HarnessModelDescriptor[] = [];
    const seen = new Set<string>();
    for (const item of modelsRaw) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const visibility = typeof rec['visibility'] === 'string' ? rec['visibility'] : 'list';
      if (visibility === 'hide') continue;

      const slug = typeof rec['slug'] === 'string' ? rec['slug'].trim() : '';
      if (!slug || seen.has(slug)) continue;
      seen.add(slug);

      const displayName =
        typeof rec['display_name'] === 'string' && rec['display_name'].trim().length > 0
          ? rec['display_name'].trim()
          : slug;
      const contextWindow =
        typeof rec['context_window'] === 'number' &&
        Number.isFinite(rec['context_window']) &&
        rec['context_window'] > 0
          ? rec['context_window']
          : undefined;

      const hasExplicitLevels = Array.isArray(rec['supported_reasoning_levels']);
      const rawLevels = hasExplicitLevels
        ? (rec['supported_reasoning_levels'] as unknown[])
        : [];
      const parsedLevels: string[] = [];
      for (const lvl of rawLevels) {
        if (typeof lvl === 'string' && lvl.trim()) {
          parsedLevels.push(lvl.trim());
        } else if (lvl && typeof lvl === 'object' && !Array.isArray(lvl)) {
          const effort = (lvl as Record<string, unknown>)['effort'];
          if (typeof effort === 'string' && effort.trim()) {
            parsedLevels.push(effort.trim());
          }
        }
      }

      const efforts = hasExplicitLevels
        ? buildEffortOptions(parsedLevels)
        : buildEffortOptions(['low', 'medium', 'high']);
      const supportsThinking = efforts.length > 0;

      const rawDefault =
        typeof rec['default_reasoning_level'] === 'string'
          ? rec['default_reasoning_level'].toLowerCase()
          : undefined;
      const defaultThinkingLevel = pickDefaultThinkingLevel(efforts, rawDefault);

      models.push({
        id: slug,
        baseModelId: slug,
        harnessId: 'codex',
        providerId: 'codex',
        displayName,
        ...(contextWindow ? { contextWindow } : {}),
        supportsThinking,
        ...(defaultThinkingLevel ? { defaultThinkingLevel } : {}),
        efforts,
        supportedThinkingLevels: efforts.map((e) => e.level),
      });
    }
    return models;
  } catch {
    return [];
  }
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
  } else if (spec.id === 'codex' && (options?.codexHome || !options?.searchPaths)) {
    const discovered = await probeCodexModels({
      env: options?.env,
      codexHome: options?.codexHome,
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
