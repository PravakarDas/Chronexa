// Public (unauthenticated) invitation endpoints, used by the /invite page:
//   POST /api/invitations/preview  { token }            → who it is for
//   POST /api/invitations/accept   { token, password }  → set password
// The token is only ever in a JSON body (never in a URL). Responses are
// no-store. Errors never include the token, its hash or database details.
import "server-only";
import { isAppError } from "@/server/core/authz/errors";
import { checkCaller, json, readJson } from "@/server/core/public-endpoint";
import {
  consumeRateLimit,
  type FixedWindowRule,
} from "@/server/core/rate-limit";
import {
  acceptInvitation,
  INVALID_INVITATION_MESSAGE,
  previewInvitation,
} from "./invitation-service";

export const PREVIEW_RULE: FixedWindowRule = { window: 60, max: 20 };
export const ACCEPT_RULE: FixedWindowRule = { window: 60, max: 5 };

type Guarded =
  | { ok: true; body: Record<string, unknown>; ip: string | null }
  | { ok: false; response: Response };

async function guard(
  request: Request,
  endpoint: string,
  rule: FixedWindowRule,
): Promise<Guarded> {
  const caller = checkCaller(request);
  if (!caller.ok) return caller;
  const { ip } = caller;
  const limit = await consumeRateLimit(`${ip ?? "local"}|${endpoint}`, rule);
  if (!limit.allowed) {
    return {
      ok: false,
      response: json(
        {
          code: "RATE_LIMITED",
          message: "Too many attempts. Try again shortly.",
        },
        429,
        { "Retry-After": String(limit.retryAfterSeconds) },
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
  return { ok: true, body, ip };
}

function logFailure(endpoint: string, e: unknown) {
  // Code only: pg error details can contain column values.
  const code =
    (e as { code?: unknown })?.code ?? (e as Error)?.name ?? "unknown";
  console.error(
    `[invitations] ${endpoint} failed (code ${String(code).slice(0, 40)})`,
  );
}

export async function handlePreview(request: Request): Promise<Response> {
  const g = await guard(request, "invitations/preview", PREVIEW_RULE);
  if (!g.ok) return g.response;
  try {
    const preview = await previewInvitation(g.body.token);
    return json(preview ? { valid: true, ...preview } : { valid: false });
  } catch (e) {
    logFailure("preview", e);
    return json({ code: "INTERNAL", message: "Something went wrong." }, 500);
  }
}

export async function handleAccept(request: Request): Promise<Response> {
  const g = await guard(request, "invitations/accept", ACCEPT_RULE);
  if (!g.ok) return g.response;
  try {
    await acceptInvitation(
      { token: g.body.token, password: g.body.password },
      {
        ip: g.ip ?? undefined,
        userAgent:
          request.headers.get("user-agent")?.slice(0, 255) ?? undefined,
      },
    );
    return json({ ok: true });
  } catch (e) {
    if (isAppError(e)) {
      if (e.code === "VALIDATION") {
        // Password issues are shown; a malformed token is just "invalid".
        const issues = (
          (e.details?.issues ?? []) as { path: string; message: string }[]
        ).filter((i) => i.path === "password");
        if (issues.length === 0) {
          return json(
            { code: "INVALID_INVITATION", message: INVALID_INVITATION_MESSAGE },
            400,
          );
        }
        return json(
          { code: "VALIDATION", message: issues[0].message, issues },
          422,
        );
      }
      return json(
        { code: "INVALID_INVITATION", message: INVALID_INVITATION_MESSAGE },
        400,
      );
    }
    logFailure("accept", e);
    return json({ code: "INTERNAL", message: "Something went wrong." }, 500);
  }
}
