"use client";

import {
  IconBold,
  IconCode,
  IconH2,
  IconItalic,
  IconLink,
  IconList,
  IconListNumbers,
  IconQuote,
} from "@tabler/icons-react";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { MarkdownView } from "./markdown";

type Wrap = { kind: "wrap"; before: string; after: string; placeholder: string };
type Prefix = { kind: "prefix"; prefix: string };

const TOOLS: { label: string; icon: typeof IconBold; op: Wrap | Prefix }[] = [
  { label: "Bold", icon: IconBold, op: { kind: "wrap", before: "**", after: "**", placeholder: "bold text" } },
  { label: "Italic", icon: IconItalic, op: { kind: "wrap", before: "_", after: "_", placeholder: "italic text" } },
  { label: "Heading", icon: IconH2, op: { kind: "prefix", prefix: "## " } },
  { label: "Bulleted list", icon: IconList, op: { kind: "prefix", prefix: "- " } },
  { label: "Numbered list", icon: IconListNumbers, op: { kind: "prefix", prefix: "1. " } },
  { label: "Quote", icon: IconQuote, op: { kind: "prefix", prefix: "> " } },
  { label: "Code", icon: IconCode, op: { kind: "wrap", before: "`", after: "`", placeholder: "code" } },
  { label: "Link", icon: IconLink, op: { kind: "wrap", before: "[", after: "](https://)", placeholder: "link text" } },
];

/**
 * Plain textarea with a small Markdown toolbar and a preview. The preview
 * uses the same safe renderer as the saved text. Keyboard users can reach
 * every toolbar button with Tab; the textarea keeps normal editing keys.
 */
export function MarkdownEditor({
  id,
  value,
  onChange,
  maxLength,
  rows = 8,
  disabled,
  invalid,
  ariaDescribedBy,
}: {
  id: string;
  value: string;
  onChange: (v: string) => void;
  maxLength: number;
  rows?: number;
  disabled?: boolean;
  invalid?: boolean;
  ariaDescribedBy?: string;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [mode, setMode] = useState<"write" | "preview">("write");

  function apply(op: Wrap | Prefix) {
    const el = ref.current;
    if (!el) return;
    const start = el.selectionStart;
    const end = el.selectionEnd;
    let next: string;
    let selStart: number;
    let selEnd: number;
    if (op.kind === "wrap") {
      const selected = value.slice(start, end) || op.placeholder;
      next = value.slice(0, start) + op.before + selected + op.after + value.slice(end);
      selStart = start + op.before.length;
      selEnd = selStart + selected.length;
    } else {
      const lineStart = value.lastIndexOf("\n", start - 1) + 1;
      const block = value.slice(lineStart, end);
      const prefixed = block
        .split("\n")
        .map((l) => op.prefix + l)
        .join("\n");
      next = value.slice(0, lineStart) + prefixed + value.slice(end);
      selStart = lineStart;
      selEnd = lineStart + prefixed.length;
    }
    if (next.length > maxLength) return;
    onChange(next);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(selStart, selEnd);
    });
  }

  return (
    <div className="rounded-md border">
      <div className="flex flex-wrap items-center gap-1 border-b p-1">
        <div role="tablist" aria-label="Editor mode" className="mr-2 flex gap-1">
          <Button
            type="button"
            role="tab"
            aria-selected={mode === "write"}
            size="sm"
            variant={mode === "write" ? "secondary" : "ghost"}
            onClick={() => setMode("write")}
          >
            Write
          </Button>
          <Button
            type="button"
            role="tab"
            aria-selected={mode === "preview"}
            size="sm"
            variant={mode === "preview" ? "secondary" : "ghost"}
            onClick={() => setMode("preview")}
          >
            Preview
          </Button>
        </div>
        {mode === "write" &&
          TOOLS.map((t) => (
            <Button
              key={t.label}
              type="button"
              size="icon"
              variant="ghost"
              className="size-8"
              aria-label={t.label}
              title={t.label}
              disabled={disabled}
              onClick={() => apply(t.op)}
            >
              <t.icon className="size-4" aria-hidden />
            </Button>
          ))}
      </div>
      {mode === "write" ? (
        <Textarea
          ref={ref}
          id={id}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          rows={rows}
          maxLength={maxLength}
          disabled={disabled}
          aria-invalid={invalid}
          aria-describedby={ariaDescribedBy}
          className="rounded-none border-0 font-mono text-sm shadow-none focus-visible:ring-0"
        />
      ) : (
        <div className="min-h-32 p-3">
          {value.trim() ? (
            <MarkdownView source={value} />
          ) : (
            <p className="text-sm text-muted-foreground">Nothing to preview.</p>
          )}
        </div>
      )}
      <div className="flex justify-between border-t px-3 py-1 text-xs text-muted-foreground">
        <span>Markdown supported. HTML is not rendered and images are not loaded.</span>
        <span>
          {value.length.toLocaleString()} / {maxLength.toLocaleString()}
        </span>
      </div>
    </div>
  );
}
