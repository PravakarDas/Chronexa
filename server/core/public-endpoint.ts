// Guards shared by the public (unauthenticated) JSON endpoints: staff
// invitations and client portal sign-in. Same-origin JSON only, a small body
// and a client IP from the trusted proxy. Responses are never cached.
import "server-only";
import { clientIpFrom, trustedProxies } from "./request-ip";

const MAX_BODY_BYTES = 4096;

const NO_STORE = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
};

export function json(
  body: unknown,
  status = 200,
  extra: Record<string, string> = {},
) {
  return Response.json(body, { status, headers: { ...NO_STORE, ...extra } });
}

/** Same-origin JSON only: blocks cross-site form posts and other origins. */
function sameOrigin(request: Request): boolean {
  const base = process.env.BETTER_AUTH_URL;
  const origin = request.headers.get("origin");
  if (!base || !origin) return false;
  try {
    return new URL(base).origin === new URL(origin).origin;
  } catch {
    return false;
  }
}

/** The client IP (null without a reverse proxy), or the refusal to return. */
export function checkCaller(
  request: Request,
): { ok: true; ip: string | null } | { ok: false; response: Response } {
  if (!sameOrigin(request)) {
    return {
      ok: false,
      response: json({ code: "FORBIDDEN", message: "Forbidden." }, 403),
    };
  }
  const proxies = trustedProxies();
  const ip = clientIpFrom(request.headers, proxies);
  // Same rule as the auth route: behind a proxy every real request has an IP.
  if (proxies.length > 0 && !ip) {
    return {
      ok: false,
      response: json(
        {
          code: "CLIENT_IP_UNAVAILABLE",
          message: "The request did not arrive through a trusted proxy.",
        },
        403,
      ),
    };
  }
  return { ok: true, ip };
}

export async function readJson(
  request: Request,
): Promise<Record<string, unknown> | null> {
  if (
    !request.headers
      .get("content-type")
      ?.toLowerCase()
      .startsWith("application/json")
  ) {
    return null;
  }
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return null;
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}
