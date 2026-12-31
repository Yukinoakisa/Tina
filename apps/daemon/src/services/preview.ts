import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  TinaError,
  type PreviewDiffFileEntry,
  type PreviewDiffResult,
  type PreviewFileResult,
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

/**
 * Safe read-only file reader for the Preview Split Pane.
 * Enforces optional root confinement (`baseDir`), regular-file checks, and size caps.
 */
export async function readPreviewFile(input: {
  path: string;
  baseDir?: string;
  maxBytes?: number;
}): Promise<PreviewFileResult> {
  if (!input.path || input.path.includes('\0')) {
    throw new TinaError('VALIDATION_ERROR', 'Invalid file path for preview');
  }

  const maxBytes = Math.min(
    Math.max(1024, input.maxBytes ?? DEFAULT_MAX_PREVIEW_BYTES),
    HARD_MAX_PREVIEW_BYTES,
  );

  let resolvedPath: string;
  if (input.baseDir) {
    const resolvedBase = path.resolve(input.baseDir);
    resolvedPath = path.resolve(resolvedBase, input.path);
    const rel = path.relative(resolvedBase, resolvedPath);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new TinaError(
        'FORBIDDEN',
        `Preview path escapes allowed directory: ${input.path}`,
      );
    }
  } else {
    resolvedPath = path.resolve(input.path);
  }

  let stat;
  try {
    stat = await fs.stat(resolvedPath);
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

  const ext = path.extname(resolvedPath).toLowerCase();
  const info = EXT_INFO[ext] ?? {
    mimeType: 'text/plain',
    language: null,
    isBinary: false,
  };

  const buffer = await fs.readFile(resolvedPath);
  const looksBinary =
    info.isBinary === true ||
    (!info.mimeType.startsWith('text/') &&
      info.mimeType !== 'application/json' &&
      info.mimeType !== 'image/svg+xml' &&
      buffer.includes(0));

  if (looksBinary) {
    return {
      path: resolvedPath,
      name: path.basename(resolvedPath),
      mimeType: info.mimeType,
      language: null,
      isBinary: true,
      sizeBytes: stat.size,
      content: null,
      base64: buffer.toString('base64'),
    };
  }

  return {
    path: resolvedPath,
    name: path.basename(resolvedPath),
    mimeType: info.mimeType,
    language: info.language,
    isBinary: false,
    sizeBytes: stat.size,
    content: buffer.toString('utf8'),
    ...(info.mimeType === 'image/svg+xml' ? { base64: buffer.toString('base64') } : {}),
  };
}

/**
 * Safe read-only Git diff reader for a worktree or specific commit.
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
    return {
      worktreePath: cwd,
      branchName: null,
      isGitRepo: false,
      totalAdditions: 0,
      totalDeletions: 0,
      files: [],
      unifiedDiff: '',
    };
  }

  const branchName = await runGitSafe(['rev-parse', '--abbrev-ref', 'HEAD'], cwd);
  const fileArgs = input.filePath ? ['--', input.filePath] : [];

  let unifiedDiff = '';
  if (input.commitSha) {
    if (!/^[a-fA-F0-9]{4,40}$/.test(input.commitSha)) {
      throw new TinaError('VALIDATION_ERROR', `Invalid commit SHA: ${input.commitSha}`);
    }
    unifiedDiff =
      (await runGitSafe(
        ['show', '--format=', '--patch', input.commitSha, ...fileArgs],
        cwd,
      )) ?? '';
  } else {
    // Compare working tree against HEAD (includes both staged and unstaged tracked edits).
    unifiedDiff =
      (await runGitSafe(['diff', 'HEAD', ...fileArgs], cwd)) ??
      (await runGitSafe(['diff', ...fileArgs], cwd)) ??
      '';
  }

  const files = splitUnifiedDiffByFile(unifiedDiff);
  const totalAdditions = files.reduce((sum, f) => sum + f.additions, 0);
  const totalDeletions = files.reduce((sum, f) => sum + f.deletions, 0);

  return {
    worktreePath: cwd,
    branchName: branchName?.trim() || null,
    isGitRepo: true,
    totalAdditions,
    totalDeletions,
    files,
    unifiedDiff,
  };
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
