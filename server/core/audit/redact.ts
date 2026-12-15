// Removes secret values from audit payloads. Matching is by property name,
// case-insensitive, at any depth.
const SENSITIVE_KEYS = new Set([
  "password",
  "passwordhash",
  "newpassword",
  "currentpassword",
  "token",
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "sessiontoken",
  "tokenhash",
  "invitationtoken",
  "resettoken",
  "secret",
  "clientsecret",
  "apikey",
  "otp",
  "totpsecret",
  "backupcodes",
]);

export const REDACTED = "[REDACTED]";

export function redact<T>(value: T): T {
  return redactValue(value, 0) as T;
}

function redactValue(value: unknown, depth: number): unknown {
  if (depth > 20 || value === null || typeof value !== "object") return value;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map((v) => redactValue(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SENSITIVE_KEYS.has(k.toLowerCase().replace(/[_-]/g, ""))
      ? REDACTED
      : redactValue(v, depth + 1);
  }
  return out;
}
