// Authentication rate-limit policy (Better Auth's built-in limiter, stored in
// PostgreSQL). See docs/SECURITY.md.
//
// Requests are counted per client IP and per auth endpoint. The client IP
// comes only from trusted sources (server/core/trusted-proxy.ts). Better Auth
// keeps one row per IP and endpoint in the rate_limit table; a request is
// rejected with 429 once `max` requests arrived within `window` seconds of the
// previous allowed one.

export class RateLimitConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RateLimitConfigError";
  }
}

export interface RateLimitRule {
  window: number;
  max: number;
}

export const DEFAULT_SIGN_IN_RULE: RateLimitRule = { window: 60, max: 5 };
/** Every other auth endpoint (Better Auth's own stricter rules still apply). */
export const DEFAULT_GENERAL_RULE: RateLimitRule = { window: 60, max: 100 };

function intFromEnv(
  name: string,
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = raw.trim();
  if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max) {
    throw new RateLimitConfigError(
      `${name} must be a whole number from ${min} to ${max}.`,
    );
  }
  return Number(value);
}

/** The sign-in rule, configurable through the environment. Throws if invalid. */
export function signInRule(
  env: Record<string, string | undefined> = process.env,
): RateLimitRule {
  return {
    max: intFromEnv(
      "AUTH_SIGN_IN_MAX_ATTEMPTS",
      env.AUTH_SIGN_IN_MAX_ATTEMPTS,
      DEFAULT_SIGN_IN_RULE.max,
      1,
      100,
    ),
    window: intFromEnv(
      "AUTH_SIGN_IN_WINDOW_SECONDS",
      env.AUTH_SIGN_IN_WINDOW_SECONDS,
      DEFAULT_SIGN_IN_RULE.window,
      10,
      3600,
    ),
  };
}

/** Better Auth `rateLimit` options. Enabled in every environment. */
export function authRateLimitOptions(
  env: Record<string, string | undefined> = process.env,
) {
  return {
    enabled: true,
    storage: "database" as const,
    modelName: "rateLimit",
    window: DEFAULT_GENERAL_RULE.window,
    max: DEFAULT_GENERAL_RULE.max,
    customRules: {
      "/sign-in/email": signInRule(env),
    },
  };
}
