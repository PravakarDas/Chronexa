// Minimal HTTP client for the security tests. Never logs cookies or passwords.
//
// The test server runs behind a "trusted proxy" (test/http/server.ts); this
// client plays that proxy, so every request carries X-Forwarded-For with the
// simulated client address (TEST-NET-3, 203.0.113.0/24, unless given).
export const DEFAULT_CLIENT_IP = "203.0.113.1";
let signInCounter = 0;
/** A distinct client address per sign-in, so ordinary tests share no rate-limit bucket. */
function nextSignInIp(): string {
  signInCounter += 1;
  return `198.18.${Math.floor(signInCounter / 250)}.${(signInCounter % 250) + 1}`;
}
export function baseUrl(): string {
  const base = process.env.HTTP_TEST_BASE_URL;
  if (!base)
    throw new Error("HTTP_TEST_BASE_URL is not set; run via `pnpm test:http`.");
  return base;
}

export interface Outcome {
  status: number;
  /** Redirect target path, if any. */
  location: string | null;
}

/** GET without following redirects. */
export async function get(path: string, cookie = ""): Promise<Response> {
  return fetch(baseUrl() + path, {
    headers: {
      "x-forwarded-for": DEFAULT_CLIENT_IP,
      ...(cookie ? { cookie } : {}),
    },
    redirect: "manual",
  });
}

export async function outcome(path: string, cookie = ""): Promise<Outcome> {
  const r = await get(path, cookie);
  await r.arrayBuffer();
  const loc = r.headers.get("location");
  return {
    status: r.status,
    location: loc ? new URL(loc, baseUrl()).pathname : null,
  };
}

/** "200", "404", or "→/path" for redirects. */
export async function summary(path: string, cookie = ""): Promise<string> {
  const o = await outcome(path, cookie);
  return o.status >= 300 && o.status < 400
    ? `→${o.location}`
    : String(o.status);
}

export async function html(path: string, cookie: string): Promise<string> {
  const r = await get(path, cookie);
  if (r.status !== 200) throw new Error(`GET ${path} → ${r.status}`);
  return r.text();
}

export function postJson(
  path: string,
  body: unknown,
  cookie = "",
  /** Extra headers; X-Forwarded-For defaults to DEFAULT_CLIENT_IP. Null removes a header. */
  headers: Record<string, string | null> = {},
): Promise<Response> {
  const merged: Record<string, string | null> = {
    "content-type": "application/json",
    origin: baseUrl(),
    "x-forwarded-for": DEFAULT_CLIENT_IP,
    ...(cookie ? { cookie } : {}),
    ...headers,
  };
  return fetch(baseUrl() + path, {
    method: "POST",
    headers: Object.fromEntries(
      Object.entries(merged).filter(
        (e): e is [string, string] => e[1] !== null,
      ),
    ),
    body: JSON.stringify(body),
    redirect: "manual",
  });
}

/**
 * Signs in with email and password and returns the session cookie header.
 * Better Auth rate-limits sign-in in production mode, so 429 responses are
 * retried after the server's X-Retry-After delay.
 */
export async function signIn(email: string, password: string): Promise<string> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const r = await postJson(
      "/api/auth/sign-in/email",
      { email, password },
      "",
      { "x-forwarded-for": nextSignInIp() },
    );
    if (r.status === 429) {
      const wait = Number(r.headers.get("x-retry-after") ?? "5");
      await r.arrayBuffer();
      await new Promise((res) =>
        setTimeout(res, (Number.isFinite(wait) ? wait : 5) * 1000 + 250),
      );
      continue;
    }
    await r.arrayBuffer();
    if (r.status !== 200)
      throw new Error(`Sign-in failed with status ${r.status}`);
    const cookie = r.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    if (!cookie.includes("session_token"))
      throw new Error("Sign-in returned no session cookie");
    return cookie;
  }
  throw new Error("Sign-in still rate limited after retries");
}

export async function signOut(cookie: string): Promise<void> {
  const r = await postJson("/api/auth/sign-out", {}, cookie);
  await r.arrayBuffer();
  if (r.status !== 200)
    throw new Error(`Sign-out failed with status ${r.status}`);
}
