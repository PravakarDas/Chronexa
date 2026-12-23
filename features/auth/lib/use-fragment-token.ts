"use client";

import { useSyncExternalStore } from "react";

// Reads a single-use token from the URL fragment (#token=…) once, then
// removes it from the address bar and the session history entry with
// history.replaceState, so it cannot be bookmarked, synced, shared from the
// address bar or read back by later scripts. The token is kept in memory
// only. Fragments are never sent to a server, so the token is not in access
// logs or Referer headers either.

const TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;

let captured: string | null | undefined;

function capture(): string | null {
  if (captured !== undefined) return captured;
  const hash = window.location.hash;
  const params = new URLSearchParams(
    hash.startsWith("#") ? hash.slice(1) : hash,
  );
  const raw = params.get("token");
  captured = raw && TOKEN_RE.test(raw) ? raw : null;
  if (hash) {
    window.history.replaceState(
      window.history.state,
      "",
      window.location.pathname + window.location.search,
    );
  }
  return captured;
}

// A second link opened in the same tab only changes the fragment, without
// loading the page again: read the new token then.
function subscribe(onChange: () => void) {
  const onHashChange = () => {
    captured = undefined;
    onChange();
  };
  window.addEventListener("hashchange", onHashChange);
  return () => window.removeEventListener("hashchange", onHashChange);
}

/**
 * undefined while rendering on the server or before hydration; then the
 * token, or null when the link carried none.
 */
export function useFragmentToken(): string | null | undefined {
  return useSyncExternalStore(subscribe, capture, () => undefined);
}

/** Drops the in-memory copy after the token has been used. */
export function forgetFragmentToken() {
  captured = null;
}
