import { memo, useEffect, useMemo, useRef, useState, type ComponentProps } from 'react';
import {
  Streamdown,
  extractTableDataFromElement,
  tableDataToCSV,
  tableDataToMarkdown,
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
    const data = extractTableDataFromElement(tableEl);
    const payload =
      format === 'csv' ? tableDataToCSV(data) : tableDataToMarkdown(data);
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
      <div
        data-testid="markdown-table-toolbar"
        className="pointer-events-none absolute right-2 top-1.5 z-10 flex items-center gap-0.5 rounded-md border border-[var(--table-border)] bg-[var(--bg-elevated)]/95 p-0.5 shadow-[var(--shadow-card)] opacity-0 transition-opacity duration-150 group-hover/table:pointer-events-auto group-hover/table:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100"
      >
        <button
          type="button"
          data-testid="markdown-table-copy-md"
          aria-label="Copy table as Markdown"
          title="Copy Markdown"
          onClick={() => void handleCopy('md')}
          className="inline-flex h-6 items-center gap-1 rounded-[4px] px-1.5 text-[11px] font-medium text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink transition-colors"
        >
          {copiedFormat === 'md' ? (
            <Check size={12} strokeWidth={2} className="text-done" />
          ) : (
            <Copy size={12} strokeWidth={1.6} />
          )}
          <span>{copiedFormat === 'md' ? 'Copied' : 'MD'}</span>
        </button>
        <button
          type="button"
          data-testid="markdown-table-copy-csv"
          aria-label="Copy table as CSV"
          title="Copy CSV"
          onClick={() => void handleCopy('csv')}
          className="inline-flex h-6 items-center gap-1 rounded-[4px] px-1.5 text-[11px] font-medium text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink transition-colors"
        >
          {copiedFormat === 'csv' ? (
            <Check size={12} strokeWidth={2} className="text-done" />
          ) : (
            <TableIcon size={12} strokeWidth={1.6} />
          )}
          <span>{copiedFormat === 'csv' ? 'Copied' : 'CSV'}</span>
        </button>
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

const MARKDOWN_COMPONENTS: Components = {
  table: MarkdownTable,
};

const STREAMDOWN_CONTROLS = {
  table: false,
  code: { copy: true, download: false },
} as const;

interface MarkdownContentProps {
  content: string;
  isAnimating?: boolean;
  theme?: ThemeMode;
  className?: string;
}

/**
 * Streaming-safe Markdown renderer built on Vercel's `streamdown` with
 * dual-theme Shiki syntax highlighting, commercial-grade horizontal-scrolling
 * GFM tables, and Warm Paper / Graphite tokens.
 */
export const MarkdownContent = memo(function MarkdownContent({
  content,
  isAnimating = false,
  theme,
  className = '',
}: MarkdownContentProps) {
  const shikiTheme = useMemo<[typeof LIGHT_SHIKI_THEME | typeof DARK_SHIKI_THEME, typeof LIGHT_SHIKI_THEME | typeof DARK_SHIKI_THEME]>(() => {
    if (theme === 'dark') {
      return [DARK_SHIKI_THEME, DARK_SHIKI_THEME];
    }
    if (theme === 'light') {
      return [LIGHT_SHIKI_THEME, LIGHT_SHIKI_THEME];
    }
    return [LIGHT_SHIKI_THEME, DARK_SHIKI_THEME];
  }, [theme]);

  return (
    <div
      data-markdown-theme={theme ?? 'auto'}
      className={`tina-prose w-full min-w-0 max-w-full overflow-x-hidden break-words ${className}`.trim()}
    >
      <Streamdown
        isAnimating={isAnimating}
        plugins={STREAMDOWN_PLUGINS}
        shikiTheme={shikiTheme}
        components={MARKDOWN_COMPONENTS}
        controls={STREAMDOWN_CONTROLS}
        tableMaxHeight={0}
      >
        {content}
      </Streamdown>
    </div>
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
