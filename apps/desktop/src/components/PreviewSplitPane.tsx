import { Component, useEffect, useRef, useState, type ReactNode } from 'react';
import { PatchDiff } from '@pierre/diffs/react';
import {
  Code2,
  Columns2,
  ExternalLink,
  Eye,
  FileCode2,
  GitCompareArrows,
  Globe,
  Rows2,
  X,
} from 'lucide-react';
import type { PreviewDiffResult, PreviewFileResult, ThemeMode } from '@tina/core';
import { useTinaStore, type PreviewTab } from '../store/useTinaStore.js';
import {
  MarkdownContent,
  ShikiCodeBlock,
  openExternalUrl,
  toLocalFileUrl,
} from './MarkdownContent.js';

class DiffErrorBoundary extends Component<
  { fallback: ReactNode; children: ReactNode },
  { failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override render() {
    if (this.state.failed) {
      return this.props.fallback;
    }
    return this.props.children;
  }
}

function PlainDiffFallback({ patch }: { patch: string }) {
  const lines = patch.split('\n');
  return (
    <pre className="m-0 overflow-auto p-3.5 font-mono text-[12px] leading-[1.55]">
      {lines.map((line, i) => {
        const cls = line.startsWith('+') && !line.startsWith('+++')
          ? 'bg-[var(--diff-add-bg)] text-[var(--diff-add-fg)]'
          : line.startsWith('-') && !line.startsWith('---')
            ? 'bg-[var(--diff-del-bg)] text-[var(--diff-del-fg)]'
            : line.startsWith('@@')
              ? 'text-accent'
              : 'text-ink-secondary';
        return (
          <div key={i} className={`px-2 ${cls}`}>
            {line || ' '}
          </div>
        );
      })}
    </pre>
  );
}

function DiffPreviewBody({ tab, theme }: { tab: PreviewTab; theme: ThemeMode }) {
  const { readPreviewDiff } = useTinaStore();
  const [diffStyle, setDiffStyle] = useState<'unified' | 'split'>('unified');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [diffData, setDiffData] = useState<PreviewDiffResult | null>(null);
  const [selectedFileIdx, setSelectedFileIdx] = useState(0);

  const target = tab.target;

  useEffect(() => {
    if (target.kind !== 'diff') return;
    if (tab.inlinePatch) {
      setDiffData(null);
      setError(null);
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setError(null);
    void readPreviewDiff({
      sessionId: target.sessionId,
      worktreePath: target.worktreePath,
      commitSha: target.commitSha,
      filePath: target.filePath,
    })
      .then((res) => {
        if (!cancelled) {
          setDiffData(res);
          setSelectedFileIdx(0);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : '加载代码变更失败');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [tab.inlinePatch, target, readPreviewDiff]);

  const activePatch =
    tab.inlinePatch ??
    diffData?.files[selectedFileIdx]?.patch ??
    diffData?.unifiedDiff ??
    '';

  const canRenderPierreDiffs =
    typeof window !== 'undefined' &&
    typeof window.customElements !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    !/jsdom/i.test(navigator.userAgent);

  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden">
      {/* Diff sub-toolbar: branch / file stats + Unified / Split toggle */}
      <div className="flex shrink-0 items-center justify-between gap-2 px-3.5 py-2 text-[12px]">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          {diffData?.branchName && (
            <span className="shrink-0 whitespace-nowrap rounded-xs bg-[var(--bg-surface-soft)] px-1.5 py-0.5 font-mono text-[11px] text-ink-secondary">
              {diffData.branchName}
            </span>
          )}
          {diffData?.commitSha && (
            <span className="shrink-0 whitespace-nowrap rounded-xs bg-[var(--bg-surface-soft)] px-1.5 py-0.5 font-mono text-[11px] text-ink-muted">
              {diffData.commitSha.slice(0, 8)}
            </span>
          )}
          {diffData && (
            <span
              data-testid="preview-diff-stats"
              className="shrink-0 whitespace-nowrap tabular-nums font-mono text-[11.5px] text-ink-muted"
            >
              {diffData.filesChanged} 个文件 ·{' '}
              <span className="whitespace-nowrap text-[var(--diff-add-fg)]">
                +{diffData.totalAdditions}
              </span>{' '}
              <span className="whitespace-nowrap text-[var(--diff-del-fg)]">
                -{diffData.totalDeletions}
              </span>
            </span>
          )}
          {diffData && diffData.files.length > 1 && (
            <select
              aria-label="Select diff file"
              value={selectedFileIdx}
              onChange={(e) => setSelectedFileIdx(Number(e.target.value))}
              className="max-w-[200px] min-w-0 truncate rounded-xs bg-[var(--bg-surface-soft)] px-1.5 py-0.5 font-mono text-[11.5px] text-ink"
            >
              {diffData.files.map((f, idx) => (
                <option key={f.path} value={idx}>
                  {f.path} (+{f.additions} -{f.deletions})
                </option>
              ))}
            </select>
          )}
        </div>

        <div
          role="group"
          aria-label="Diff layout"
          className="inline-flex shrink-0 items-center rounded-sm bg-[var(--bg-surface-soft)] p-0.5"
        >
          <button
            type="button"
            onClick={() => setDiffStyle('unified')}
            aria-pressed={diffStyle === 'unified'}
            className={`inline-flex items-center gap-1 rounded-[4px] px-2 py-0.5 text-[11.5px] transition-colors ${
              diffStyle === 'unified'
                ? 'bg-elevated font-medium text-ink shadow-[var(--shadow-card)]'
                : 'text-ink-muted hover:text-ink'
            }`}
          >
            <Rows2 size={12} strokeWidth={1.5} />
            <span>单栏</span>
          </button>
          <button
            type="button"
            onClick={() => setDiffStyle('split')}
            aria-pressed={diffStyle === 'split'}
            className={`inline-flex items-center gap-1 rounded-[4px] px-2 py-0.5 text-[11.5px] transition-colors ${
              diffStyle === 'split'
                ? 'bg-elevated font-medium text-ink shadow-[var(--shadow-card)]'
                : 'text-ink-muted hover:text-ink'
            }`}
          >
            <Columns2 size={12} strokeWidth={1.5} />
            <span>双栏</span>
          </button>
        </div>
      </div>

      <div className="tina-inset-divider" />

      <div className="min-h-0 min-w-0 flex-1 overflow-auto">
        {loading && (
          <div className="p-6 text-[12.5px] text-ink-muted">正在加载 Diff…</div>
        )}
        {!loading && error && (
          <div className="p-6 text-[12.5px] text-danger">{error}</div>
        )}
        {!loading && !error && !activePatch.trim() && (
          <div className="p-6 text-[12.5px] text-ink-muted">
            工作区干净，暂无可展示的变更。
          </div>
        )}
        {!loading && !error && activePatch.trim() && (
          canRenderPierreDiffs ? (
            <DiffErrorBoundary fallback={<PlainDiffFallback patch={activePatch} />}>
              <PatchDiff
                patch={activePatch}
                disableWorkerPool
                options={{
                  diffStyle,
                  themeType: theme,
                }}
              />
            </DiffErrorBoundary>
          ) : (
            <PlainDiffFallback patch={activePatch} />
          )
        )}
      </div>
    </div>
  );
}

function FilePreviewBody({ tab, theme }: { tab: PreviewTab; theme: ThemeMode }) {
  const { readPreviewFile, sessions, projects } = useTinaStore();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [file, setFile] = useState<PreviewFileResult | null>(null);
  const [htmlViewMode, setHtmlViewMode] = useState<'preview' | 'source'>('preview');

  const filePath = tab.target.kind === 'file' ? tab.target.path : '';
  const fileSessionId = tab.target.kind === 'file' ? tab.target.sessionId : undefined;
  const explicitBaseDir = tab.target.kind === 'file' ? tab.target.baseDir : undefined;
  const isAbsoluteFilePath =
    filePath.startsWith('/') ||
    /^[a-zA-Z]:[\\/]/.test(filePath) ||
    filePath.startsWith('\\\\');
  const resolvedBaseDir = (() => {
    if (explicitBaseDir) return explicitBaseDir;
    if (!fileSessionId) return undefined;
    const sess = sessions.find((s) => s.id === fileSessionId);
    if (!sess) return undefined;
    if (sess.worktreePath) return sess.worktreePath;
    if (sess.repoPath) return sess.repoPath;
    if (sess.projectId) {
      return projects.find((p) => p.id === sess.projectId)?.rootPath;
    }
    return undefined;
  })();
  const readBaseDir = isAbsoluteFilePath ? undefined : resolvedBaseDir;

  useEffect(() => {
    setHtmlViewMode('preview');
  }, [filePath]);

  useEffect(() => {
    if (!filePath) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    void readPreviewFile(filePath, readBaseDir, fileSessionId)
      .then((res) => {
        if (!cancelled) setFile(res);
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : '无法读取该文件');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [filePath, readBaseDir, fileSessionId, readPreviewFile]);

  if (loading) {
    return <div className="p-6 text-[12.5px] text-ink-muted">正在加载 {filePath}…</div>;
  }

  if (error || !file) {
    return (
      <div className="p-6 space-y-1 text-[12.5px]">
        <p className="font-medium text-danger">无法预览文件</p>
        <p className="font-mono text-ink-muted">{error ?? filePath}</p>
      </div>
    );
  }

  const isImage = file.mimeType.startsWith('image/');
  const isMarkdown = file.language === 'markdown';
  const isHtml =
    (file.mimeType === 'text/html' ||
      file.language === 'html' ||
      /\.(?:html|htm)$/i.test(file.name)) &&
    file.content !== null;

  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden">
      <div className="flex shrink-0 items-center justify-between gap-2 px-3.5 py-2 text-[11.5px] text-ink-muted">
        <span className="min-w-0 flex-1 truncate font-mono" title={file.path}>
          {file.path}
        </span>

        <div className="flex shrink-0 items-center gap-2">
          {isHtml && (
            <>
              <div
                role="group"
                data-testid="html-view-toggle"
                aria-label="HTML preview mode"
                className="inline-flex items-center rounded-sm bg-[var(--bg-surface-soft)] p-0.5"
              >
                <button
                  type="button"
                  data-testid="html-view-preview-btn"
                  aria-pressed={htmlViewMode === 'preview'}
                  onClick={() => setHtmlViewMode('preview')}
                  className={`inline-flex items-center gap-1 rounded-[4px] px-2 py-0.5 text-[11.5px] transition-colors ${
                    htmlViewMode === 'preview'
                      ? 'bg-elevated font-medium text-ink shadow-[var(--shadow-card)]'
                      : 'text-ink-muted hover:text-ink'
                  }`}
                >
                  <Eye size={12} strokeWidth={1.5} />
                  <span>网页预览</span>
                </button>
                <button
                  type="button"
                  data-testid="html-view-source-btn"
                  aria-pressed={htmlViewMode === 'source'}
                  onClick={() => setHtmlViewMode('source')}
                  className={`inline-flex items-center gap-1 rounded-[4px] px-2 py-0.5 text-[11.5px] transition-colors ${
                    htmlViewMode === 'source'
                      ? 'bg-elevated font-medium text-ink shadow-[var(--shadow-card)]'
                      : 'text-ink-muted hover:text-ink'
                  }`}
                >
                  <Code2 size={12} strokeWidth={1.5} />
                  <span>源码</span>
                </button>
              </div>
              <button
                type="button"
                data-testid="html-open-external-btn"
                onClick={() => openExternalUrl(toLocalFileUrl(file.path))}
                title="在默认浏览器打开"
                className="inline-flex h-6 shrink-0 items-center gap-1 rounded-sm bg-[var(--bg-surface-soft)] px-2 text-[11.5px] text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink transition-colors"
              >
                <ExternalLink size={12} strokeWidth={1.5} />
                <span>在默认浏览器打开</span>
              </button>
            </>
          )}
          <span className="shrink-0 tabular-nums">
            {(file.sizeBytes / 1024).toFixed(1)} KB
          </span>
        </div>
      </div>
      <div className="tina-inset-divider" />
      <div className="min-h-0 min-w-0 flex-1 overflow-auto">
        {isImage && file.base64 ? (
          <div className="flex min-h-full items-center justify-center p-6">
            <img
              src={`data:${file.mimeType};base64,${file.base64}`}
              alt={file.name}
              className="max-h-[70vh] max-w-full rounded-md shadow-[var(--shadow-card)] object-contain"
            />
          </div>
        ) : isHtml && htmlViewMode === 'preview' ? (
          <iframe
            data-testid="html-preview-iframe"
            title={file.name}
            srcDoc={file.content ?? ''}
            sandbox="allow-scripts allow-forms"
            className="h-full w-full border-0 bg-white"
          />
        ) : isMarkdown && file.content !== null ? (
          <div className="p-5">
            <MarkdownContent
              content={file.content}
              theme={theme}
              sessionId={fileSessionId}
              baseDir={resolvedBaseDir}
            />
          </div>
        ) : file.content !== null ? (
          <ShikiCodeBlock
            code={file.content}
            language={file.language}
            theme={theme}
          />
        ) : (
          <div className="p-6 text-[12.5px] text-ink-muted">
            二进制文件（{file.mimeType}，{file.sizeBytes} 字节）
          </div>
        )}
      </div>
    </div>
  );
}

function UrlPreviewBody({ tab }: { tab: PreviewTab }) {
  const url = tab.target.kind === 'url' ? tab.target.url : '';
  const [address, setAddress] = useState(url);

  useEffect(() => {
    setAddress(url);
  }, [url]);

  const handleOpenExternal = () => {
    if (window.tina?.openExternal) {
      void window.tina.openExternal(address);
    } else {
      window.open(address, '_blank', 'noopener,noreferrer');
    }
  };

  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden">
      <div className="flex shrink-0 items-center gap-2 px-3.5 py-2">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 rounded-sm bg-[var(--bg-surface-soft)] px-2.5 py-1 text-[12px] text-ink-secondary">
          <Globe size={13} strokeWidth={1.5} className="shrink-0 text-ink-muted" />
          <input
            type="url"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            aria-label="Preview URL"
            className="min-w-0 flex-1 bg-transparent font-mono text-[11.5px] text-ink focus:outline-none"
          />
        </div>
        <button
          type="button"
          onClick={handleOpenExternal}
          title="在外部浏览器打开"
          className="inline-flex h-7 shrink-0 items-center gap-1 rounded-sm bg-[var(--bg-surface-soft)] px-2 text-[12px] text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink transition-colors"
        >
          <ExternalLink size={13} strokeWidth={1.5} />
          <span>外部打开</span>
        </button>
      </div>
      <div className="tina-inset-divider" />
      <div className="min-h-0 min-w-0 flex-1 overflow-hidden bg-canvas">
        <iframe
          src={address}
          title={tab.title}
          sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
          className="h-full w-full border-0 bg-white"
        />
      </div>
    </div>
  );
}

function getPreviewTabTooltip(tab: PreviewTab): string {
  if (tab.target.kind === 'file') {
    return tab.target.path;
  }
  if (tab.target.kind === 'url') {
    return tab.target.url;
  }
  const parts = [
    tab.target.filePath,
    tab.target.commitSha ? `commit ${tab.target.commitSha}` : null,
    tab.target.worktreePath,
  ].filter((p): p is string => Boolean(p && p.trim().length > 0));
  return parts.length > 0 ? parts.join(' · ') : tab.title;
}

/**
 * On-demand Universal Preview Split Pane.
 * Completely hidden when no preview tab is open; slides in smoothly next to
 * the active conversation with multi-tab switching and Esc/× dismissal.
 */
export function PreviewSplitPane() {
  const {
    theme,
    previewTabs,
    activePreviewTabId,
    selectPreviewTab,
    closePreviewTab,
    closeAllPreviews,
  } = useTinaStore();

  const tabRefs = useRef<Record<string, HTMLDivElement | null>>({});

  const activeTab =
    previewTabs.find((t) => t.id === activePreviewTabId) ?? previewTabs[0] ?? null;

  useEffect(() => {
    if (!activeTab) return;
    const el = tabRefs.current[activeTab.id];
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }, [activeTab?.id, previewTabs.length]);

  if (!activeTab) return null;

  const tabIcon = (tab: PreviewTab) => {
    if (tab.target.kind === 'diff') {
      return <GitCompareArrows size={13} strokeWidth={1.5} className="text-accent shrink-0" />;
    }
    if (tab.target.kind === 'file') {
      return <FileCode2 size={13} strokeWidth={1.5} className="text-ink-secondary shrink-0" />;
    }
    return <Globe size={13} strokeWidth={1.5} className="text-ink-secondary shrink-0" />;
  };

  return (
    <section
      data-testid="preview-split-pane"
      aria-label="Preview split pane"
      className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-surface text-ink shadow-[var(--shadow-card)]"
    >
      {/* Multi-tab header bar */}
      <header className="flex h-[var(--titlebar-h)] shrink-0 items-center justify-between gap-2 px-2.5">
        <div
          role="tablist"
          aria-label="Open previews"
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
        >
          {previewTabs.map((tab) => {
            const selected = tab.id === activeTab.id;
            const tooltip = getPreviewTabTooltip(tab);
            return (
              <div
                key={tab.id}
                ref={(node) => {
                  if (node) {
                    tabRefs.current[tab.id] = node;
                  } else {
                    delete tabRefs.current[tab.id];
                  }
                }}
                role="tab"
                aria-selected={selected}
                title={tooltip}
                className={`group inline-flex h-7 max-w-[180px] shrink-0 items-center gap-1.5 rounded-sm px-2 text-[12px] transition-colors ${
                  selected
                    ? 'bg-[var(--bg-active)] font-medium text-ink'
                    : 'text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink'
                }`}
              >
                <button
                  type="button"
                  title={tooltip}
                  onClick={() => selectPreviewTab(tab.id)}
                  className="flex min-w-0 items-center gap-1.5 text-left"
                >
                  {tabIcon(tab)}
                  <span className="truncate">{tab.title}</span>
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    closePreviewTab(tab.id);
                  }}
                  aria-label={`Close tab ${tab.title}`}
                  className="rounded-xs p-0.5 text-ink-muted hover:bg-[var(--bg-hover)] hover:text-ink"
                >
                  <X size={12} strokeWidth={1.5} />
                </button>
              </div>
            );
          })}
        </div>

        <button
          type="button"
          onClick={closeAllPreviews}
          title="关闭预览分栏 (Esc)"
          aria-label="Close preview"
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink transition-colors"
        >
          <X size={16} strokeWidth={1.5} />
        </button>
      </header>

      <div className="tina-inset-divider" />

      <div className="min-h-0 min-w-0 flex-1 overflow-hidden">
        {activeTab.target.kind === 'diff' && (
          <DiffPreviewBody tab={activeTab} theme={theme} />
        )}
        {activeTab.target.kind === 'file' && (
          <FilePreviewBody tab={activeTab} theme={theme} />
        )}
        {activeTab.target.kind === 'url' && <UrlPreviewBody tab={activeTab} />}
      </div>
    </section>
  );
}
