"use client";

import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { cn } from "@/lib/utils";
import { safeMarkdownUrl } from "../lib/safe-url";

// Safe Markdown rendering for project descriptions and notes:
// - raw HTML is skipped (never rendered, never parsed into elements);
// - only http, https and mailto links survive (safeMarkdownUrl); unsafe
//   links render as plain text;
// - images are never loaded: they render as a link the reader can choose
//   to open, so no third party learns that the page was viewed;
// - links open in a new tab without referrer or opener.
const components: Components = {
  a({ href, children }) {
    const safe = href ? safeMarkdownUrl(href) : null;
    if (!safe) return <span>{children}</span>;
    return (
      <a href={safe} target="_blank" rel="noopener noreferrer nofollow ugc" referrerPolicy="no-referrer" className="underline underline-offset-4">
        {children}
      </a>
    );
  },
  img({ src, alt }) {
    const safe = typeof src === "string" ? safeMarkdownUrl(src) : null;
    const label = `Image${alt ? `: ${alt}` : ""}`;
    if (!safe) return <span className="text-muted-foreground">[{label}]</span>;
    return (
      <a href={safe} target="_blank" rel="noopener noreferrer nofollow ugc" referrerPolicy="no-referrer" className="text-muted-foreground underline underline-offset-4">
        [{label} — not loaded]
      </a>
    );
  },
  h1: ({ children }) => <h3 className="mt-4 text-lg font-semibold first:mt-0">{children}</h3>,
  h2: ({ children }) => <h4 className="mt-4 text-base font-semibold first:mt-0">{children}</h4>,
  h3: ({ children }) => <h5 className="mt-3 font-semibold first:mt-0">{children}</h5>,
  h4: ({ children }) => <h6 className="mt-3 font-medium first:mt-0">{children}</h6>,
  h5: ({ children }) => <h6 className="mt-3 font-medium first:mt-0">{children}</h6>,
  h6: ({ children }) => <h6 className="mt-3 font-medium first:mt-0">{children}</h6>,
  p: ({ children }) => <p className="my-2 first:mt-0 last:mb-0">{children}</p>,
  ul: ({ children }) => <ul className="my-2 list-disc space-y-1 pl-6">{children}</ul>,
  ol: ({ children }) => <ol className="my-2 list-decimal space-y-1 pl-6">{children}</ol>,
  blockquote: ({ children }) => <blockquote className="my-2 border-l-2 pl-3 text-muted-foreground">{children}</blockquote>,
  code: ({ children, className }) => (
    <code className={cn("rounded bg-muted px-1 py-0.5 font-mono text-xs", className)}>{children}</code>
  ),
  pre: ({ children }) => <pre className="my-2 overflow-x-auto rounded bg-muted p-3 text-xs [&>code]:bg-transparent [&>code]:p-0">{children}</pre>,
  table: ({ children }) => (
    <div className="my-2 overflow-x-auto">
      <table className="w-full border-collapse text-sm">{children}</table>
    </div>
  ),
  th: ({ children }) => <th className="border px-2 py-1 text-left font-medium">{children}</th>,
  td: ({ children }) => <td className="border px-2 py-1 align-top">{children}</td>,
  hr: () => <hr className="my-3" />,
  input: ({ checked, type }) =>
    type === "checkbox" ? <input type="checkbox" checked={!!checked} disabled readOnly className="mr-1 align-middle" /> : null,
};

export function MarkdownView({ source, className }: { source: string; className?: string }) {
  return (
    <div className={cn("break-words text-sm leading-relaxed", className)}>
      <Markdown
        remarkPlugins={[remarkGfm]}
        skipHtml
        // Links and images are filtered again in the components above.
        urlTransform={(url) => safeMarkdownUrl(url) ?? ""}
        components={components}
      >
        {source}
      </Markdown>
    </div>
  );
}
