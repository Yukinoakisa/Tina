import fs from 'node:fs/promises';
import path from 'node:path';
import {
  resolveBotMemoryPaths,
  resolveGlobalMemoryPaths,
  resolveProjectMemoryPaths,
  TINA_SYSTEM_BOT_SLUG,
  TinaError,
  type MemoryInjectionBundle,
  type MemoryLayer,
} from '@tina/core';

export interface MemoryTargetOptions {
  botSlug?: string;
  projectId?: string;
  projectRoot?: string;
}

/**
 * Three-layer Markdown memory engine:
 * - Global:  <dataDir>/memory/global/MEMORY.md
 * - Bot:     <dataDir>/memory/bots/<slug>/SOUL.md & MEMORY.md
 * - Project: <projectRoot>/.tina/context.md (or <dataDir>/memory/projects/<id>/context.md)
 */
export class MemoryStore {
  constructor(private readonly dataDir: string) {}

  resolveLayerPath(layer: MemoryLayer, opts?: MemoryTargetOptions): string {
    switch (layer) {
      case 'global':
        return resolveGlobalMemoryPaths(this.dataDir).memoryFile;
      case 'bot_soul': {
        const slug = opts?.botSlug ?? TINA_SYSTEM_BOT_SLUG;
        return resolveBotMemoryPaths(slug, this.dataDir).soulFile;
      }
      case 'bot_memory': {
        const slug = opts?.botSlug ?? TINA_SYSTEM_BOT_SLUG;
        return resolveBotMemoryPaths(slug, this.dataDir).memoryFile;
      }
      case 'project': {
        if (!opts?.projectId && !opts?.projectRoot) {
          throw new TinaError(
            'VALIDATION_ERROR',
            'Project memory requires either projectId or projectRoot',
          );
        }
        return resolveProjectMemoryPaths(opts.projectId ?? 'default', {
          projectRoot: opts.projectRoot,
          dataDir: this.dataDir,
        }).contextFile;
      }
    }
  }

  async read(
    layer: MemoryLayer,
    opts?: MemoryTargetOptions,
  ): Promise<{ path: string; content: string; exists: boolean }> {
    const filePath = this.resolveLayerPath(layer, opts);
    try {
      const content = await fs.readFile(filePath, 'utf8');
      return { path: filePath, content, exists: true };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { path: filePath, content: '', exists: false };
      }
      throw err;
    }
  }

  async write(
    layer: MemoryLayer,
    content: string,
    opts?: MemoryTargetOptions,
  ): Promise<{ path: string; bytesWritten: number }> {
    const filePath = this.resolveLayerPath(layer, opts);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const normalized = content.endsWith('\n') || content.length === 0 ? content : `${content}\n`;
    await fs.writeFile(filePath, normalized, 'utf8');
    return {
      path: filePath,
      bytesWritten: Buffer.byteLength(normalized, 'utf8'),
    };
  }

  async loadBundle(opts?: MemoryTargetOptions): Promise<MemoryInjectionBundle> {
    const botSlug = opts?.botSlug ?? TINA_SYSTEM_BOT_SLUG;
    const [globalRes, soulRes, botMemRes, projectRes] = await Promise.all([
      this.read('global'),
      this.read('bot_soul', { botSlug }),
      this.read('bot_memory', { botSlug }),
      opts?.projectId || opts?.projectRoot
        ? this.read('project', opts)
        : Promise.resolve({ path: '', content: '', exists: false }),
    ]);

    return {
      globalMemory: globalRes.exists && globalRes.content.trim() ? globalRes.content.trim() : null,
      botSoul: soulRes.exists && soulRes.content.trim() ? soulRes.content.trim() : null,
      botMemory: botMemRes.exists && botMemRes.content.trim() ? botMemRes.content.trim() : null,
      projectContext:
        projectRes.exists && projectRes.content.trim() ? projectRes.content.trim() : null,
    };
  }

  async assembleContext(opts?: MemoryTargetOptions): Promise<{
    context: string;
    layers: MemoryInjectionBundle;
  }> {
    const layers = await this.loadBundle(opts);
    const sections: string[] = [];

    if (layers.globalMemory) {
      sections.push(`# Global Memory\n\n${layers.globalMemory}`);
    }
    if (layers.botSoul) {
      sections.push(`# Bot Soul\n\n${layers.botSoul}`);
    }
    if (layers.botMemory) {
      sections.push(`# Bot Memory\n\n${layers.botMemory}`);
    }
    if (layers.projectContext) {
      sections.push(`# Project Context\n\n${layers.projectContext}`);
    }

    return {
      context: sections.join('\n\n---\n\n'),
      layers,
    };
  }

  /**
   * One-click remember / redline writer with automatic YYYY-MM-DD date prefix
   * and idempotent case/whitespace-normalized deduplication.
   */
  async remember(input: {
    layer: Exclude<MemoryLayer, 'bot_soul'>;
    text: string;
    botSlug?: string;
    projectId?: string;
    projectRoot?: string;
    date?: string;
  }): Promise<{ added: boolean; path: string; entry: string }> {
    const cleaned = input.text.replace(/\s+/g, ' ').trim();
    if (!cleaned) {
      throw new TinaError('VALIDATION_ERROR', 'Memory text cannot be empty');
    }

    const existing = await this.read(input.layer, input);
    const lines = existing.content
      .split('\n')
      .map((l) => l.trimEnd())
      .filter((l) => l.length > 0);

    const normalizedTarget = normalizeBulletBody(cleaned);
    for (const line of lines) {
      if (normalizeBulletBody(line) === normalizedTarget) {
        return {
          added: false,
          path: existing.path,
          entry: line,
        };
      }
    }

    const datePrefix = input.date ?? new Date().toISOString().slice(0, 10);
    const entry = `- [${datePrefix}] ${cleaned}`;
    const nextContent =
      lines.length > 0 ? `${lines.join('\n')}\n${entry}\n` : `${entry}\n`;

    await this.write(input.layer, nextContent, input);
    return {
      added: true,
      path: existing.path,
      entry,
    };
  }

  /**
   * Removes matching memory entries (case-insensitive substring match against
   * bullet lines) from the selected layer.
   */
  async forget(input: {
    layer: Exclude<MemoryLayer, 'bot_soul'>;
    query: string;
    botSlug?: string;
    projectId?: string;
    projectRoot?: string;
  }): Promise<{ removedCount: number; path: string }> {
    const needle = input.query.trim().toLowerCase();
    if (!needle) {
      throw new TinaError('VALIDATION_ERROR', 'Forget query cannot be empty');
    }

    const existing = await this.read(input.layer, input);
    if (!existing.exists) {
      return { removedCount: 0, path: existing.path };
    }

    const originalLines = existing.content.split('\n');
    const kept: string[] = [];
    let removedCount = 0;

    for (const line of originalLines) {
      const trimmed = line.trim();
      if (trimmed.length > 0 && trimmed.toLowerCase().includes(needle)) {
        removedCount += 1;
        continue;
      }
      kept.push(line);
    }

    if (removedCount > 0) {
      const compacted = kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
      await this.write(input.layer, compacted.length > 0 ? `${compacted}\n` : '', input);
    }

    return {
      removedCount,
      path: existing.path,
    };
  }
}

function normalizeBulletBody(line: string): string {
  return line
    .replace(/^\s*[-*]\s*/, '')
    .replace(/^\[\d{4}-\d{2}-\d{2}\]\s*/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}
