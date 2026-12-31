import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  CrossEngineHandoffContext,
  HarnessId,
  Session,
} from '@tina/core';
import type { MemoryStore } from '../storage/memory-store.js';
import type { TranscriptStore } from '../storage/transcript-store.js';

const execFileAsync = promisify(execFile);

export interface BuildHandoffInput {
  session: Session;
  previousHarnessId: HarnessId;
  targetHarnessId: HarnessId;
  transcriptStore: TranscriptStore;
  memoryStore: MemoryStore;
  botSlug: string;
  projectRoot?: string | null;
  maxTurns?: number;
}

/**
 * Collects active JSONL turn history, Git worktree status/diff stat (gracefully
 * degraded for non-Git directories), and the 3-layer Markdown memory bundle to
 * enable lossless cross-engine handoff.
 */
export async function buildCrossEngineHandoffContext(
  input: BuildHandoffInput,
): Promise<CrossEngineHandoffContext> {
  const allTurns = await input.transcriptStore.readActiveTurns(input.session.id);
  const maxTurns = input.maxTurns ?? 20;
  const recentTurns =
    allTurns.length > maxTurns ? allTurns.slice(allTurns.length - maxTurns) : allTurns;

  const memory = await input.memoryStore.loadBundle({
    botSlug: input.botSlug,
    ...(input.session.projectId ? { projectId: input.session.projectId } : {}),
    ...(input.projectRoot ? { projectRoot: input.projectRoot } : {}),
  });

  const cwd = input.session.worktreePath ?? input.projectRoot ?? null;
  const gitSnapshot = cwd ? await collectGitSnapshot(cwd) : null;

  return {
    sessionId: input.session.id,
    previousHarnessId: input.previousHarnessId,
    targetHarnessId: input.targetHarnessId,
    worktreePath: input.session.worktreePath ?? input.projectRoot ?? null,
    branchName: gitSnapshot?.branch ?? input.session.branchName ?? null,
    gitStatusSummary: gitSnapshot?.statusShort ?? null,
    gitDiffStat: gitSnapshot?.diffStat ?? null,
    recentTurns,
    memory,
    generatedAt: new Date().toISOString(),
  };
}

async function collectGitSnapshot(cwd: string): Promise<{
  branch: string | null;
  statusShort: string | null;
  diffStat: string | null;
} | null> {
  try {
    const inside = await runGit(cwd, ['rev-parse', '--is-inside-work-tree']);
    if (inside.trim() !== 'true') {
      return null;
    }

    const [branchRaw, statusRaw, diffStatRaw] = await Promise.all([
      runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => ''),
      runGit(cwd, ['status', '--short']).catch(() => ''),
      runGit(cwd, ['diff', '--stat']).catch(() => ''),
    ]);

    return {
      branch: branchRaw.trim() || null,
      statusShort: statusRaw.trim() || null,
      diffStat: diffStatRaw.trim() || null,
    };
  } catch {
    return null;
  }
}

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    timeout: 3000,
    maxBuffer: 256 * 1024,
  });
  return stdout;
}
