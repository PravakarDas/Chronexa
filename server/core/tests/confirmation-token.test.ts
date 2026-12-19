// Opaque confirmation tokens: bound to every binding field, expiring,
// tamper-evident, revealing nothing (random nonce), failing closed without
// a secret. Synthetic values only.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CONFIRMATION_TTL_MS,
  type ConfirmationBinding,
  issueConfirmationToken,
  stateFingerprint,
  verifyConfirmationToken,
} from "../confirmation-token";

const NOW = 1_800_000_000_000;
const base: ConfirmationBinding = {
  purpose: "project.cancel",
  actorUserId: "user-a",
  subjectId: "project-1",
  subjectVersion: 3,
  extra: ["status-cancelled"],
  fingerprint: stateFingerprint(["task:1", "task:2", "milestone:9"]),
};

const savedSecret = process.env.BETTER_AUTH_SECRET;
beforeEach(() => {
  // Synthetic, independent of any local environment file.
  process.env.BETTER_AUTH_SECRET =
    "synthetic-confirmation-test-secret-0123456789";
});
afterEach(() => {
  if (savedSecret === undefined) delete process.env.BETTER_AUTH_SECRET;
  else process.env.BETTER_AUTH_SECRET = savedSecret;
});

describe("confirmation tokens", () => {
  it("verify for exactly the binding they were issued for", () => {
    const t = issueConfirmationToken(base, NOW);
    expect(verifyConfirmationToken(t, base, NOW + 1000)).toBe(true);
    for (const changed of [
      { ...base, purpose: "project.complete" },
      { ...base, actorUserId: "user-b" },
      { ...base, subjectId: "project-2" },
      { ...base, subjectVersion: 4 },
      { ...base, extra: ["status-other"] },
      { ...base, extra: [] },
      { ...base, fingerprint: stateFingerprint(["task:1", "task:2"]) },
      {
        ...base,
        fingerprint: stateFingerprint([
          "task:1",
          "task:2",
          "milestone:9",
          "task:3",
        ]),
      },
    ]) {
      expect(verifyConfirmationToken(t, changed, NOW + 1000)).toBe(false);
    }
  });

  it("the fingerprint ignores order but not content", () => {
    expect(stateFingerprint(["a", "b", "c"])).toBe(
      stateFingerprint(["c", "a", "b"]),
    );
    expect(stateFingerprint(["ab", "c"])).not.toBe(
      stateFingerprint(["a", "bc"]),
    );
  });

  it("expire, and refuse tokens from the future", () => {
    const t = issueConfirmationToken(base, NOW);
    expect(verifyConfirmationToken(t, base, NOW + CONFIRMATION_TTL_MS)).toBe(
      true,
    );
    expect(
      verifyConfirmationToken(t, base, NOW + CONFIRMATION_TTL_MS + 1),
    ).toBe(false);
    expect(verifyConfirmationToken(t, base, NOW - 2 * 60 * 1000)).toBe(false);
  });

  it("refuse any altered or malformed token", () => {
    const t = issueConfirmationToken(base, NOW);
    const [v, issued, nonce, mac] = t.split(".");
    /** Always a different text of the same length. */
    const flip = (x: string, at = 0) =>
      `${x.slice(0, at)}${x[at] === "A" ? "B" : "A"}${x.slice(at + 1)}`;
    for (const bad of [
      ...Array.from(mac, (_, i) => `${v}.${issued}.${nonce}.${flip(mac, i)}`),
      ...Array.from(nonce, (_, i) => `${v}.${issued}.${flip(nonce, i)}.${mac}`),
      `${v}.${(NOW + 1).toString(36)}.${nonce}.${mac}`,
      `c9.${issued}.${nonce}.${mac}`,
      `${t}.x`,
      `${v}.${issued}.${nonce}`,
      "",
      "x".repeat(500),
    ]) {
      expect(verifyConfirmationToken(bad, base, NOW + 1000)).toBe(false);
    }
    expect(verifyConfirmationToken(undefined, base, NOW)).toBe(false);
    expect(verifyConfirmationToken(null, base, NOW)).toBe(false);
  });

  it("accept only the issued text of a signature, not others with the same bytes", () => {
    const t = issueConfirmationToken(base, NOW);
    const [v, issued, nonce, mac] = t.split(".");
    const alphabet =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const bytes = Buffer.from(mac, "base64url");
    // 43 characters carry 258 bits for 256: four endings decode alike.
    const same = [...alphabet]
      .map((c) => mac.slice(0, -1) + c)
      .filter((m) => Buffer.from(m, "base64url").equals(bytes));
    expect(same).toHaveLength(4);
    const token = (m: string, at = issued) => `${v}.${at}.${nonce}.${m}`;
    expect(
      same.filter((m) => verifyConfirmationToken(token(m), base, NOW)),
    ).toEqual([mac]);
    for (const bad of [
      token(`${mac}=`),
      token(`${mac}A`),
      token(`${mac} `),
      token(`${mac}\n`),
      token(`!${mac}`),
      token(mac.slice(0, -1)),
      token(`${mac.slice(0, -1)}é`),
      token(""),
      // The same time written another way.
      token(mac, `0${issued}`),
      token(mac, issued.toUpperCase()),
    ]) {
      expect(verifyConfirmationToken(bad, base, NOW), bad).toBe(false);
    }
  });

  it("reveal nothing: every token differs and carries no binding value", () => {
    const a = issueConfirmationToken(base, NOW);
    const b = issueConfirmationToken(base, NOW);
    expect(a).not.toBe(b);
    for (const value of [
      base.actorUserId,
      base.subjectId,
      base.fingerprint,
      "task:1",
    ]) {
      expect(a).not.toContain(value);
    }
    // Same binding, different state: indistinguishable in shape.
    const other = issueConfirmationToken(
      { ...base, fingerprint: stateFingerprint(["task:1"]) },
      NOW,
    );
    expect(other.length).toBe(a.length);
  });

  it("depend on the server secret and fail closed without one", () => {
    const t = issueConfirmationToken(base, NOW);
    process.env.BETTER_AUTH_SECRET =
      "a-different-synthetic-secret-of-enough-length-0001";
    expect(verifyConfirmationToken(t, base, NOW)).toBe(false);
    process.env.BETTER_AUTH_SECRET = "too-short";
    expect(() => issueConfirmationToken(base, NOW)).toThrow();
    delete process.env.BETTER_AUTH_SECRET;
    expect(() => issueConfirmationToken(base, NOW)).toThrow();
  });
});
