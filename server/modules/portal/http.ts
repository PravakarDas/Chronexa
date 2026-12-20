// Public client portal endpoints, under /portal so the portal cookie reaches
// them (its path is /portal):
//   POST /portal/api/login   { email }  → always the same answer
//   POST /portal/api/verify  { token }  → uses the link, sets the cookie
//   POST /portal/api/logout             → ends this session, clears the cookie
// All need this site's Origin. Tokens travel only in a JSON body and in the
// HttpOnly cookie. Nothing here reads a staff session.
import "server-only";
import { db } from "@/db";
import { emailAddressSchema } from "@/lib/validation/common";
import type { AuditContext } from "@/server/core/audit/schema";
import { checkCaller, json, readJson } from "@/server/core/public-endpoint";
import { ipNetwork } from "@/server/core/trusted-proxy";
import { portalCookie, portalCookieFrom } from "./cookie";
import {
  cleanUpPortalLogins,
  consumeLoginToken,
  requestLoginLink,
} from "./login-service";
import { consumePortalRateLimit, portalRateKey } from "./rate-limit";
import {
  endPortalSession,
  portalHome,
  readPortalSession,
} from "./session-service";

export const LOGIN_IP_RULE = { windowSeconds: 15 * 60, max: 20 };
export const VERIFY_IP_RULE = { windowSeconds: 15 * 60, max: 10 };

export const INVALID_LINK_MESSAGE =
  "This login link is invalid or has expired. Request a new one.";

const internal = () =>
  json(
    { code: "INTERNAL", message: "Something went wrong. Please try again." },
    500,
  );

/** Code only: database error details can contain column values. */
function logFailure(endpoint: string, e: unknown) {
  const err = e as {
    code?: unknown;
    cause?: { code?: unknown };
    name?: string;
  };
  const code = err?.cause?.code ?? err?.code ?? err?.name ?? "unknown";
  console.error(
    `[portal] ${endpoint} failed (code ${String(code).slice(0, 40)})`,
  );
}

const contextOf = (request: Request, ip: string | null): AuditContext => ({
  via: "portal",
  ip: ip ?? undefined,
  userAgent: request.headers.get("user-agent")?.slice(0, 255) ?? undefined,
});

type Guarded =
  | { ok: true; body: Record<string, unknown>; context: AuditContext }
  | { ok: false; response: Response };

async function guard(
  request: Request,
  purpose: string,
  rule: { windowSeconds: number; max: number },
): Promise<Guarded> {
  const caller = checkCaller(request);
  if (!caller.ok) return caller;
  // Without a reverse proxy (local development) all callers share one count.
  const key = portalRateKey(
    purpose,
    caller.ip ? ipNetwork(caller.ip) : "local",
  );
  if (!(await consumePortalRateLimit(db, key, rule))) {
    return {
      ok: false,
      response: json(
        {
          code: "RATE_LIMITED",
          message: "Too many attempts. Try again in a few minutes.",
        },
        429,
        { "Retry-After": String(rule.windowSeconds) },
      ),
    };
  }
  const body = await readJson(request);
  if (!body) {
    return {
      ok: false,
      response: json({ code: "VALIDATION", message: "Invalid request." }, 400),
    };
  }
  return { ok: true, body, context: contextOf(request, caller.ip) };
}

/**
 * Answers before looking the address up: `defer` (Next's after()) runs the
 * lookup and the email once the response is sent, so neither the answer nor
 * its timing shows whether the address is known.
 */
export async function handleLoginRequest(
  request: Request,
  defer: (task: () => Promise<void>) => void,
): Promise<Response> {
  try {
    const g = await guard(request, "login-ip", LOGIN_IP_RULE);
    if (!g.ok) return g.response;
    const email = emailAddressSchema.safeParse(g.body.email);
    if (!email.success) {
      return json(
        { code: "VALIDATION", message: "Enter a valid email address." },
        422,
      );
    }
    // Drops a cookie that no longer works; a live session is left alone.
    const cookie = portalCookieFrom(request);
    const stale = cookie !== undefined && !(await readPortalSession(cookie));
    defer(async () => {
      try {
        await requestLoginLink(email.data, g.context);
        await cleanUpPortalLogins();
      } catch (e) {
        logFailure("login link", e);
      }
    });
    return json(
      { ok: true },
      200,
      stale ? { "Set-Cookie": portalCookie(null) } : undefined,
    );
  } catch (e) {
    logFailure("login", e);
    return internal();
  }
}

export async function handleVerify(request: Request): Promise<Response> {
  try {
    const g = await guard(request, "verify-ip", VERIFY_IP_RULE);
    if (!g.ok) return g.response;
    const login = await consumeLoginToken(g.body.token, g.context);
    if (!login) {
      return json({ code: "INVALID_LINK", message: INVALID_LINK_MESSAGE }, 400);
    }
    // Committed above; only now does the browser get the session.
    return json({ redirectTo: portalHome(login.companies) }, 200, {
      "Set-Cookie": portalCookie(login.sessionToken),
    });
  } catch (e) {
    logFailure("verify", e);
    return internal();
  }
}

export async function handleLogout(request: Request): Promise<Response> {
  try {
    const caller = checkCaller(request);
    if (!caller.ok) return caller.response;
    await endPortalSession(
      portalCookieFrom(request),
      contextOf(request, caller.ip),
    );
    return json({ ok: true }, 200, { "Set-Cookie": portalCookie(null) });
  } catch (e) {
    // The cookie stays, so signing out can be tried again.
    logFailure("logout", e);
    return internal();
  }
}
