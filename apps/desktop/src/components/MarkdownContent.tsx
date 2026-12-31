import {
  createContext,
  memo,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type MouseEvent,
} from 'react';
import {
  Streamdown,
  defaultRehypePlugins,
  extractTableDataFromElement,
  tableDataToCSV,
  type BundledLanguage,
  type CodeHighlighterPlugin,
  type Components,
  type HighlightOptions,
  type HighlightResult,
  type PluginConfig,
} from 'streamdown';
import { Check, Copy, Table as TableIcon } from 'lucide-react';
import {
  bundledLanguages,
  createHighlighter,
  type BundledLanguage as ShikiBundledLanguage,
  type BundledTheme as ShikiBundledTheme,
  type Highlighter,
} from 'shiki';
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript';
import type { ThemeMode } from '@tina/core';
import { useOptionalTinaStore } from '../store/useTinaStore.js';

const LIGHT_SHIKI_THEME = 'github-light-default';
const DARK_SHIKI_THEME = 'github-dark-default';

const LANG_ALIASES: Record<string, string> = {
  ts: 'typescript',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  sh: 'bash',
  zsh: 'bash',
  shell: 'bash',
  py: 'python',
  yml: 'yaml',
  md: 'markdown',
  rs: 'rust',
  txt: 'text',
  plaintext: 'text',
};

const SUPPORTED_SHIKI_LANGS = Object.keys(bundledLanguages) as BundledLanguage[];
const SUPPORTED_LANG_SET = new Set<string>(SUPPORTED_SHIKI_LANGS);

function normalizeShikiLanguage(raw: string | undefined): string {
  const lower = (raw ?? '').trim().toLowerCase();
  if (!lower) return 'text';
  const mapped = LANG_ALIASES[lower] ?? lower;
  return SUPPORTED_LANG_SET.has(mapped) ? mapped : 'text';
}

let sharedHighlighterPromise: Promise<Highlighter> | null = null;
let resolvedHighlighter: Highlighter | null = null;
const loadingLanguages = new Map<string, Promise<void>>();
const highlightCache = new Map<string, HighlightResult>();
const MAX_HIGHLIGHT_CACHE_ENTRIES = 300;

function getSharedShikiHighlighter(): Promise<Highlighter> {
  if (resolvedHighlighter) {
    return Promise.resolve(resolvedHighlighter);
  }
  if (!sharedHighlighterPromise) {
    sharedHighlighterPromise = createHighlighter({
      themes: [LIGHT_SHIKI_THEME, DARK_SHIKI_THEME],
      langs: [],
      engine: createJavaScriptRegexEngine(),
    })
      .then((hl) => {
        resolvedHighlighter = hl;
        return hl;
      })
      .catch((err) => {
        sharedHighlighterPromise = null;
        throw err;
      });
  }
  return sharedHighlighterPromise;
}

function setHighlightCache(key: string, result: HighlightResult): void {
  if (highlightCache.size >= MAX_HIGHLIGHT_CACHE_ENTRIES) {
    const oldestKey = highlightCache.keys().next().value;
    if (oldestKey !== undefined) {
      highlightCache.delete(oldestKey);
    }
  }
  highlightCache.set(key, result);
}

function tokenizeWithHighlighter(
  highlighter: Highlighter,
  code: string,
  lang: string,
  lightTheme: string,
  darkTheme: string,
): HighlightResult {
  const tokenized = highlighter.codeToTokens(code, {
    lang: lang as ShikiBundledLanguage,
    themes: {
      light: lightTheme,
      dark: darkTheme,
    },
  });
  return {
    bg: tokenized.bg,
    fg: tokenized.fg,
    rootStyle: tokenized.rootStyle,
    tokens: tokenized.tokens,
  };
}

function createTinaShikiPlugin(): CodeHighlighterPlugin {
  return {
    name: 'shiki',
    type: 'code-highlighter',
    getThemes: () => [LIGHT_SHIKI_THEME, DARK_SHIKI_THEME],
    getSupportedLanguages: () => SUPPORTED_SHIKI_LANGS,
    supportsLanguage: (language: BundledLanguage) => {
      const normalized = normalizeShikiLanguage(String(language));
      return normalized !== 'text';
    },
    highlight(
      options: HighlightOptions,
      callback?: (result: HighlightResult) => void,
    ): HighlightResult | null {
      const lang = normalizeShikiLanguage(String(options.language ?? 'text'));
      if (lang === 'text') {
        return null;
      }

      const lightTheme =
        typeof options.themes?.[0] === 'string' ? options.themes[0] : LIGHT_SHIKI_THEME;
      const darkTheme =
        typeof options.themes?.[1] === 'string' ? options.themes[1] : DARK_SHIKI_THEME;

      const cacheKey = `${lang}\0${lightTheme}\0${darkTheme}\0${options.code}`;
      const cached = highlightCache.get(cacheKey);
      if (cached) {
        return cached;
      }

      if (resolvedHighlighter) {
        const loadedLangs = resolvedHighlighter.getLoadedLanguages();
        const loadedThemes = resolvedHighlighter.getLoadedThemes();
        if (
          loadedLangs.includes(lang) &&
          loadedThemes.includes(lightTheme) &&
          loadedThemes.includes(darkTheme)
        ) {
          try {
            const result = tokenizeWithHighlighter(
              resolvedHighlighter,
              options.code,
              lang,
              lightTheme,
              darkTheme,
            );
            if (!options.isIncomplete) {
              setHighlightCache(cacheKey, result);
            }
            return result;
          } catch {
            return null;
          }
        }
      }

      if (!callback) {
        return null;
      }

      void (async () => {
        try {
          const highlighter = await getSharedShikiHighlighter();
          for (const themeName of [lightTheme, darkTheme]) {
            if (!highlighter.getLoadedThemes().includes(themeName)) {
              await highlighter.loadTheme(themeName as ShikiBundledTheme);
            }
          }
          if (!highlighter.getLoadedLanguages().includes(lang)) {
            let loadPromise = loadingLanguages.get(lang);
            if (!loadPromise) {
              loadPromise = highlighter
                .loadLanguage(lang as ShikiBundledLanguage)
                .finally(() => {
                  loadingLanguages.delete(lang);
                });
              loadingLanguages.set(lang, loadPromise);
            }
            await loadPromise;
          }
          const result = tokenizeWithHighlighter(
            highlighter,
            options.code,
            lang,
            lightTheme,
            darkTheme,
          );
          if (!options.isIncomplete) {
            setHighlightCache(cacheKey, result);
          }
          callback(result);
        } catch {
          // Gracefully keep plain-text fallback on unsupported grammars.
        }
      })();

      return null;
    },
  };
}

const STREAMDOWN_PLUGINS: PluginConfig = {
  code: createTinaShikiPlugin(),
};

async function copyPlainText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback
    }
  }
  if (typeof document === 'undefined') return false;
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

type TableColumnAlignment = 'left' | 'center' | 'right' | null;

function wrapInlineCodeForMarkdown(rawCode: string): string {
  const normalized = rawCode.replace(/\r?\n/g, ' ');
  const backtickRuns = normalized.match(/`+/g);
  const maxRun = backtickRuns
    ? backtickRuns.reduce((max, run) => Math.max(max, run.length), 0)
    : 0;
  const fence = '`'.repeat(maxRun + 1);
  const needsPadding =
    normalized.startsWith('`') ||
    normalized.endsWith('`') ||
    (normalized.startsWith(' ') && normalized.endsWith(' ') && normalized.trim().length > 0);
  return needsPadding ? `${fence} ${normalized} ${fence}` : `${fence}${normalized}${fence}`;
}

function serializeCellNodeToMarkdown(node: Node): string {
  if (node.nodeType === 3) {
    return (node.textContent ?? '').replace(/\r?\n+/g, ' ');
  }
  if (node.nodeType !== 1) {
    return '';
  }
  const el = node as HTMLElement;
  const tag = el.tagName.toUpperCase();
  if (tag === 'CODE') {
    return wrapInlineCodeForMarkdown(el.textContent ?? '');
  }
  if (tag === 'BR') {
    return '<br>';
  }
  let out = '';
  for (const child of Array.from(el.childNodes)) {
    out += serializeCellNodeToMarkdown(child);
  }
  return out;
}

function serializeTableCellToMarkdown(cell: HTMLElement): string {
  let raw = '';
  for (const child of Array.from(cell.childNodes)) {
    raw += serializeCellNodeToMarkdown(child);
  }
  return raw
    .replace(/\s*\r?\n\s*/g, ' ')
    .trim()
    .replace(/\|/g, '\\|');
}

function detectCellAlignment(cell: HTMLElement | undefined): TableColumnAlignment {
  if (!cell) return null;
  const attr = (cell.getAttribute('align') ?? '').trim().toLowerCase();
  const styleAlign = (cell.style?.textAlign ?? '').trim().toLowerCase();
  const value = attr || styleAlign;
  if (value === 'center') return 'center';
  if (value === 'right') return 'right';
  if (value === 'left') return 'left';
  return null;
}

function alignmentToSeparator(align: TableColumnAlignment): string {
  if (align === 'center') return ':---:';
  if (align === 'right') return '---:';
  if (align === 'left') return ':---';
  return '---';
}

/**
 * Serializes a rendered HTML table into GFM Markdown while preserving column
 * alignment (`:---`, `:---:`, `---:`) and inline code backticks (`` `code` ``).
 */
export function serializeHtmlTableToMarkdown(tableEl: HTMLTableElement): string {
  const theadRow = tableEl.querySelector('thead tr');
  const allRows = Array.from(tableEl.querySelectorAll('tr'));
  const headerRow = theadRow ?? allRows[0] ?? null;
  if (!headerRow) return '';

  const headerCells = Array.from(headerRow.children).filter(
    (c): c is HTMLElement => c.tagName === 'TH' || c.tagName === 'TD',
  );
  if (headerCells.length === 0) return '';

  const bodyRows = Array.from(tableEl.querySelectorAll('tbody tr'));
  const effectiveBodyRows =
    bodyRows.length > 0
      ? bodyRows
      : allRows.filter((row) => row !== headerRow);

  const firstBodyCells = effectiveBodyRows[0]
    ? Array.from(effectiveBodyRows[0].children).filter(
        (c): c is HTMLElement => c.tagName === 'TD' || c.tagName === 'TH',
      )
    : [];

  const colCount = headerCells.length;
  const headers = headerCells.map(serializeTableCellToMarkdown);
  const separators = headerCells.map((cell, idx) =>
    alignmentToSeparator(detectCellAlignment(cell) ?? detectCellAlignment(firstBodyCells[idx])),
  );

  const lines: string[] = [
    `| ${headers.join(' | ')} |`,
    `| ${separators.join(' | ')} |`,
  ];

  for (const row of effectiveBodyRows) {
    const cells = Array.from(row.children).filter(
      (c): c is HTMLElement => c.tagName === 'TD' || c.tagName === 'TH',
    );
    const serialized: string[] = [];
    for (let i = 0; i < colCount; i += 1) {
      serialized.push(cells[i] ? serializeTableCellToMarkdown(cells[i]!) : '');
    }
    lines.push(`| ${serialized.join(' | ')} |`);
  }

  return lines.join('\n');
}

type TableProps = ComponentProps<'table'> & { node?: unknown };

function MarkdownTable({ children, className, node: _node, ...rest }: TableProps) {
  const tableRef = useRef<HTMLTableElement | null>(null);
  const timerRef = useRef<number | null>(null);
  const [copiedFormat, setCopiedFormat] = useState<'md' | 'csv' | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const handleCopy = async (format: 'md' | 'csv') => {
    const tableEl = tableRef.current;
    if (!tableEl) return;
    const payload =
      format === 'csv'
        ? tableDataToCSV(extractTableDataFromElement(tableEl))
        : serializeHtmlTableToMarkdown(tableEl);
    const ok = await copyPlainText(payload);
    if (ok) {
      setCopiedFormat(format);
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      timerRef.current = window.setTimeout(() => {
        setCopiedFormat(null);
      }, 1800);
    }
  };

  return (
    <div
      data-testid="markdown-table-wrapper"
      data-streamdown="table-wrapper"
      className="tina-md-table-wrapper group/table w-full max-w-full min-w-0"
    >
      <div className="mb-1 flex h-6 items-center justify-end">
        <div
          data-testid="markdown-table-toolbar"
          className="pointer-events-none inline-flex items-center gap-0.5 rounded-md border border-[var(--table-border)] bg-[var(--bg-elevated)]/95 p-0.5 shadow-[var(--shadow-card)] opacity-0 transition-opacity duration-150 group-hover/table:pointer-events-auto group-hover/table:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100"
        >
          <button
            type="button"
            data-testid="markdown-table-copy-md"
            aria-label="复制为 Markdown 表格"
            title="复制 Markdown"
            onClick={() => void handleCopy('md')}
            className="inline-flex h-5 items-center gap-1 rounded-[4px] px-1.5 text-[11px] font-medium text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink transition-colors"
          >
            {copiedFormat === 'md' ? (
              <Check size={12} strokeWidth={2} className="text-done" />
            ) : (
              <Copy size={12} strokeWidth={1.6} />
            )}
            <span>{copiedFormat === 'md' ? '已复制' : 'MD'}</span>
          </button>
          <button
            type="button"
            data-testid="markdown-table-copy-csv"
            aria-label="复制为 CSV"
            title="复制 CSV"
            onClick={() => void handleCopy('csv')}
            className="inline-flex h-5 items-center gap-1 rounded-[4px] px-1.5 text-[11px] font-medium text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink transition-colors"
          >
            {copiedFormat === 'csv' ? (
              <Check size={12} strokeWidth={2} className="text-done" />
            ) : (
              <TableIcon size={12} strokeWidth={1.6} />
            )}
            <span>{copiedFormat === 'csv' ? '已复制' : 'CSV'}</span>
          </button>
        </div>
      </div>

      <div
        data-testid="markdown-table-scroll"
        className="tina-md-table-scroll w-full max-w-full min-w-0"
      >
        <table
          ref={tableRef}
          data-streamdown="table"
          className={`tina-md-table ${className ?? ''}`.trim()}
          {...rest}
        >
          {children}
        </table>
      </div>
    </div>
  );
}

const MarkdownSessionContext = createContext<string | undefined>(undefined);
const MarkdownBaseDirContext = createContext<string | undefined>(undefined);

/**
 * Converts a `file://` (or internal `tina-file://` passthrough) URL (including
 * URL-encoded UTF-8 / CJK paths and optional `#L10-L20` line-range fragments)
 * into a local filesystem path.
 */
export function parseFileUrlToLocalPath(href: string | undefined | null): string | null {
  if (!href) return null;
  const trimmed = href.trim();
  if (!/^(?:file|tina-file):\/\//i.test(trimmed)) return null;
  const normalizedHref = trimmed.replace(/^tina-file:\/\//i, 'file://');

  const decodeSafe = (value: string): string => {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  };

  try {
    const parsed = new URL(normalizedHref);
    if (parsed.protocol !== 'file:') return null;
    const rawPath =
      parsed.hostname && parsed.hostname.toLowerCase() !== 'localhost'
        ? `/${parsed.hostname}${parsed.pathname}`
        : parsed.pathname;
    let decoded = decodeSafe(rawPath);
    if (/^\/[a-zA-Z]:\//.test(decoded)) {
      decoded = decoded.slice(1);
    }
    return decoded || null;
  } catch {
    const withoutScheme = normalizedHref
      .replace(/^file:\/\/(?:localhost)?/i, '')
      .replace(/[?#].*$/, '');
    let decoded = decodeSafe(withoutScheme);
    if (/^\/[a-zA-Z]:\//.test(decoded)) {
      decoded = decoded.slice(1);
    }
    return decoded || null;
  }
}

/**
 * Converts an absolute local file path into a standards-compliant `file://` URL.
 */
export function toLocalFileUrl(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  const prefixed = normalized.startsWith('/') ? normalized : `/${normalized}`;
  return `file://${encodeURI(prefixed)}`;
}

/**
 * Opens an external URL (`http://`, `https://`, or local `.html` `file://`) in
 * the system default browser via Electron's `window.tina.openExternal` bridge,
 * falling back to `window.open` in browser mode.
 */
export function openExternalUrl(url: string): void {
  if (typeof window === 'undefined') return;
  if (window.tina?.openExternal) {
    void window.tina.openExternal(url);
    return;
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

type AnchorProps = ComponentProps<'a'> & { node?: unknown };

function MarkdownLink({
  href,
  children,
  className,
  node: _node,
  onClick,
  ...rest
}: AnchorProps) {
  const store = useOptionalTinaStore();
  const contextSessionId = useContext(MarkdownSessionContext);
  const contextBaseDir = useContext(MarkdownBaseDirContext);
  const effectiveSessionId = contextSessionId ?? store?.activeSessionId ?? undefined;
  const effectiveBaseDir = (() => {
    if (contextBaseDir) return contextBaseDir;
    if (!store || !effectiveSessionId) return undefined;
    const sess = store.sessions.find((s) => s.id === effectiveSessionId);
    if (!sess) return undefined;
    if (sess.worktreePath) return sess.worktreePath;
    if (sess.repoPath) return sess.repoPath;
    if (sess.projectId) {
      return store.projects.find((p) => p.id === sess.projectId)?.rootPath;
    }
    return undefined;
  })();

  if (!href || href === 'streamdown:incomplete-link') {
    return (
      <a
        href={href}
        onClick={(e) => {
          e.preventDefault();
          onClick?.(e);
        }}
        className={className}
        {...rest}
      >
        {children}
      </a>
    );
  }

  const localFilePath = parseFileUrlToLocalPath(href);
  if (localFilePath) {
    const displayHref = href.trim().replace(/^tina-file:\/\//i, 'file://');
    const fileName =
      localFilePath.split(/[\\/]/).filter(Boolean).pop() ?? localFilePath;
    const isAbsoluteLocalPath =
      localFilePath.startsWith('/') ||
      /^[a-zA-Z]:[\\/]/.test(localFilePath) ||
      localFilePath.startsWith('\\\\');
    const handleFileClick = (e: MouseEvent<HTMLAnchorElement>) => {
      e.preventDefault();
      onClick?.(e);
      store?.openPreview({
        kind: 'file',
        path: localFilePath,
        ...(!isAbsoluteLocalPath && effectiveBaseDir ? { baseDir: effectiveBaseDir } : {}),
        sessionId: effectiveSessionId,
        title: fileName,
      });
    };
    return (
      <a
        href={displayHref}
        data-link-kind="file"
        data-file-path={localFilePath}
        title={localFilePath}
        onClick={handleFileClick}
        className={`cursor-pointer break-all font-medium text-accent underline decoration-accent/55 underline-offset-2 hover:decoration-accent ${className ?? ''}`.trim()}
        {...rest}
      >
        {children}
      </a>
    );
  }

  if (/^https?:\/\//i.test(href.trim())) {
    const targetUrl = href.trim();
    const handleExternalClick = (e: MouseEvent<HTMLAnchorElement>) => {
      e.preventDefault();
      onClick?.(e);
      openExternalUrl(targetUrl);
    };
    return (
      <a
        href={targetUrl}
        data-link-kind="external"
        target="_blank"
        rel="noopener noreferrer"
        onClick={handleExternalClick}
        className={`cursor-pointer break-all font-medium text-accent underline decoration-accent/55 underline-offset-2 hover:decoration-accent ${className ?? ''}`.trim()}
        {...rest}
      >
        {children}
      </a>
    );
  }

  return (
    <a href={href} onClick={onClick} className={className} {...rest}>
      {children}
    </a>
  );
}

// Preserve `file://` anchor hrefs across rehype-sanitize & rehype-harden by
// rewriting `<a href="file://...">` to internal `tina-file://...` before hardening,
// while keeping all XSS / javascript: / data: protections 100% intact.
interface HastLikeNode {
  type?: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastLikeNode[];
}

function rehypePreserveFileLinks() {
  const walk = (node: HastLikeNode | undefined): void => {
    if (!node) return;
    if (
      node.type === 'element' &&
      node.tagName === 'a' &&
      node.properties &&
      typeof node.properties['href'] === 'string' &&
      /^file:\/\//i.test(node.properties['href'].trim())
    ) {
      node.properties['href'] = node.properties['href']
        .trim()
        .replace(/^file:\/\//i, 'tina-file://');
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        walk(child);
      }
    }
  };
  return (tree: HastLikeNode) => {
    walk(tree);
  };
}

const STREAMDOWN_REHYPE_PLUGINS = (() => {
  const plugins = Object.values(defaultRehypePlugins);
  const sanitizeTuple = defaultRehypePlugins['sanitize'];
  const transformed = plugins.map((p) => {
    if (p === sanitizeTuple && Array.isArray(sanitizeTuple) && sanitizeTuple.length >= 2) {
      const [sanitizeFn, schema] = sanitizeTuple as [unknown, Record<string, unknown>];
      const protocols =
        (schema?.['protocols'] as Record<string, unknown> | undefined) ?? {};
      const hrefProtocols = Array.isArray(protocols['href'])
        ? (protocols['href'] as string[])
        : ['http', 'https', 'mailto', 'tel', 'streamdown'];
      const extendedSchema = {
        ...schema,
        protocols: {
          ...protocols,
          href: hrefProtocols.includes('tina-file')
            ? hrefProtocols
            : [...hrefProtocols, 'tina-file'],
        },
      };
      return [sanitizeFn, extendedSchema] as typeof p;
    }
    return p;
  });
  return [rehypePreserveFileLinks as (typeof transformed)[number], ...transformed];
})();

const MARKDOWN_COMPONENTS: Components = {
  a: MarkdownLink,
  table: MarkdownTable,
};

const STREAMDOWN_CONTROLS = {
  table: false,
  code: { copy: true, download: false },
} as const;

const STREAMDOWN_LINK_SAFETY = {
  enabled: false,
} as const;

interface MarkdownContentProps {
  content: string;
  isAnimating?: boolean;
  theme?: ThemeMode;
  sessionId?: string;
  baseDir?: string;
  compact?: boolean;
  className?: string;
}

/**
 * Streaming-safe Markdown renderer built on Vercel's `streamdown` with
 * dual-theme Shiki syntax highlighting, commercial-grade horizontal-scrolling
 * GFM tables, unified `http(s)://` external browser & `file://` Preview Split Pane
 * link routing, and Warm Paper / Graphite tokens.
 */
export const MarkdownContent = memo(function MarkdownContent({
  content,
  isAnimating = false,
  theme,
  sessionId,
  baseDir,
  compact = false,
  className = '',
}: MarkdownContentProps) {
  const shikiTheme = useMemo<
    [
      typeof LIGHT_SHIKI_THEME | typeof DARK_SHIKI_THEME,
      typeof LIGHT_SHIKI_THEME | typeof DARK_SHIKI_THEME,
    ]
  >(() => {
    if (theme === 'dark') {
      return [DARK_SHIKI_THEME, DARK_SHIKI_THEME];
    }
    if (theme === 'light') {
      return [LIGHT_SHIKI_THEME, LIGHT_SHIKI_THEME];
    }
    return [LIGHT_SHIKI_THEME, DARK_SHIKI_THEME];
  }, [theme]);

  return (
    <MarkdownSessionContext.Provider value={sessionId}>
      <MarkdownBaseDirContext.Provider value={baseDir}>
        <div
          data-markdown-theme={theme ?? 'auto'}
          className={`tina-prose ${compact ? 'tina-prose-compact ' : ''}w-full min-w-0 max-w-full overflow-x-hidden break-words ${className}`.trim()}
        >
          <Streamdown
            isAnimating={isAnimating}
            plugins={STREAMDOWN_PLUGINS}
            rehypePlugins={STREAMDOWN_REHYPE_PLUGINS}
            shikiTheme={shikiTheme}
            components={MARKDOWN_COMPONENTS}
            controls={STREAMDOWN_CONTROLS}
            linkSafety={STREAMDOWN_LINK_SAFETY}
            tableMaxHeight={0}
          >
            {content}
          </Streamdown>
        </div>
      </MarkdownBaseDirContext.Provider>
    </MarkdownSessionContext.Provider>
  );
});

interface ShikiCodeBlockProps {
  code: string;
  language?: string | null;
  theme: ThemeMode;
}

/**
 * Shiki-powered syntax highlighter for the Preview Split Pane file viewer.
 * Falls back immediately to crisp plain-text monospace while async highlighting
 * resolves (or in environments without WASM/Shiki languages).
 */
export function ShikiCodeBlock({ code, language, theme }: ShikiCodeBlockProps) {
  const [highlightedHtml, setHighlightedHtml] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const lang = normalizeShikiLanguage(language ?? 'text');
    const shikiTheme = theme === 'dark' ? DARK_SHIKI_THEME : LIGHT_SHIKI_THEME;

    void (async () => {
      try {
        const highlighter = await getSharedShikiHighlighter();
        if (lang !== 'text' && !highlighter.getLoadedLanguages().includes(lang)) {
          let loadPromise = loadingLanguages.get(lang);
          if (!loadPromise) {
            loadPromise = highlighter
              .loadLanguage(lang as ShikiBundledLanguage)
              .finally(() => {
                loadingLanguages.delete(lang);
              });
            loadingLanguages.set(lang, loadPromise);
          }
          await loadPromise;
        }
        const html = highlighter.codeToHtml(code, {
          lang: lang as ShikiBundledLanguage,
          theme: shikiTheme,
        });
        if (!cancelled) {
          setHighlightedHtml(html);
        }
      } catch {
        if (!cancelled) {
          setHighlightedHtml(null);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [code, language, theme]);

  if (highlightedHtml) {
    return (
      <div
        className="overflow-auto rounded-md text-[12.5px] leading-[1.55] font-mono [&_pre]:m-0 [&_pre]:p-3.5 [&_pre]:!bg-transparent"
        // Shiki output is generated locally from file text without executing user HTML.
        dangerouslySetInnerHTML={{ __html: highlightedHtml }}
      />
    );
  }

  return (
    <pre className="m-0 overflow-auto p-3.5 font-mono text-[12.5px] leading-[1.55] text-ink whitespace-pre">
      <code>{code}</code>
    </pre>
  );
}
