// Invitation tokens: 256 random bits, sent once by email and stored only as
// a SHA-256 hash. Lookups are by hash, so no secret comparison happens in
// application code. Never log, audit or return a token or its hash.
import "server-only";
import { createHash, randomBytes } from "node:crypto";

export function generateInvitationToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: hashInvitationToken(token) };
}

export function hashInvitationToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}
