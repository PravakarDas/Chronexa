// URL policy for rendered Markdown (descriptions and notes). Only absolute
// http, https and mailto URLs survive; everything else (javascript:, data:,
// vbscript:, file:, relative and protocol-relative URLs, credentials in the
// URL) is dropped. Pure function so it can be unit tested.

const ALLOWED = new Set(["http:", "https:", "mailto:"]);

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
}

export function safeMarkdownUrl(raw: string): string | null {
  const url = raw.trim();
  // Reject control characters and whitespace that browsers strip or fold.
  if (!url || /\s/.test(url) || hasControlChar(url)) return null;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (!ALLOWED.has(parsed.protocol)) return null;
  if (parsed.protocol !== "mailto:") {
    if (!parsed.hostname || parsed.username || parsed.password) return null;
  }
  return parsed.href;
}
