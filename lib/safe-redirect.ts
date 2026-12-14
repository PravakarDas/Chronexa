// Validates post-login redirect targets taken from untrusted input such as the
// `callbackUrl` query parameter. Only same-origin relative paths are allowed;
// anything else falls back to the default destination.

export const DEFAULT_LOGIN_REDIRECT = "/dashboard";

// Placeholder origin used only to parse and normalise relative paths.
const PARSE_BASE = "http://chronexa.invalid";

// Targets that must never be used as a post-login destination.
const BLOCKED_PREFIXES = ["/sign-in", "/api/"];

export function getSafeCallbackUrl(
  value: string | null | undefined,
  fallback: string = DEFAULT_LOGIN_REDIRECT,
): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) {
    return fallback;
  }

  // Must be a root-relative path. Rejects absolute URLs ("https://..."),
  // other schemes ("javascript:..."), protocol-relative URLs ("//host") and
  // backslash variants that browsers treat as "//host" ("/\host").
  if (!value.startsWith("/") || value.startsWith("//")) return fallback;
  if (value.includes("\\")) return fallback;
  // Control characters and whitespace are never valid in our paths.
  if (/[\u0000- \u007f]/.test(value)) return fallback;

  let parsed: URL;
  try {
    parsed = new URL(value, PARSE_BASE);
  } catch {
    return fallback;
  }
  if (parsed.origin !== PARSE_BASE) return fallback;

  const path = parsed.pathname;
  if (
    BLOCKED_PREFIXES.some(
      (prefix) => path === prefix.replace(/\/$/, "") || path.startsWith(prefix),
    )
  ) {
    return fallback;
  }

  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}
