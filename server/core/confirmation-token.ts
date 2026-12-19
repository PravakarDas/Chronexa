// Opaque confirmation tokens for destructive operations whose details the
// actor may not be allowed to see (first use: cancelling a project whose
// unfinished tasks or milestones are hidden from the actor).
//
// A token proves that this actor was shown a confirmation for this exact
// operation on this exact state, recently. It is an HMAC-SHA256 over:
//   purpose, actor, subject, the subject's version, extra binding values
//   (for example the target status), a fingerprint of the affected state,
//   the issue time and a random nonce.
// The token carries only the issue time, the nonce and the MAC: nothing about
// the affected records (no counts, no ids). The random nonce makes every
// issued token different, so comparing tokens reveals nothing either.
//
// Verification recomputes the MAC from the current state, read by the
// caller under the same locks as the operation itself: any change of the
// affected records, the subject's version, the actor or the operation, a
// modified token and an expired one are all refused the same way.
//
// Key: derived with HKDF-SHA256 from BETTER_AUTH_SECRET (already required,
// at least 32 characters, by the startup check) with a purpose-specific
// label, so these MACs can never be confused with any other use of the
// secret. Fails closed when the secret is missing or too short. Never log,
// audit or store a token.
import "server-only";
import {
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

/** How long a confirmation stays valid. */
export const CONFIRMATION_TTL_MS = 15 * 60 * 1000;
/** Tolerated clock difference for tokens issued "in the future". */
const CLOCK_SKEW_MS = 60 * 1000;
const VERSION = "c1";

export interface ConfirmationBinding {
  /** The operation, e.g. "project.cancel". */
  purpose: string;
  actorUserId: string;
  /** The record the operation changes, e.g. the project id. */
  subjectId: string;
  /** The record's version the confirmation was shown for. */
  subjectVersion: number;
  /** Further values the operation depends on (e.g. the target status). */
  extra?: readonly string[];
  /** Fingerprint of the affected state (see stateFingerprint). */
  fingerprint: string;
}

function key(purpose: string): Buffer {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error(
      "Confirmation tokens need BETTER_AUTH_SECRET (at least 32 characters).",
    );
  }
  return Buffer.from(
    hkdfSync(
      "sha256",
      secret,
      "chronexa-confirmation-token",
      `${VERSION}:${purpose}`,
      32,
    ),
  );
}

function mac(b: ConfirmationBinding, issuedAt: number, nonce: string): Buffer {
  const message = [
    VERSION,
    b.purpose,
    b.actorUserId,
    b.subjectId,
    String(b.subjectVersion),
    ...(b.extra ?? []),
    b.fingerprint,
    String(issuedAt),
    nonce,
  ]
    // Unambiguous: every field is length-prefixed.
    .map((f) => `${f.length}:${f}`)
    .join("|");
  return createHmac("sha256", key(b.purpose)).update(message, "utf8").digest();
}

/**
 * A stable fingerprint of a set of affected records (order-independent).
 * Pass "kind:id" strings, e.g. "task:<uuid>". Never leaves the server.
 */
export function stateFingerprint(items: readonly string[]): string {
  const h = createHash("sha256");
  for (const item of [...items].sort())
    h.update(`${item.length}:${item}|`, "utf8");
  return h.digest("base64url");
}

export function issueConfirmationToken(
  b: ConfirmationBinding,
  now = Date.now(),
): string {
  const nonce = randomBytes(16).toString("base64url");
  return `${VERSION}.${now.toString(36)}.${nonce}.${mac(b, now, nonce).toString("base64url")}`;
}

/**
 * True only for a well-formed, unexpired token issued for exactly this
 * binding. Constant-time MAC comparison; every failure is the same `false`.
 */
export function verifyConfirmationToken(
  token: string | null | undefined,
  b: ConfirmationBinding,
  now = Date.now(),
): boolean {
  if (typeof token !== "string" || token.length > 200) return false;
  const parts = token.split(".");
  if (parts.length !== 4 || parts[0] !== VERSION) return false;
  const [, issued, nonce, given] = parts;
  if (!/^[0-9a-z]{1,12}$/.test(issued) || !/^[A-Za-z0-9_-]{22}$/.test(nonce))
    return false;
  const issuedAt = Number.parseInt(issued, 36);
  // Canonical only: no leading zeros (the MAC covers the parsed value).
  if (!Number.isSafeInteger(issuedAt) || issuedAt.toString(36) !== issued)
    return false;
  if (issuedAt > now + CLOCK_SKEW_MS || now - issuedAt > CONFIRMATION_TTL_MS)
    return false;
  if (!/^[A-Za-z0-9_-]{43}$/.test(given)) return false;
  // Compared as text: several Base64URL texts decode to the same 32 bytes,
  // and only the one that was issued is valid.
  const expected = mac(b, issuedAt, nonce).toString("base64url");
  return timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}
