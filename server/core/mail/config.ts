// Outgoing mail configuration (generic SMTP: Mailpit locally, Gmail or Zoho
// Mail in production). Pure functions of the environment so the startup check
// and tests can validate settings without sending anything.
// See docs/SECURITY.md ("Outgoing email").

export class MailConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MailConfigError";
  }
}

export interface SmtpConfig {
  host: string;
  port: number;
  /** Implicit TLS (port 465). Otherwise STARTTLS is used when offered. */
  secure: boolean;
  /** Refuse to send unless the server upgrades to TLS (STARTTLS). */
  requireTls: boolean;
  user?: string;
  password?: string;
  from: string;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

function bool(name: string, raw: string | undefined, fallback: boolean) {
  if (raw === undefined || raw.trim() === "") return fallback;
  const v = raw.trim().toLowerCase();
  if (v === "true" || v === "1") return true;
  if (v === "false" || v === "0") return false;
  throw new MailConfigError(`${name} must be true or false.`);
}

function int(
  name: string,
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const v = raw.trim();
  if (!/^\d+$/.test(v) || Number(v) < min || Number(v) > max) {
    throw new MailConfigError(
      `${name} must be a whole number from ${min} to ${max}.`,
    );
  }
  return Number(v);
}

// "Name <address>" or a bare address; no line breaks (header injection).
const FROM_RE =
  /^(?:[^<>\r\n]{1,100} <[^\s<>@]+@[^\s<>@]+>|[^\s<>@]+@[^\s<>@]+)$/;

/**
 * SMTP settings, or null when SMTP_HOST is not set (mail disabled: sending
 * fails and the UI reports it). Throws on an invalid or unsafe value.
 *
 * Outside production the SMTP host must be a loopback address (the local
 * Mailpit capture server), so development can never deliver real email.
 */
export function smtpConfig(
  env: Record<string, string | undefined> = process.env,
): SmtpConfig | null {
  const host = env.SMTP_HOST?.trim();
  if (!host) return null;
  const production = env.NODE_ENV === "production";
  if (!production && !isLoopbackHost(host)) {
    throw new MailConfigError(
      "Outside production SMTP_HOST must be a loopback address (local mail capture). Real email delivery is only allowed in production.",
    );
  }
  const secure = bool("SMTP_SECURE", env.SMTP_SECURE, false);
  const port = int("SMTP_PORT", env.SMTP_PORT, secure ? 465 : 587, 1, 65535);
  // Production defaults to requiring TLS; a plain-text relay must be opted
  // into explicitly.
  const requireTls = bool(
    "SMTP_REQUIRE_TLS",
    env.SMTP_REQUIRE_TLS,
    production && !isLoopbackHost(host),
  );
  const user = env.SMTP_USER?.trim() || undefined;
  const password = env.SMTP_PASSWORD || undefined;
  if (!!user !== !!password) {
    throw new MailConfigError(
      "Set both SMTP_USER and SMTP_PASSWORD, or neither.",
    );
  }
  const from = env.MAIL_FROM?.trim();
  if (!from || !FROM_RE.test(from)) {
    throw new MailConfigError(
      'MAIL_FROM must be set to an address such as "Chronexa <no-reply@example.com>".',
    );
  }
  return { host, port, secure, requireTls, user, password, from };
}

export const DEFAULT_INVITATION_TTL_HOURS = 72;

/** Staff invitation lifetime in hours (INVITATION_TTL_HOURS, 1–168). */
export function invitationTtlHours(
  env: Record<string, string | undefined> = process.env,
): number {
  return int(
    "INVITATION_TTL_HOURS",
    env.INVITATION_TTL_HOURS,
    DEFAULT_INVITATION_TTL_HOURS,
    1,
    168,
  );
}

/**
 * Production must be able to send invitation and password-reset email.
 * Called by the startup check. Never prints credentials.
 */
export function assertMailReady(
  env: Record<string, string | undefined> = process.env,
): void {
  const cfg = smtpConfig(env);
  invitationTtlHours(env);
  if (env.NODE_ENV === "production" && !cfg) {
    throw new MailConfigError(
      "SMTP_HOST and MAIL_FROM must be set in production (staff invitations and password reset send email).",
    );
  }
}
