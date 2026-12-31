import type { PreviewTarget, TurnDiffSummary } from '@tina/core';

export interface MessagePreviewChip {
  id: string;
  label: string;
  subtitle?: string;
  target: PreviewTarget;
  inlinePatch?: string;
  diffStats?: {
    filesChanged: number;
    additions: number;
    deletions: number;
  };
}

const FILE_EXT_PATTERN =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|mdx|css|html|yml|yaml|sh|py|go|rs|sql|toml|txt|png|jpg|jpeg|gif|webp|svg)$/i;

function isAbsoluteLocalPath(value: string): boolean {
  return (
    value.startsWith('/') ||
    /^[a-zA-Z]:[\\/]/.test(value) ||
    value.startsWith('\\\\')
  );
}

/**
 * Strips fenced code blocks (```...``` / ~~~...~~~) and inline code spans (`...`)
 * so example URLs inside code snippets are never mis-extracted as preview chips.
 */
function stripCodeBlocksAndInlineCode(content: string): string {
  const lines = content.split(/\r?\n/);
  const outsideFenceLines: string[] = [];
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;

  for (const line of lines) {
    if (fenceChar === null) {
      const openMatch = /^[ \t]*(`{3,}|~{3,})/.exec(line);
      if (openMatch && openMatch[1]) {
        const marker = openMatch[1];
        const ch = marker[0] as '`' | '~';
        // Backtick info strings cannot contain backticks in CommonMark
        const rest = line.slice(openMatch[0].length);
        if (ch === '~' || !rest.includes('`')) {
          fenceChar = ch;
          fenceLen = marker.length;
          continue;
        }
      }
      outsideFenceLines.push(line);
    } else {
      const closeMatch = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (
        closeMatch &&
        closeMatch[1] &&
        closeMatch[1][0] === fenceChar &&
        closeMatch[1].length >= fenceLen
      ) {
        fenceChar = null;
        fenceLen = 0;
      }
    }
  }

  const withoutFences = outsideFenceLines.join('\n');
  return withoutFences.replace(/(`+)([\s\S]*?)\1/g, ' ');
}

/**
 * Extracts clickable preview references (Diff, local file/Markdown/image, URL)
 * from a conversation turn and optional attachments so clicking any reference
 * slides open the unified Preview Split Pane.
 */
export function extractPreviewChips(input: {
  content: string;
  sessionId: string;
  turnId?: string;
  worktreePath?: string | null;
  baseDir?: string | null;
  commitSha?: string | null;
  diffSummary?: TurnDiffSummary | null;
  attachments?: Array<{ path: string; mimeType?: string }>;
}): MessagePreviewChip[] {
  const chips: MessagePreviewChip[] = [];
  const seen = new Set<string>();
  const resolvedBaseDir = input.baseDir ?? input.worktreePath ?? undefined;

  const pushUnique = (key: string, chip: MessagePreviewChip): void => {
    if (seen.has(key)) return;
    seen.add(key);
    chips.push(chip);
  };

  // 0. Structured Git worktree/commit Diff summary automatically attached by the Daemon
  if (input.diffSummary && input.diffSummary.filesChanged > 0) {
    const summary = input.diffSummary;
    const label = `${summary.filesChanged} 个文件 · +${summary.additions} -${summary.deletions}`;
    const firstFile = summary.files[0]?.path;
    const subtitle =
      firstFile && summary.files.length > 1
        ? `${firstFile} +${summary.files.length - 1}`
        : firstFile ?? summary.branchName ?? '代码变更';
    const effectiveCommitSha = summary.commitSha ?? input.commitSha ?? undefined;

    pushUnique(`diff-summary:${input.turnId ?? effectiveCommitSha ?? summary.worktreePath}`, {
      id: `diff-summary-${input.turnId ?? effectiveCommitSha ?? 'worktree'}`,
      label,
      subtitle,
      diffStats: {
        filesChanged: summary.filesChanged,
        additions: summary.additions,
        deletions: summary.deletions,
      },
      target: {
        kind: 'diff',
        sessionId: input.sessionId,
        scope: effectiveCommitSha ? 'commit' : 'worktree',
        worktreePath: summary.worktreePath,
        commitSha: effectiveCommitSha,
        turnId: input.turnId,
        title: label,
      },
    });
  }

  // 1. Explicit fenced diff code block
  const diffBlockRegex = /```diff\s*\n([\s\S]*?)```/g;
  let diffIdx = 0;
  let match: RegExpExecArray | null;
  while ((match = diffBlockRegex.exec(input.content)) !== null) {
    const patch = match[1]?.trim();
    if (!patch) continue;
    diffIdx += 1;
    const fileMatch = /^diff --git a\/(.+?) b\/(.+)$/m.exec(patch);
    const title = fileMatch?.[2] ? `变更 · ${fileMatch[2]}` : `代码变更 #${diffIdx}`;
    pushUnique(`diff-inline-${diffIdx}`, {
      id: `diff-inline-${diffIdx}`,
      label: title,
      subtitle: '查看变更补丁',
      inlinePatch: patch,
      target: {
        kind: 'diff',
        sessionId: input.sessionId,
        scope: 'turn',
        turnId: input.turnId,
        worktreePath: input.worktreePath ?? undefined,
        filePath: fileMatch?.[2],
        title,
      },
    });
  }

  // 2. Explicit diff tokens (`diff:worktree` or `diff:<sha>`)
  const diffTokenRegex = /\bdiff:(worktree|[a-fA-F0-9]{6,40})\b/g;
  while ((match = diffTokenRegex.exec(input.content)) !== null) {
    const ref = match[1];
    if (!ref) continue;
    const isWorktree = ref === 'worktree';
    const title = isWorktree ? '工作区变更' : `提交 ${ref.slice(0, 8)}`;
    pushUnique(`diff-ref-${ref}`, {
      id: `diff-ref-${ref}`,
      label: title,
      subtitle: isWorktree ? 'Git 工作区' : '提交补丁',
      target: {
        kind: 'diff',
        sessionId: input.sessionId,
        scope: isWorktree ? 'worktree' : 'commit',
        worktreePath: input.worktreePath ?? undefined,
        commitSha: isWorktree ? undefined : ref,
        title,
      },
    });
  }

  // 3. Attachments on user turns
  for (const att of input.attachments ?? []) {
    const base = att.path.split('/').pop() ?? att.path;
    const isAbs = isAbsoluteLocalPath(att.path);
    pushUnique(`file:${att.path}`, {
      id: `file:${att.path}`,
      label: base,
      subtitle: att.path,
      target: {
        kind: 'file',
        path: att.path,
        ...(!isAbs && resolvedBaseDir ? { baseDir: resolvedBaseDir } : {}),
        sessionId: input.sessionId,
        mimeType: att.mimeType,
        title: base,
      },
    });
  }

  // 4. Backticked local file paths (e.g. `docs/ARCHITECTURE.md`, `apps/daemon/src/server.ts`)
  const inlineCodeRegex = /`([a-zA-Z0-9_./@-]+)`/g;
  while ((match = inlineCodeRegex.exec(input.content)) !== null) {
    const token = match[1];
    if (!token) continue;
    if (token.startsWith('http://') || token.startsWith('https://')) continue;
    if (!FILE_EXT_PATTERN.test(token)) continue;
    if (!token.includes('/') && !token.includes('.')) continue;

    const base = token.split('/').pop() ?? token;
    const isAbs = isAbsoluteLocalPath(token);
    pushUnique(`file:${token}`, {
      id: `file:${token}`,
      label: base,
      subtitle: token,
      target: {
        kind: 'file',
        path: token,
        ...(!isAbs && resolvedBaseDir ? { baseDir: resolvedBaseDir } : {}),
        sessionId: input.sessionId,
        title: base,
      },
    });
  }

  // 5. HTTP/HTTPS URLs (ignoring URLs inside fenced code blocks or inline code)
  const urlSearchContent = stripCodeBlocksAndInlineCode(input.content);
  const urlRegex = /\bhttps?:\/\/[^\s)>"'`]+/g;
  while ((match = urlRegex.exec(urlSearchContent)) !== null) {
    const rawUrl = match[0].replace(/[.,;!?]+$/, '');
    let host = rawUrl;
    try {
      const parsed = new URL(rawUrl);
      host = `${parsed.hostname}${parsed.pathname === '/' ? '' : parsed.pathname}`;
    } catch {
      continue;
    }
    pushUnique(`url:${rawUrl}`, {
      id: `url:${rawUrl}`,
      label: host.length > 42 ? `${host.slice(0, 39)}...` : host,
      subtitle: '网页预览',
      target: {
        kind: 'url',
        url: rawUrl,
        sessionId: input.sessionId,
        title: host,
      },
    });
  }

  return chips;
}
