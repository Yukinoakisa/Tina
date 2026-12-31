import { memo, useEffect, useState } from 'react';
import { Streamdown } from 'streamdown';
import { codeToHtml } from 'shiki';
import type { ThemeMode } from '@tina/core';

interface MarkdownContentProps {
  content: string;
  isAnimating?: boolean;
  theme?: ThemeMode;
  className?: string;
}

/**
 * Streaming-safe Markdown renderer built on Vercel's `streamdown`.
 */
export const MarkdownContent = memo(function MarkdownContent({
  content,
  isAnimating = false,
  className = '',
}: MarkdownContentProps) {
  return (
    <div className={`tina-prose ${className}`}>
      <Streamdown isAnimating={isAnimating}>{content}</Streamdown>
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
