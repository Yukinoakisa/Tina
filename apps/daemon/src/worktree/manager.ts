import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  TinaError,
  type WorktreeCleanupResult,
  type WorktreeInfo,
  type WorktreeStatusSummary,
} from '@tina/core';
import { readPreviewDiff } from '../services/preview.js';

const execFileAsync = promisify(execFile);

export interface CreateWorktreeInput {
  repoPath: string;
  itemId?: string | null;
  sessionId?: string | null;
  workerId?: string | null;
  slug?: string;
  baseRef?: string;
}

export interface CleanupWorktreeInput {
  worktreePath: string;
  repoPath?: string | null;
  branchName?: string | null;
  baseRef?: string | null;
  /** Default true: safely delete branch (`git branch -d`) if already merged into baseRef. */
  deleteBranchIfMerged?: boolean;
  /** Default false: NEVER delete an unmerged branch unless explicitly forced. */
  forceDeleteBranch?: boolean;
  /** Default true: allow removing dirty worktree directory on cleanup (branch remains protected). */
  forceRemoveDirty?: boolean;
}

export interface ParsedGitWorktreeEntry {
  worktreePath: string;
  headSha: string | null;
  branchName: string | null;
  bare: boolean;
}

/**
 * Normalizes a free-form slug into a Git-branch-safe, filesystem-safe token.
 */
export function sanitizeWorktreeSlug(raw?: string | null): string {
  const cleaned = (raw ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return cleaned || 'work';
}

function sanitizeRefSegment(raw: string): string {
  const cleaned = raw
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'item';
}

/**
 * Real Git Worktree manager providing isolated working trees and branches
 * (`tina/<itemId>-<slug>`) for parallel Bot/Worker executions.
 */
export class WorktreeManager {
  constructor(private readonly worktreesDir: string) {}

  get rootDir(): string {
    return path.resolve(this.worktreesDir);
  }

  /**
   * Returns true if `candidatePath` resides inside Tina's managed worktrees directory.
   * Resolves symlinks (such as macOS /var -> /private/var) on both sides.
   */
  isManagedWorktreePath(candidatePath: string): boolean {
    const root = resolveCanonicalPathSync(this.rootDir);
    const resolved = resolveCanonicalPathSync(candidatePath);
    const rel = path.relative(root, resolved);
    return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
  }

  /**
   * Creates an isolated Git worktree and branch (`tina/<itemId>-<slug>`),
   * automatically resolving branch and directory name collisions.
   */
  async createWorktree(input: CreateWorktreeInput): Promise<WorktreeInfo> {
    if (!input.repoPath || input.repoPath.includes('\0')) {
      throw new TinaError('VALIDATION_ERROR', 'repoPath is required to create a worktree');
    }

    const repoRoot = await resolveGitTopLevel(path.resolve(input.repoPath));
    if (!repoRoot) {
      throw new TinaError(
        'VALIDATION_ERROR',
        `Target path is not a Git repository: ${input.repoPath}`,
      );
    }

    const baseRef = await resolveBaseRef(repoRoot, input.baseRef);
    const baseSlug = sanitizeWorktreeSlug(input.slug);
    const itemSegment = input.itemId
      ? sanitizeRefSegment(input.itemId)
      : input.sessionId
        ? sanitizeRefSegment(input.sessionId)
        : 'session';

    const repoHash = crypto
      .createHash('sha1')
      .update(repoRoot)
      .digest('hex')
      .slice(0, 8);
    const repoBucket = `${sanitizeWorktreeSlug(path.basename(repoRoot))}-${repoHash}`;
    const bucketDir = path.join(this.rootDir, repoBucket);
    await fs.mkdir(bucketDir, { recursive: true });

    let suffix = 1;
    let finalSlug = baseSlug;
    let branchName = `tina/${itemSegment}-${finalSlug}`;
    let worktreePath = path.join(bucketDir, `${itemSegment}-${finalSlug}`);

    while (
      (await gitBranchExists(repoRoot, branchName)) ||
      (await pathExists(worktreePath))
    ) {
      suffix += 1;
      finalSlug = `${baseSlug}-${suffix}`;
      branchName = `tina/${itemSegment}-${finalSlug}`;
      worktreePath = path.join(bucketDir, `${itemSegment}-${finalSlug}`);
      if (suffix > 200) {
        throw new TinaError(
          'INTERNAL_ERROR',
          `Unable to allocate unique worktree branch for ${itemSegment}-${baseSlug}`,
        );
      }
    }

    try {
      await runGit(['worktree', 'add', '-b', branchName, worktreePath, baseRef], repoRoot);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new TinaError('INTERNAL_ERROR', `Failed to create git worktree: ${msg}`);
    }

    const canonicalWorktreePath = await fs.realpath(worktreePath).catch(() => worktreePath);
    const headSha = (await runGitSafe(['rev-parse', 'HEAD'], canonicalWorktreePath))?.trim() ?? null;

    return {
      worktreePath: canonicalWorktreePath,
      branchName,
      repoPath: repoRoot,
      baseRef,
      headSha,
      itemId: input.itemId ?? null,
      sessionId: input.sessionId ?? null,
      workerId: input.workerId ?? null,
      slug: finalSlug,
      exists: true,
      createdAt: new Date().toISOString(),
    };
  }

  /**
   * Lists linked Git worktrees registered in a repository via `git worktree list --porcelain`.
   */
  async listGitWorktrees(repoPath: string): Promise<ParsedGitWorktreeEntry[]> {
    const repoRoot = await resolveGitTopLevel(path.resolve(repoPath));
    if (!repoRoot) return [];

    const raw = await runGitSafe(['worktree', 'list', '--porcelain'], repoRoot);
    if (!raw) return [];

    return parseGitWorktreePorcelain(raw);
  }

  /**
   * Inspects working tree status, diff stats, and branch merge status for a worktree.
   */
  async getWorktreeStatus(input: {
    worktreePath: string;
    repoPath?: string | null;
    baseRef?: string | null;
  }): Promise<WorktreeStatusSummary> {
    const resolvedPath = path.resolve(input.worktreePath);
    const exists = await pathExists(resolvedPath);
    if (!exists) {
      return {
        worktreePath: resolvedPath,
        repoPath: input.repoPath ? path.resolve(input.repoPath) : null,
        branchName: null,
        baseRef: input.baseRef ?? null,
        headSha: null,
        exists: false,
        isClean: true,
        isBranchMerged: false,
        stagedCount: 0,
        unstagedCount: 0,
        untrackedCount: 0,
        filesChanged: 0,
        additions: 0,
        deletions: 0,
      };
    }

    const branchRaw = await runGitSafe(['rev-parse', '--abbrev-ref', 'HEAD'], resolvedPath);
    const branchName = branchRaw?.trim() || null;
    const headSha = (await runGitSafe(['rev-parse', 'HEAD'], resolvedPath))?.trim() || null;
    const repoPath =
      (input.repoPath ? await resolveGitTopLevel(path.resolve(input.repoPath)) : null) ??
      (await resolveMainRepoFromWorktree(resolvedPath));

    const porcelain = (await runGitSafe(['status', '--porcelain=v1'], resolvedPath)) ?? '';
    let stagedCount = 0;
    let unstagedCount = 0;
    let untrackedCount = 0;

    for (const line of porcelain.split('\n')) {
      if (!line || line.length < 2) continue;
      const x = line[0];
      const y = line[1];
      if (x === '?' && y === '?') {
        untrackedCount += 1;
      } else {
        if (x && x !== ' ') stagedCount += 1;
        if (y && y !== ' ') unstagedCount += 1;
      }
    }

    const diff = await readPreviewDiff({ worktreePath: resolvedPath });
    const effectiveBaseRef =
      repoPath ? await resolveComparisonBaseRef(repoPath, input.baseRef, branchName) : input.baseRef ?? null;

    const isBranchMerged =
      repoPath && branchName && effectiveBaseRef && branchName !== 'HEAD'
        ? await checkBranchMergedIntoRef(repoPath, branchName, effectiveBaseRef)
        : false;

    return {
      worktreePath: resolvedPath,
      repoPath,
      branchName,
      baseRef: effectiveBaseRef,
      headSha,
      exists: true,
      isClean: stagedCount === 0 && unstagedCount === 0 && untrackedCount === 0,
      isBranchMerged,
      stagedCount,
      unstagedCount,
      untrackedCount,
      filesChanged: diff.filesChanged,
      additions: diff.additions,
      deletions: diff.deletions,
    };
  }

  /**
   * Safely removes a linked Git worktree directory and runs `git worktree prune`.
   *
   * Safety invariant:
   * - Unmerged branches are PRESERVED by default so user/worker code is never lost.
   * - Merged branches are cleaned up when `deleteBranchIfMerged !== false`.
   * - Unmerged branches are only deleted if `forceDeleteBranch === true`.
   */
  async cleanupWorktree(input: CleanupWorktreeInput): Promise<WorktreeCleanupResult> {
    if (!input.worktreePath || input.worktreePath.includes('\0')) {
      throw new TinaError('VALIDATION_ERROR', 'worktreePath is required for cleanup');
    }

    const resolvedWorktree = path.resolve(input.worktreePath);
    const exists = await pathExists(resolvedWorktree);

    let repoPath = input.repoPath ? await resolveGitTopLevel(path.resolve(input.repoPath)) : null;
    let branchName = input.branchName ?? null;

    if (exists) {
      if (!repoPath) {
        repoPath = await resolveMainRepoFromWorktree(resolvedWorktree);
      }
      if (!branchName) {
        const detected = (await runGitSafe(['rev-parse', '--abbrev-ref', 'HEAD'], resolvedWorktree))?.trim();
        if (detected && detected !== 'HEAD') {
          branchName = detected;
        }
      }
    }

    // Refuse to delete the main repository root itself.
    if (repoPath) {
      const canonicalRepo = await fs.realpath(repoPath).catch(() => repoPath!);
      const canonicalTarget = await fs.realpath(resolvedWorktree).catch(() => resolvedWorktree);
      if (canonicalRepo === canonicalTarget) {
        throw new TinaError(
          'FORBIDDEN',
          `Refusing to remove primary repository root as a worktree: ${resolvedWorktree}`,
        );
      }
    }

    const forceRemoveDirty = input.forceRemoveDirty ?? true;
    let removedWorktree = false;

    if (exists && repoPath) {
      try {
        await runGit(['worktree', 'remove', resolvedWorktree], repoPath);
        removedWorktree = true;
      } catch (err) {
        if (!forceRemoveDirty) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new TinaError(
            'CONFLICT',
            `Worktree has uncommitted changes and forceRemoveDirty is false: ${msg}`,
          );
        }
        try {
          await runGit(['worktree', 'remove', '--force', resolvedWorktree], repoPath);
          removedWorktree = true;
        } catch {
          await fs.rm(resolvedWorktree, { recursive: true, force: true });
          removedWorktree = !(await pathExists(resolvedWorktree));
        }
      }
    } else if (exists && this.isManagedWorktreePath(resolvedWorktree)) {
      await fs.rm(resolvedWorktree, { recursive: true, force: true });
      removedWorktree = !(await pathExists(resolvedWorktree));
    }

    let pruned = false;
    if (repoPath) {
      const pruneRes = await runGitSafe(['worktree', 'prune'], repoPath);
      pruned = pruneRes !== null;
    }

    let branchMerged = false;
    let branchDeleted = false;
    let branchPreservedReason: string | null = null;

    if (repoPath && branchName && (await gitBranchExists(repoPath, branchName))) {
      const currentRepoBranch = (
        await runGitSafe(['rev-parse', '--abbrev-ref', 'HEAD'], repoPath)
      )?.trim();

      if (currentRepoBranch === branchName) {
        branchPreservedReason = 'Branch is currently checked out in the primary repository';
      } else {
        const compareRef = await resolveComparisonBaseRef(repoPath, input.baseRef, branchName);
        branchMerged = compareRef
          ? await checkBranchMergedIntoRef(repoPath, branchName, compareRef)
          : false;

        const deleteIfMerged = input.deleteBranchIfMerged ?? true;
        const forceDeleteBranch = input.forceDeleteBranch ?? false;

        if (branchMerged && deleteIfMerged) {
          const del = await runGitSafe(['branch', '-d', branchName], repoPath);
          if (del !== null) {
            branchDeleted = true;
          } else {
            branchPreservedReason = 'Git refused safe branch deletion';
          }
        } else if (!branchMerged && forceDeleteBranch) {
          const del = await runGitSafe(['branch', '-D', branchName], repoPath);
          if (del !== null) {
            branchDeleted = true;
          } else {
            branchPreservedReason = 'Failed to force-delete branch';
          }
        } else if (!branchMerged) {
          branchPreservedReason = `Unmerged branch preserved (relative to ${compareRef ?? 'base'})`;
        } else {
          branchPreservedReason = 'Merged branch preserved by policy (deleteBranchIfMerged=false)';
        }
      }
    }

    return {
      worktreePath: resolvedWorktree,
      branchName,
      removedWorktree,
      pruned,
      branchMerged,
      branchDeleted,
      branchPreservedReason,
    };
  }
}

export function parseGitWorktreePorcelain(raw: string): ParsedGitWorktreeEntry[] {
  const entries: ParsedGitWorktreeEntry[] = [];
  const blocks = raw
    .split(/\n\s*\n/)
    .map((b) => b.trim())
    .filter(Boolean);

  for (const block of blocks) {
    let worktreePath = '';
    let headSha: string | null = null;
    let branchName: string | null = null;
    let bare = false;

    for (const line of block.split('\n')) {
      if (line.startsWith('worktree ')) {
        worktreePath = line.slice('worktree '.length).trim();
      } else if (line.startsWith('HEAD ')) {
        headSha = line.slice('HEAD '.length).trim();
      } else if (line.startsWith('branch ')) {
        const ref = line.slice('branch '.length).trim();
        branchName = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
      } else if (line === 'bare') {
        bare = true;
      }
    }

    if (worktreePath) {
      entries.push({ worktreePath, headSha, branchName, bare });
    }
  }

  return entries;
}

async function resolveGitTopLevel(cwd: string): Promise<string | null> {
  const out = await runGitSafe(['rev-parse', '--show-toplevel'], cwd);
  if (!out) return null;
  const trimmed = out.trim();
  return fs.realpath(trimmed).catch(() => trimmed);
}

async function resolveMainRepoFromWorktree(worktreePath: string): Promise<string | null> {
  const commonDir = (await runGitSafe(['rev-parse', '--git-common-dir'], worktreePath))?.trim();
  if (!commonDir) return null;
  const absCommon = path.isAbsolute(commonDir)
    ? commonDir
    : path.resolve(worktreePath, commonDir);
  if (path.basename(absCommon) === '.git') {
    const parent = path.dirname(absCommon);
    return fs.realpath(parent).catch(() => parent);
  }
  return resolveGitTopLevel(worktreePath);
}

async function resolveBaseRef(repoRoot: string, requestedBaseRef?: string): Promise<string> {
  if (requestedBaseRef?.trim()) {
    const ok = await runGitSafe(['rev-parse', '--verify', requestedBaseRef.trim()], repoRoot);
    if (!ok) {
      throw new TinaError(
        'VALIDATION_ERROR',
        `Base ref "${requestedBaseRef}" does not exist in ${repoRoot}`,
      );
    }
    return requestedBaseRef.trim();
  }

  const headBranch = (await runGitSafe(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot))?.trim();
  if (headBranch && headBranch !== 'HEAD') {
    return headBranch;
  }

  const headExists = await runGitSafe(['rev-parse', '--verify', 'HEAD'], repoRoot);
  if (!headExists) {
    throw new TinaError(
      'VALIDATION_ERROR',
      `Repository at ${repoRoot} has no commits yet; cannot create a worktree`,
    );
  }
  return 'HEAD';
}

async function resolveComparisonBaseRef(
  repoRoot: string,
  preferredBaseRef?: string | null,
  excludeBranch?: string | null,
): Promise<string | null> {
  const candidates = [
    preferredBaseRef?.trim(),
    (await runGitSafe(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot))?.trim(),
    'main',
    'master',
    'HEAD',
  ].filter((c): c is string => Boolean(c && c !== excludeBranch));

  for (const candidate of candidates) {
    const exists = await runGitSafe(['rev-parse', '--verify', candidate], repoRoot);
    if (exists) return candidate;
  }
  return null;
}

async function gitBranchExists(repoRoot: string, branchName: string): Promise<boolean> {
  const res = await runGitSafe(
    ['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`],
    repoRoot,
  );
  return res !== null;
}

async function checkBranchMergedIntoRef(
  repoRoot: string,
  branchName: string,
  baseRef: string,
): Promise<boolean> {
  const res = await runGitSafe(['merge-base', '--is-ancestor', branchName, baseRef], repoRoot);
  return res !== null;
}

function resolveCanonicalPathSync(target: string): string {
  const abs = path.resolve(target);
  try {
    return fsSync.realpathSync(abs);
  } catch {
    const parent = path.dirname(abs);
    if (parent === abs) return abs;
    return path.join(resolveCanonicalPathSync(parent), path.basename(abs));
  }
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function runGit(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    timeout: 15_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  return stdout;
}

async function runGitSafe(args: string[], cwd: string): Promise<string | null> {
  try {
    return await runGit(args, cwd);
  } catch {
    return null;
  }
}
