import type {
  HarnessDescriptor,
  HarnessId,
  HarnessModelDescriptor,
  HarnessModelEffortOption,
  ThinkingLevel,
} from '@tina/core';

const HARNESS_DISPLAY_LABELS: Record<string, string> = {
  agy: 'Antigravity',
  dsh: 'DeepSeek Harness',
  codex: 'Codex',
  claude: 'Claude',
  mock: 'Simulator',
};

const EFFORT_LABELS: Record<string, string> = {
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
};

export function getHarnessDisplayName(
  harness: Pick<HarnessDescriptor, 'id' | 'name'> | undefined,
  fallbackId?: HarnessId | string,
): string {
  const id = String(harness?.id ?? fallbackId ?? '');
  if (HARNESS_DISPLAY_LABELS[id]) {
    return HARNESS_DISPLAY_LABELS[id]!;
  }
  return harness?.name || id;
}

/**
 * Hides the internal `mock` (Simulator) harness in UI selectors whenever at
 * least one real local engine (`agy`/`dsh`/`codex`/`claude`) is installed and
 * available, keeping `mock` visible only when 0 real engines are available.
 */
export function filterVisibleHarnessesForUi(
  harnesses: readonly HarnessDescriptor[],
): HarnessDescriptor[] {
  const hasRealAvailable = harnesses.some((h) => h.id !== 'mock' && h.available);
  if (!hasRealAvailable) {
    return [...harnesses];
  }
  return harnesses.filter((h) => h.id !== 'mock');
}

export function formatEffortLabel(level: string): string {
  const key = level.trim().toLowerCase();
  if (EFFORT_LABELS[key]) return EFFORT_LABELS[key]!;
  if (!key) return '';
  return key.charAt(0).toUpperCase() + key.slice(1);
}

export function getModelEfforts(
  model: HarnessModelDescriptor | null | undefined,
): HarnessModelEffortOption[] {
  if (!model) return [];
  if (Array.isArray(model.efforts)) {
    return model.efforts;
  }
  if (model.supportsThinking === false) {
    return [];
  }
  if (Array.isArray(model.supportedThinkingLevels) && model.supportedThinkingLevels.length > 0) {
    return model.supportedThinkingLevels.map((level) => ({
      level,
      label: formatEffortLabel(level),
    }));
  }
  return [
    { level: 'low', label: 'Low' },
    { level: 'medium', label: 'Medium' },
    { level: 'high', label: 'High' },
  ];
}

export function modelMatchesId(
  model: HarnessModelDescriptor,
  modelId: string | null | undefined,
): boolean {
  const trimmed = modelId?.trim();
  if (!trimmed) return false;
  if (model.id === trimmed || model.baseModelId === trimmed) {
    return true;
  }
  return Boolean(model.efforts?.some((e) => e.resolvedModelId === trimmed));
}

export function findModelDescriptor(
  harness: HarnessDescriptor | undefined,
  modelId: string | null | undefined,
): HarnessModelDescriptor | undefined {
  if (!harness || !modelId?.trim()) return undefined;
  return harness.models.find((m) => modelMatchesId(m, modelId));
}

export function resolveActiveEffort(
  model: HarnessModelDescriptor | undefined,
  currentModelId: string | null | undefined,
  currentThinkingLevel: ThinkingLevel | null | undefined,
): HarnessModelEffortOption | null {
  const efforts = getModelEfforts(model);
  if (efforts.length === 0) return null;

  const trimmedModelId = currentModelId?.trim();
  if (trimmedModelId) {
    const byResolved = efforts.find((e) => e.resolvedModelId === trimmedModelId);
    if (byResolved) return byResolved;
  }

  if (currentThinkingLevel && currentThinkingLevel !== 'off') {
    const byLevel = efforts.find((e) => e.level === currentThinkingLevel);
    if (byLevel) return byLevel;
  }

  return efforts.find((e) => e.level === 'medium') ?? efforts[0] ?? null;
}

export function resolveEffortForModelSwitch(
  model: HarnessModelDescriptor | undefined,
  desiredLevel: string | null | undefined,
): {
  modelId: string;
  thinkingLevel: ThinkingLevel;
  effort: HarnessModelEffortOption | null;
} {
  const baseId = model?.baseModelId ?? model?.id ?? 'default';
  const efforts = getModelEfforts(model);
  if (efforts.length === 0) {
    return {
      modelId: baseId,
      thinkingLevel: 'off',
      effort: null,
    };
  }

  const normalizedDesired = desiredLevel?.trim().toLowerCase();
  const chosen =
    (normalizedDesired && normalizedDesired !== 'off'
      ? efforts.find((e) => e.level === normalizedDesired)
      : undefined) ??
    efforts.find((e) => e.level === 'medium') ??
    efforts[0]!;

  return {
    modelId: chosen.resolvedModelId ?? baseId,
    thinkingLevel: chosen.level as ThinkingLevel,
    effort: chosen,
  };
}

export function resolveOutgoingModelPayload(
  model: HarnessModelDescriptor | undefined,
  currentModelId: string,
  currentThinkingLevel: ThinkingLevel,
): {
  modelId: string;
  thinkingLevel?: ThinkingLevel;
} {
  const efforts = getModelEfforts(model);
  if (efforts.length === 0) {
    return {
      modelId: model?.baseModelId ?? model?.id ?? currentModelId,
      thinkingLevel: 'off',
    };
  }

  const activeEffort = resolveActiveEffort(model, currentModelId, currentThinkingLevel);
  if (activeEffort?.resolvedModelId) {
    return {
      modelId: activeEffort.resolvedModelId,
    };
  }

  return {
    modelId: model?.baseModelId ?? model?.id ?? currentModelId,
    thinkingLevel: (activeEffort?.level ?? currentThinkingLevel) as ThinkingLevel,
  };
}
