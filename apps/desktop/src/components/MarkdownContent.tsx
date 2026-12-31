import { memo, useEffect, useRef, useState, type ComponentProps } from 'react';
import {
  Streamdown,
  extractTableDataFromElement,
  tableDataToCSV,
  tableDataToMarkdown,
  type Components,
} from 'streamdown';
import { Check, Copy, Table as TableIcon } from 'lucide-react';
import { codeToHtml } from 'shiki';
import type { ThemeMode } from '@tina/core';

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
      className="tina-md-table-wrapper group/table"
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

      <div data-testid="markdown-table-scroll" className="tina-md-table-scroll">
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
 * commercial-grade horizontal-scrolling GFM tables and Warm Paper / Graphite tokens.
 */
export const MarkdownContent = memo(function MarkdownContent({
  content,
  isAnimating = false,
  className = '',
}: MarkdownContentProps) {
  return (
    <div className={`tina-prose ${className}`.trim()}>
      <Streamdown
        isAnimating={isAnimating}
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
    const lang = language || 'text';
    const shikiTheme = theme === 'dark' ? 'github-dark-default' : 'github-light-default';

    void codeToHtml(code, {
      lang,
      theme: shikiTheme,
    })
      .then((html) => {
        if (!cancelled) {
          setHighlightedHtml(html);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setHighlightedHtml(null);
        }
      });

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
