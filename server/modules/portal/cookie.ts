// The portal session cookie. Separate from the staff cookie (Better Auth) in
// name, path and content. HttpOnly, SameSite=Lax, host-only (no Domain) and
// limited to /portal, so it is never sent to staff pages or /api.
import "server-only";
import { PORTAL_PATH } from "./grant-service";
import { PORTAL_TTL_MINUTES } from "./session-service";

type Env = Record<string, string | undefined>;

/** Same rule as the staff cookie: Secure whenever the public URL is https. */
const isSecure = (env: Env) => !!env.BETTER_AUTH_URL?.startsWith("https://");

export function portalCookieName(env: Env = process.env): string {
  return `${isSecure(env) ? "__Secure-" : ""}chronexa_portal_session`;
}

/** Set-Cookie value for a new session, or (null) to clear the cookie. */
export function portalCookie(
  token: string | null,
  env: Env = process.env,
): string {
  return [
    `${portalCookieName(env)}=${token ?? ""}`,
    `Path=${PORTAL_PATH}`,
    `Max-Age=${token ? PORTAL_TTL_MINUTES * 60 : 0}`,
    "HttpOnly",
    "SameSite=Lax",
    ...(isSecure(env) ? ["Secure"] : []),
  ].join("; ");
}

export function portalCookieFrom(request: Request): string | undefined {
  const prefix = `${portalCookieName()}=`;
  return request.headers
    .get("cookie")
    ?.split(/; */)
    .find((c) => c.startsWith(prefix))
    ?.slice(prefix.length);
}
