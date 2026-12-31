/**
 * Three-layer Markdown memory hierarchy (runtime-agnostic path spec):
 * 1. Global:  <dataDir>/memory/global/MEMORY.md  (cross-project user preferences & redlines)
 * 2. Bot:     <dataDir>/memory/bots/<slug>/SOUL.md + MEMORY.md  (persona + accumulated lessons)
 * 3. Project: <projectRoot>/.tina/context.md     (or <dataDir>/memory/projects/<projectId>/context.md)
 */
export type MemoryLayer = 'global' | 'bot_soul' | 'bot_memory' | 'project';

export interface GlobalMemoryPaths {
  dir: string;
  memoryFile: string;
}

export interface BotMemoryPaths {
  dir: string;
  soulFile: string;
  memoryFile: string;
}

export interface ProjectMemoryPaths {
  dir: string;
  contextFile: string;
}

export interface MemoryInjectionBundle {
  globalMemory: string | null;
  botSoul: string | null;
  botMemory: string | null;
  projectContext: string | null;
}

export interface MemoryDistillRequest {
  sessionId: string;
  botSlug: string;
  projectId: string | null;
  trigger: 'turn_end' | 'item_done' | 'explicit_redline';
  excerpt: string;
}

function joinPosix(...segments: string[]): string {
  const cleaned = segments
    .filter((s) => s.length > 0)
    .map((s, idx) => {
      const normalized = s.replace(/\\/g, '/');
      if (idx === 0) {
        return normalized.replace(/\/+$/, '');
      }
      return normalized.replace(/^\/+|\/+$/g, '');
    });
  return cleaned.join('/');
}

export function resolveTinaDataDir(options?: {
  overrideDir?: string;
  homeDir?: string;
}): string {
  if (options?.overrideDir && options.overrideDir.trim().length > 0) {
    return options.overrideDir.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  }
  if (options?.homeDir && options.homeDir.trim().length > 0) {
    return joinPosix(options.homeDir.trim(), '.tina');
  }
  return '.tina';
}

export function resolveGlobalMemoryPaths(dataDir: string): GlobalMemoryPaths {
  const base = joinPosix(dataDir, 'memory', 'global');
  return {
    dir: base,
    memoryFile: joinPosix(base, 'MEMORY.md'),
  };
}

export function resolveBotMemoryPaths(
  botSlug: string,
  dataDir: string,
): BotMemoryPaths {
  const safeSlug = botSlug.replace(/[^a-zA-Z0-9_-]/g, '_');
  const base = joinPosix(dataDir, 'memory', 'bots', safeSlug);
  return {
    dir: base,
    soulFile: joinPosix(base, 'SOUL.md'),
    memoryFile: joinPosix(base, 'MEMORY.md'),
  };
}

export function resolveProjectMemoryPaths(
  projectId: string,
  options: { projectRoot?: string; dataDir?: string },
): ProjectMemoryPaths {
  if (options.projectRoot) {
    const dir = joinPosix(options.projectRoot, '.tina');
    return {
      dir,
      contextFile: joinPosix(dir, 'context.md'),
    };
  }
  const safeId = projectId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const baseDir = options.dataDir ?? '.tina';
  const dir = joinPosix(baseDir, 'memory', 'projects', safeId);
  return {
    dir,
    contextFile: joinPosix(dir, 'context.md'),
  };
}
