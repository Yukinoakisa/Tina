import type {
  Approval,
  Bot,
  Item,
  MemoryDistillationResult,
  MemoryDistillationWrite,
  Project,
  Session,
  TranscriptTurnSummary,
} from '@tina/core';
import type { MemoryStore } from '../storage/memory-store.js';

export interface DistillItemMemoryInput {
  item: Item;
  project: Project | null;
  approvals: Approval[];
  sessions: Array<{
    session: Session;
    bot: Bot | null;
    turns: TranscriptTurnSummary[];
  }>;
  memoryStore: MemoryStore;
  date?: string;
}

const INSIGHT_PREFIX_PATTERN =
  /^(?:[-*•]\s*)?(decision|conclusion|lesson|pitfall|gotcha|caveat|convention|redline|rule|root\s*cause|fix|takeaway|note|决策|结论|踩坑|教训|注意|规范|红线|根因|修复)\s*[:：]\s*(.+)$/i;

const MAX_DISTILLED_TEXT_LEN = 220;

function compactText(raw: string): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= MAX_DISTILLED_TEXT_LEN) {
    return cleaned;
  }
  return `${cleaned.slice(0, MAX_DISTILLED_TEXT_LEN - 3).trimEnd()}...`;
}

function resolveApprovalSelectionLabel(approval: Approval): string {
  const ids =
    approval.selectedOptionIds.length > 0
      ? approval.selectedOptionIds
      : approval.selectedOptionId
        ? [approval.selectedOptionId]
        : [];

  if (ids.length === 0) {
    return approval.status;
  }

  return ids
    .map((id) => approval.options.find((opt) => opt.id === id)?.label ?? id)
    .join(', ');
}

function extractInsightsFromText(content: string): string[] {
  const insights: string[] = [];
  const seen = new Set<string>();

  for (const rawLine of content.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const match = INSIGHT_PREFIX_PATTERN.exec(trimmed);
    if (!match) continue;
    const label = match[1]?.trim();
    const body = match[2]?.trim();
    if (!label || !body) continue;
    const formatted = compactText(`${label}: ${body}`);
    const key = formatted.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      insights.push(formatted);
    }
  }

  return insights;
}

/**
 * Lightweight, zero-LLM deterministic memory distiller executed on Item closure.
 * Extracts concise, durable entries from:
 * 1. Resolved `Needs you` approval decisions
 * 2. Explicit decision/pitfall/lesson lines across Item sessions
 * 3. Aggregated code change summaries (`diffSummary`)
 * 4. Concise completion fallback from Item summary or final assistant turn
 *
 * All writes flow through `MemoryStore.remember`, guaranteeing YYYY-MM-DD date
 * prefixes and case/whitespace-normalized deduplication.
 */
export async function distillItemMemory(
  input: DistillItemMemoryInput,
): Promise<MemoryDistillationResult> {
  const writes: MemoryDistillationWrite[] = [];
  const botBullets = new Map<string, string[]>();
  const projectBullets: string[] = [];

  const queueBotBullet = (botSlug: string | undefined | null, text: string): void => {
    if (!botSlug) return;
    const list = botBullets.get(botSlug) ?? [];
    list.push(compactText(text));
    botBullets.set(botSlug, list);
  };

  const queueProjectBullet = (text: string): void => {
    if (!input.project) return;
    projectBullets.push(compactText(text));
  };

  const botById = new Map<string, Bot>();
  for (const s of input.sessions) {
    if (s.bot) {
      botById.set(s.bot.id, s.bot);
    }
  }

  // 1. Resolved `Needs you` decisions
  const resolvedApprovals = input.approvals.filter((a) => a.status === 'resolved');
  for (const approval of resolvedApprovals) {
    const chosen = resolveApprovalSelectionLabel(approval);
    const notePart = approval.userNote?.trim() ? ` (${approval.userNote.trim()})` : '';
    const entryText = `Decision [${input.item.title}]: ${approval.title} -> ${chosen}${notePart}`;

    const approvalBot = botById.get(approval.botId);
    queueBotBullet(approvalBot?.slug ?? 'tina', entryText);
    queueProjectBullet(entryText);
  }

  // 2. Key decisions, pitfalls, lessons & diff summaries across Item sessions
  const touchedFiles = new Map<string, { additions: number; deletions: number }>();
  let fallbackOutcomeText: string | null = null;

  for (const entry of input.sessions) {
    const botSlug = entry.bot?.slug ?? 'tina';
    let sessionInsightCount = 0;

    for (const turn of entry.turns) {
      const insights = extractInsightsFromText(turn.content);
      for (const insight of insights) {
        const tagged = `[${input.item.title}] ${insight}`;
        queueBotBullet(botSlug, tagged);
        queueProjectBullet(tagged);
        sessionInsightCount += 1;
      }

      if (turn.diffSummary && turn.diffSummary.filesChanged > 0) {
        for (const f of turn.diffSummary.files) {
          const normalized = f.path.replace(/\\/g, '/');
          if (normalized === '.tina/context.md' || normalized.startsWith('.tina/')) {
            continue;
          }
          const prev = touchedFiles.get(f.path);
          if (!prev || f.additions + f.deletions > prev.additions + prev.deletions) {
            touchedFiles.set(f.path, { additions: f.additions, deletions: f.deletions });
          }
        }
      }

      if (turn.role === 'assistant' && turn.content.trim().length > 0) {
        const firstNonEmptyLine =
          turn.content
            .split('\n')
            .map((l) => l.trim())
            .find((l) => l.length > 0 && !l.startsWith('```')) ?? '';
        if (firstNonEmptyLine) {
          fallbackOutcomeText = firstNonEmptyLine;
        }
      }
    }

    // If a specialist session completed work without explicit markers, capture its concise result.
    if (sessionInsightCount === 0 && entry.turns.length > 0 && entry.bot && !entry.bot.isSystem) {
      const lastAssistant = [...entry.turns]
        .reverse()
        .find((t) => t.role === 'assistant' && t.content.trim().length > 0);
      if (lastAssistant) {
        const summaryLine =
          lastAssistant.content
            .split('\n')
            .map((l) => l.trim())
            .find((l) => l.length > 0 && !l.startsWith('```')) ?? lastAssistant.content.trim();
        queueBotBullet(botSlug, `Completed [${input.item.title}]: ${summaryLine}`);
      }
    }
  }

  // 3. Aggregated code change summary
  if (touchedFiles.size > 0) {
    const fileNames = Array.from(touchedFiles.keys());
    let totalAdd = 0;
    let totalDel = 0;
    for (const stats of touchedFiles.values()) {
      totalAdd += stats.additions;
      totalDel += stats.deletions;
    }
    const previewFiles =
      fileNames.length <= 4
        ? fileNames.join(', ')
        : `${fileNames.slice(0, 4).join(', ')} (+${fileNames.length - 4} more)`;
    const diffBullet = `Changes [${input.item.title}]: ${fileNames.length} ${
      fileNames.length === 1 ? 'file' : 'files'
    } (${previewFiles}, +${totalAdd} -${totalDel})`;

    queueProjectBullet(diffBullet);
    if (botBullets.size === 0) {
      const primarySlug = input.sessions[0]?.bot?.slug ?? 'tina';
      queueBotBullet(primarySlug, diffBullet);
    }
  }

  // 4. Fallback summary when no explicit approvals, insights, or diffs were captured
  if (botBullets.size === 0 && projectBullets.length === 0) {
    const fallbackBody = input.item.summary?.trim() || fallbackOutcomeText || 'Marked completed';
    const fallbackBullet = `Completed [${input.item.title}]: ${fallbackBody}`;
    queueBotBullet(input.sessions[0]?.bot?.slug ?? 'tina', fallbackBullet);
    queueProjectBullet(fallbackBullet);
  }

  // Persist deduplicated bullets to Bot MEMORY.md layers
  for (const [botSlug, bullets] of botBullets) {
    for (const text of bullets) {
      const res = await input.memoryStore.remember({
        layer: 'bot_memory',
        botSlug,
        text,
        date: input.date,
      });
      writes.push({
        layer: 'bot_memory',
        targetPath: res.path,
        botSlug,
        entry: res.entry,
        added: res.added,
      });
    }
  }

  // Persist deduplicated bullets to Project context.md layer
  if (input.project) {
    for (const text of projectBullets) {
      const res = await input.memoryStore.remember({
        layer: 'project',
        projectId: input.project.id,
        projectRoot: input.project.rootPath,
        text,
        date: input.date,
      });
      writes.push({
        layer: 'project',
        targetPath: res.path,
        projectId: input.project.id,
        entry: res.entry,
        added: res.added,
      });
    }
  }

  const addedCount = writes.filter((w) => w.added).length;
  return {
    itemId: input.item.id,
    writes,
    addedCount,
    skippedDuplicateCount: writes.length - addedCount,
  };
}
