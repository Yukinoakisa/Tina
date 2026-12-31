import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  TinaError,
  type PreviewDiffFileEntry,
  type PreviewDiffResult,
  type PreviewFileResult,
  type TurnDiffSummary,
} from '@tina/core';

const execFileAsync = promisify(execFile);

const DEFAULT_MAX_PREVIEW_BYTES = 512 * 1024;
const HARD_MAX_PREVIEW_BYTES = 4 * 1024 * 1024;

const EXT_INFO: Record<string, { mimeType: string; language: string | null; isBinary?: boolean }> = {
  '.ts': { mimeType: 'text/typescript', language: 'typescript' },
  '.tsx': { mimeType: 'text/tsx', language: 'tsx' },
  '.js': { mimeType: 'text/javascript', language: 'javascript' },
  '.jsx': { mimeType: 'text/jsx', language: 'jsx' },
  '.mjs': { mimeType: 'text/javascript', language: 'javascript' },
  '.cjs': { mimeType: 'text/javascript', language: 'javascript' },
  '.json': { mimeType: 'application/json', language: 'json' },
  '.md': { mimeType: 'text/markdown', language: 'markdown' },
  '.mdx': { mimeType: 'text/markdown', language: 'markdown' },
  '.css': { mimeType: 'text/css', language: 'css' },
  '.html': { mimeType: 'text/html', language: 'html' },
  '.htm': { mimeType: 'text/html', language: 'html' },
  '.yml': { mimeType: 'text/yaml', language: 'yaml' },
  '.yaml': { mimeType: 'text/yaml', language: 'yaml' },
  '.sh': { mimeType: 'text/x-shellscript', language: 'bash' },
  '.py': { mimeType: 'text/x-python', language: 'python' },
  '.go': { mimeType: 'text/x-go', language: 'go' },
  '.rs': { mimeType: 'text/x-rust', language: 'rust' },
  '.sql': { mimeType: 'text/x-sql', language: 'sql' },
  '.toml': { mimeType: 'text/plain', language: 'toml' },
  '.txt': { mimeType: 'text/plain', language: 'text' },
  '.svg': { mimeType: 'image/svg+xml', language: 'xml', isBinary: false },
  '.png': { mimeType: 'image/png', language: null, isBinary: true },
  '.jpg': { mimeType: 'image/jpeg', language: null, isBinary: true },
  '.jpeg': { mimeType: 'image/jpeg', language: null, isBinary: true },
  '.gif': { mimeType: 'image/gif', language: null, isBinary: true },
  '.webp': { mimeType: 'image/webp', language: null, isBinary: true },
};

function isPathInside(targetPath: string, rootPath: string): boolean {
  const rel = path.relative(rootPath, targetPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Resolves symlinks for an existing path, or resolves the deepest existing
 * ancestor and rejoins remaining segments so non-existent targets still
 * normalize macOS `/var` -> `/private/var` and `/tmp` -> `/private/tmp`.
 */
export async function resolveRealPathSafe(targetPath: string): Promise<string> {
  const resolved = path.resolve(targetPath);
  try {
    return await fs.realpath(resolved);
  } catch {
    const suffix: string[] = [];
    let current = resolved;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      suffix.unshift(path.basename(current));
      current = parent;
      try {
        const realParent = await fs.realpath(current);
        return path.join(realParent, ...suffix);
      } catch {
        // Keep walking up until an existing ancestor is found.
      }
    }
  }
}

function getDefaultForbiddenRoots(): string[] {
  const home = os.homedir();
  const roots = [
    path.join(home, '.ssh'),
    path.join(home, '.gnupg'),
    path.join(home, '.aws'),
    path.join(home, '.kube'),
    path.join(home, '.tina', 'state'),
    path.join(home, '.tina', 'run'),
    path.join(home, '.tina', 'transcripts'),
    path.join(home, '.tina', 'memory'),
  ];
  if (process.platform !== 'win32') {
    roots.push('/etc', '/private/etc', '/proc', '/sys');
  }
  return roots;
}

export interface PreviewAccessPolicy {
  allowedRoots?: string[];
  allowedFiles?: string[];
  forbiddenRoots?: string[];
  forbiddenDirectDirs?: string[];
}

/**
 * Safe read-only file reader for the Preview Split Pane.
 * Enforces strict server-side directory/file whitelists, symlink realpath
 * confinement, sensitive-path denylists, regular-file checks, and size caps.
 */
export async function readPreviewFile(input: {
  path: string;
  baseDir?: string;
  maxBytes?: number;
  policy?: PreviewAccessPolicy;
}): Promise<PreviewFileResult> {
  if (!input.path || input.path.includes('\0')) {
    throw new TinaError('VALIDATION_ERROR', 'Invalid file path for preview');
  }

  const maxBytes = Math.min(
    Math.max(1024, input.maxBytes ?? DEFAULT_MAX_PREVIEW_BYTES),
    HARD_MAX_PREVIEW_BYTES,
  );

  const isAbsoluteInput = path.isAbsolute(input.path);
  let resolvedPath: string;
  let resolvedBase: string | null = null;
  if (input.baseDir) {
    if (input.baseDir.includes('\0')) {
      throw new TinaError('VALIDATION_ERROR', 'Invalid baseDir for preview');
    }
    resolvedBase = path.resolve(input.baseDir);
    resolvedPath = isAbsoluteInput
      ? path.resolve(input.path)
      : path.resolve(resolvedBase, input.path);
  } else if (!isAbsoluteInput) {
    throw new TinaError(
      'VALIDATION_ERROR',
      `Relative preview path requires a valid session or project baseDir: ${input.path}`,
    );
  } else {
    resolvedPath = path.resolve(input.path);
  }

  const realTarget = await resolveRealPathSafe(resolvedPath);

  // Enforce local baseDir confinement using real paths (resolving macOS /tmp <-> /private/tmp
  // symlinks before checking containment). For absolute paths backed by a server-side policy
  // (e.g. cross-project / worktree `file://` links), delegate authorization to the unified
  // policy whitelist + forbiddenRoots below so a local session baseDir does not falsely block
  // valid deliverables in another registered project or worktree.
  const shouldEnforceBaseDir = Boolean(resolvedBase) && (!isAbsoluteInput || !input.policy);
  if (shouldEnforceBaseDir && resolvedBase) {
    const realBase = await resolveRealPathSafe(resolvedBase);
    if (!isPathInside(realTarget, realBase)) {
      throw new TinaError(
        'FORBIDDEN',
        `Preview path escapes allowed directory: ${input.path}`,
      );
    }
  }

  const forbiddenRoots = [
    ...getDefaultForbiddenRoots(),
    ...(input.policy?.forbiddenRoots ?? []),
  ];
  for (const forbidden of forbiddenRoots) {
    const realForbidden = await resolveRealPathSafe(forbidden);
    if (isPathInside(realTarget, realForbidden)) {
      throw new TinaError(
        'FORBIDDEN',
        `Preview access to sensitive path is forbidden: ${input.path}`,
      );
    }
  }

  const forbiddenDirectDirs = [
    path.join(os.homedir(), '.tina'),
    ...(input.policy?.forbiddenDirectDirs ?? []),
  ];
  for (const dir of forbiddenDirectDirs) {
    const realDir = await resolveRealPathSafe(dir);
    if (realTarget === realDir || path.dirname(realTarget) === realDir) {
      throw new TinaError(
        'FORBIDDEN',
        `Preview access to daemon data directory is forbidden: ${input.path}`,
      );
    }
  }

  if (input.policy) {
    const allowedRoots = input.policy.allowedRoots ?? [];
    const allowedFiles = input.policy.allowedFiles ?? [];
    let permitted = false;

    for (const root of allowedRoots) {
      if (!root) continue;
      const realRoot = await resolveRealPathSafe(root);
      if (isPathInside(realTarget, realRoot)) {
        permitted = true;
        break;
      }
    }

    if (!permitted) {
      for (const allowedFile of allowedFiles) {
        if (!allowedFile) continue;
        const realAllowedFile = await resolveRealPathSafe(allowedFile);
        if (realTarget === realAllowedFile) {
          permitted = true;
          break;
        }
      }
    }

    if (!permitted) {
      throw new TinaError(
        'FORBIDDEN',
        `Preview path is outside allowed project, worktree, or attachment whitelist: ${input.path}`,
      );
    }
  } else if (!resolvedBase) {
    throw new TinaError(
      'FORBIDDEN',
      `Preview path requires an allowed directory whitelist: ${input.path}`,
    );
  }

  let stat;
  try {
    stat = await fs.stat(realTarget);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new TinaError('NOT_FOUND', `Preview file not found: ${resolvedPath}`);
    }
    throw err;
  }

  if (!stat.isFile()) {
    throw new TinaError('VALIDATION_ERROR', `Preview target is not a file: ${resolvedPath}`);
  }

  if (stat.size > maxBytes) {
    throw new TinaError(
      'VALIDATION_ERROR',
      `Preview file exceeds size limit (${stat.size} > ${maxBytes} bytes)`,
    );
  }

  const ext = path.extname(realTarget).toLowerCase();
  const info = EXT_INFO[ext] ?? {
    mimeType: 'text/plain',
    language: null,
    isBinary: false,
  };

  const buffer = await fs.readFile(realTarget);
  const looksBinary =
    info.isBinary === true ||
    (!info.mimeType.startsWith('text/') &&
      info.mimeType !== 'application/json' &&
      info.mimeType !== 'image/svg+xml' &&
      buffer.includes(0));

  if (looksBinary) {
    return {
      path: realTarget,
      name: path.basename(realTarget),
      mimeType: info.mimeType,
      language: null,
      isBinary: true,
      sizeBytes: stat.size,
      content: null,
      base64: buffer.toString('base64'),
    };
  }

  return {
    path: realTarget,
    name: path.basename(realTarget),
    mimeType: info.mimeType,
    language: info.language,
    isBinary: false,
    sizeBytes: stat.size,
    content: buffer.toString('utf8'),
    ...(info.mimeType === 'image/svg+xml' ? { base64: buffer.toString('base64') } : {}),
  };
}

const MAX_UNTRACKED_DIFF_BYTES = 512 * 1024;

/**
 * Returns the current HEAD commit SHA of a Git worktree, or null if unborn/non-git.
 */
export async function getGitHeadSha(worktreePath: string): Promise<string | null> {
  const out = await runGitSafe(['rev-parse', '--verify', 'HEAD'], path.resolve(worktreePath));
  return out?.trim() || null;
}

/**
 * Returns the Git repository top-level directory for a path, or null if not in a Git repo.
 */
export async function getGitRepoRoot(cwd: string): Promise<string | null> {
  const out = await runGitSafe(['rev-parse', '--show-toplevel'], path.resolve(cwd));
  return out?.trim() || null;
}

/**
 * Produces a compact structured diff summary suitable for attaching to an assistant turn.
 * Returns null when the directory is not a Git repository or has zero changed files.
 */
export async function summarizeWorktreeDiff(input: {
  worktreePath: string;
  commitSha?: string;
}): Promise<TurnDiffSummary | null> {
  const diff = await readPreviewDiff({
    worktreePath: input.worktreePath,
    commitSha: input.commitSha,
  });
  if (!diff.isGitRepo || diff.filesChanged === 0) {
    return null;
  }

  return {
    worktreePath: diff.worktreePath,
    branchName: diff.branchName,
    commitSha: diff.commitSha ?? null,
    filesChanged: diff.filesChanged,
    additions: diff.additions,
    deletions: diff.deletions,
    files: diff.files.map((f) => ({
      path: f.path,
      status: f.status,
      additions: f.additions,
      deletions: f.deletions,
    })),
  };
}

/**
 * Safe read-only Git diff reader for a worktree or specific commit.
 * - In live worktree mode: combines tracked `git diff HEAD` (staged + unstaged)
 *   with untracked new files synthesized into standard unified diff format so
 *   `@pierre/diffs` renders both modified and newly created files.
 * - In commit mode: reads exact single-commit patch via `git show --format= --patch <sha>`.
 * Gracefully degrades to an empty result when pointed at a non-Git directory.
 */
export async function readPreviewDiff(input: {
  worktreePath: string;
  commitSha?: string;
  filePath?: string;
}): Promise<PreviewDiffResult> {
  if (!input.worktreePath || input.worktreePath.includes('\0')) {
    throw new TinaError('VALIDATION_ERROR', 'Invalid worktreePath for diff preview');
  }

  const cwd = path.resolve(input.worktreePath);
  const isGitRepo = await checkIsGitWorktree(cwd);
  if (!isGitRepo) {
    if (input.commitSha) {
      if (!/^[a-fA-F0-9]{4,40}$/.test(input.commitSha)) {
        throw new TinaError('VALIDATION_ERROR', `Invalid commit SHA: ${input.commitSha}`);
      }
      throw new TinaError(
        'NOT_FOUND',
        `Commit not found (not a Git repository): ${input.commitSha}`,
      );
    }
    return {
      worktreePath: cwd,
      branchName: null,
      isGitRepo: false,
      mode: 'worktree',
      commitSha: null,
      filesChanged: 0,
      additions: 0,
      deletions: 0,
      totalAdditions: 0,
      totalDeletions: 0,
      files: [],
      unifiedDiff: '',
    };
  }

  const repoTop = (await runGitSafe(['rev-parse', '--show-toplevel'], cwd))?.trim() || cwd;
  const branchName = await runGitSafe(['rev-parse', '--abbrev-ref', 'HEAD'], repoTop);
  const fileArgs = input.filePath ? ['--', input.filePath] : [];

  let unifiedDiff = '';
  let mode: 'worktree' | 'commit' = 'worktree';
  let resolvedCommitSha: string | null = null;

  if (input.commitSha) {
    if (!/^[a-fA-F0-9]{4,40}$/.test(input.commitSha)) {
      throw new TinaError('VALIDATION_ERROR', `Invalid commit SHA: ${input.commitSha}`);
    }
    const verifiedSha = await runGitSafe(
      ['rev-parse', '--verify', '--quiet', `${input.commitSha}^{commit}`],
      repoTop,
    );
    if (!verifiedSha || !verifiedSha.trim()) {
      throw new TinaError('NOT_FOUND', `Commit not found: ${input.commitSha}`);
    }
    mode = 'commit';
    resolvedCommitSha = verifiedSha.trim();
    const showOut = await runGitSafe(
      ['show', '--format=', '--patch', resolvedCommitSha, ...fileArgs],
      repoTop,
    );
    if (showOut === null) {
      throw new TinaError(
        'NOT_FOUND',
        `Unable to read diff for commit: ${input.commitSha}`,
      );
    }
    unifiedDiff = showOut;
  } else {
    // 1. Tracked changes (working tree + index vs HEAD, or cached + unstaged on unborn branch).
    const hasHead = (await runGitSafe(['rev-parse', '--verify', 'HEAD'], repoTop)) !== null;
    const trackedDiff = hasHead
      ? (await runGitSafe(['diff', 'HEAD', ...fileArgs], repoTop)) ?? ''
      : [
          (await runGitSafe(['diff', '--cached', ...fileArgs], repoTop)) ?? '',
          (await runGitSafe(['diff', ...fileArgs], repoTop)) ?? '',
        ]
          .filter((s) => s.trim().length > 0)
          .join('\n');

    // 2. Untracked new files synthesized as standard unified diff chunks.
    const untrackedRaw =
      (await runGitSafe(
        ['ls-files', '--others', '--exclude-standard', '-z', ...fileArgs],
        repoTop,
      )) ?? '';
    const untrackedRelPaths = untrackedRaw
      .split('\0')
      .map((p) => p.trim())
      .filter((p) => p.length > 0);

    const untrackedDiffChunks: string[] = [];
    for (const relPath of untrackedRelPaths) {
      const synthesized = await synthesizeUntrackedFileDiff(repoTop, relPath);
      if (synthesized) {
        untrackedDiffChunks.push(synthesized);
      }
    }

    const parts: string[] = [];
    if (trackedDiff.trim().length > 0) {
      parts.push(trackedDiff.trimEnd());
    }
    for (const chunk of untrackedDiffChunks) {
      parts.push(chunk.trimEnd());
    }
    unifiedDiff = parts.length > 0 ? `${parts.join('\n')}\n` : '';
  }

  const files = splitUnifiedDiffByFile(unifiedDiff);
  const totalAdditions = files.reduce((sum, f) => sum + f.additions, 0);
  const totalDeletions = files.reduce((sum, f) => sum + f.deletions, 0);

  return {
    worktreePath: cwd,
    branchName: branchName?.trim() || null,
    isGitRepo: true,
    mode,
    commitSha: resolvedCommitSha,
    filesChanged: files.length,
    additions: totalAdditions,
    deletions: totalDeletions,
    totalAdditions,
    totalDeletions,
    files,
    unifiedDiff,
  };
}

async function synthesizeUntrackedFileDiff(
  repoRoot: string,
  relPath: string,
): Promise<string | null> {
  const normalizedRel = relPath.replace(/\\/g, '/');
  const fullPath = path.join(repoRoot, relPath);

  let stat;
  try {
    stat = await fs.stat(fullPath);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;

  const ext = path.extname(fullPath).toLowerCase();
  const extInfo = EXT_INFO[ext];

  if (stat.size > MAX_UNTRACKED_DIFF_BYTES || extInfo?.isBinary === true) {
    return [
      `diff --git a/${normalizedRel} b/${normalizedRel}`,
      'new file mode 100644',
      `Binary files /dev/null and b/${normalizedRel} differ`,
    ].join('\n');
  }

  const buffer = await fs.readFile(fullPath);
  if (buffer.includes(0)) {
    return [
      `diff --git a/${normalizedRel} b/${normalizedRel}`,
      'new file mode 100644',
      `Binary files /dev/null and b/${normalizedRel} differ`,
    ].join('\n');
  }

  if (buffer.length === 0) {
    return [
      `diff --git a/${normalizedRel} b/${normalizedRel}`,
      'new file mode 100644',
      'index 0000000..e69de29',
    ].join('\n');
  }

  const text = buffer.toString('utf8');
  const endsWithNewline = text.endsWith('\n');
  const lines = endsWithNewline ? text.slice(0, -1).split('\n') : text.split('\n');
  const lineCount = lines.length;
  const hunkRange = lineCount === 1 ? '+1' : `+1,${lineCount}`;

  const out = [
    `diff --git a/${normalizedRel} b/${normalizedRel}`,
    'new file mode 100644',
    'index 0000000..0000000',
    '--- /dev/null',
    `+++ b/${normalizedRel}`,
    `@@ -0,0 ${hunkRange} @@`,
    ...lines.map((line) => `+${line}`),
  ];
  if (!endsWithNewline) {
    out.push('\\ No newline at end of file');
  }
  return out.join('\n');
}

export function splitUnifiedDiffByFile(unifiedDiff: string): PreviewDiffFileEntry[] {
  const trimmed = unifiedDiff.trim();
  if (!trimmed) return [];

  const chunks = unifiedDiff.split(/(?=^diff --git )/m).filter((c) => c.trim().length > 0);
  const entries: PreviewDiffFileEntry[] = [];

  for (const chunk of chunks) {
    const lines = chunk.split('\n');
    const header = lines[0] ?? '';
    const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(header);
    const filePath = match?.[2] ?? match?.[1] ?? 'unknown';

    let status: PreviewDiffFileEntry['status'] = 'modified';
    let additions = 0;
    let deletions = 0;

    for (const line of lines) {
      if (line.startsWith('new file mode')) {
        status = 'added';
      } else if (line.startsWith('deleted file mode')) {
        status = 'deleted';
      } else if (line.startsWith('rename from ')) {
        status = 'renamed';
      } else if (line.startsWith('+') && !line.startsWith('+++')) {
        additions += 1;
      } else if (line.startsWith('-') && !line.startsWith('---')) {
        deletions += 1;
      }
    }

    entries.push({
      path: filePath,
      status,
      additions,
      deletions,
      patch: chunk.trimEnd() + '\n',
    });
  }

  return entries;
}

async function checkIsGitWorktree(cwd: string): Promise<boolean> {
  const res = await runGitSafe(['rev-parse', '--is-inside-work-tree'], cwd);
  return res?.trim() === 'true';
}

async function runGitSafe(args: string[], cwd: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      timeout: 5000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return stdout;
  } catch {
    return null;
  }
}
