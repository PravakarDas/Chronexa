// Authentication hardening over real HTTP: trusted-proxy IP handling,
// PostgreSQL-backed rate limiting (including across a server restart), session
// IPs, cookies and disabled sign-in paths. Synthetic users on chronexa_test
// only; the password is random per run and never printed.
import { randomBytes, randomUUID } from "node:crypto";
import { hashPassword } from "better-auth/crypto";
import { eq, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db, pool } from "@/db";
import { account, rateLimit, session, user } from "@/db/schema";
import { resetDatabase } from "@/test/db";
import { assertConnectedToTestDatabase } from "@/test/test-database";
import { baseUrl, postJson } from "./client";
import { type TestServer, startTestServer } from "./server";

const password = randomBytes(18).toString("base64url");
let email: string;
let userId: string;

const signInFrom = (
  xff: string | null,
  pw = password,
  extra: Record<string, string | null> = {},
) =>
  postJson("/api/auth/sign-in/email", { email, password: pw }, "", {
    "x-forwarded-for": xff,
    ...extra,
  });

async function statusOf(r: Promise<Response>): Promise<number> {
  const res = await r;
  await res.arrayBuffer();
  return res.status;
}

/** Exhausts the default sign-in allowance (5 per 60 s) for one client IP. */
async function exhaust(xff: string): Promise<number[]> {
  const statuses: number[] = [];
  for (let i = 0; i < 5; i += 1)
    statuses.push(await statusOf(signInFrom(xff, "wrong-password-123")));
  return statuses;
}

beforeAll(async () => {
  await assertConnectedToTestDatabase((q) => pool.query(q));
  await resetDatabase();
  const [u] = await db
    .insert(user)
    .values({
      name: "HTTP Hardening",
      email: `http-hardening-${randomUUID().slice(0, 8)}@example.test`,
      emailVerified: true,
    })
    .returning();
  email = u.email;
  userId = u.id;
  await db.insert(account).values({
    id: randomUUID(),
    accountId: u.id,
    providerId: "credential",
    userId: u.id,
    password: await hashPassword(password),
  });
});

describe("requests that did not come through the trusted proxy", () => {
  it("are refused when X-Forwarded-For is missing", async () => {
    const r = await signInFrom(null);
    expect(r.status).toBe(403);
    expect(await r.json()).toMatchObject({ code: "CLIENT_IP_UNAVAILABLE" });
  });

  it("are refused when X-Forwarded-For is malformed", async () => {
    expect(await statusOf(signInFrom("not-an-ip"))).toBe(403);
    expect(await statusOf(signInFrom("203.0.113.20, garbage"))).toBe(403);
  });

  it("cannot supply the internal client-IP header themselves", async () => {
    expect(
      await statusOf(
        signInFrom(null, password, { "x-chronexa-client-ip": "203.0.113.21" }),
      ),
    ).toBe(403);
  });

  it("are refused when the chain holds only trusted proxies", async () => {
    expect(await statusOf(signInFrom("127.0.0.1"))).toBe(403);
  });
});

describe("sign-in rate limit (5 attempts per 60 s per client IP)", () => {
  it("answers 429 on the 6th attempt, even with the right password", async () => {
    expect(await exhaust("203.0.113.30")).toEqual([401, 401, 401, 401, 401]);
    const limited = await signInFrom("203.0.113.30");
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("x-retry-after"))).toBeGreaterThan(0);
    expect(
      limited.headers.getSetCookie().some((c) => c.includes("session_token")),
    ).toBe(false);
    await limited.arrayBuffer();
  });

  it("does not block other clients (no company-wide lockout from one sender)", async () => {
    expect(await statusOf(signInFrom("203.0.113.31"))).toBe(200);
  });

  it("cannot be bypassed by adding or rotating client-supplied X-Forwarded-For entries", async () => {
    await exhaust("203.0.113.32");
    for (const spoof of [
      "198.51.100.1",
      "198.51.100.2, 198.51.100.3",
      "10.0.0.1",
    ]) {
      expect(await statusOf(signInFrom(`${spoof}, 203.0.113.32`))).toBe(429);
    }
  });

  it("cannot be bypassed with X-Real-IP, CF-Connecting-IP or the internal header", async () => {
    await exhaust("203.0.113.33");
    expect(
      await statusOf(
        signInFrom("203.0.113.33", password, {
          "x-real-ip": "198.51.100.10",
          "cf-connecting-ip": "198.51.100.11",
          "x-chronexa-client-ip": "198.51.100.12",
        }),
      ),
    ).toBe(429);
  });

  it("counts a client behind an extra trusted hop as the same client", async () => {
    await exhaust("203.0.113.34");
    expect(await statusOf(signInFrom("203.0.113.34, 127.0.0.1"))).toBe(429);
  });

  it("is stored in PostgreSQL and survives an application restart", async () => {
    await exhaust("203.0.113.35");
    const rows = await db
      .select()
      .from(rateLimit)
      .where(like(rateLimit.key, "203.0.113.35|%"));
    expect(rows).toEqual([
      expect.objectContaining({ key: "203.0.113.35|/sign-in/email", count: 5 }),
    ]);

    // A second, freshly started server process has no in-memory state.
    const port = Number(new URL(baseUrl()).port) + 1;
    let second: TestServer | undefined;
    try {
      // test/setup.ts verified this URL (chronexa_test, local) and pointed
      // DATABASE_URL at it before any test ran.
      const testUrl = process.env.DATABASE_URL_TEST;
      expect(testUrl && testUrl === process.env.DATABASE_URL).toBe(true);
      second = await startTestServer(port, testUrl!);
      const r = await fetch(`${second.base}/api/auth/sign-in/email`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: second.base,
          "x-forwarded-for": "203.0.113.35",
        },
        body: JSON.stringify({ email, password }),
      });
      await r.arrayBuffer();
      expect(r.status).toBe(429);
      const other = await fetch(`${second.base}/api/auth/sign-in/email`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: second.base,
          "x-forwarded-for": "203.0.113.36",
        },
        body: JSON.stringify({ email, password }),
      });
      await other.arrayBuffer();
      expect(other.status).toBe(200);
    } finally {
      await second?.stop();
    }
  });
});

describe("sessions", () => {
  it("record the client IP resolved through the trusted proxy, not a spoofed one", async () => {
    const r = await signInFrom("198.51.100.66, 203.0.113.40", password, {
      "x-chronexa-client-ip": "198.51.100.67",
    });
    expect(r.status).toBe(200);
    const { token } = (await r.json()) as { token: string };
    const [row] = await db
      .select()
      .from(session)
      .where(eq(session.token, token));
    expect(row.ipAddress).toBe("203.0.113.40");
    expect(row.userId).toBe(userId);
  });

  it("set an HttpOnly, SameSite=Lax session cookie; not Secure on plain-http loopback", async () => {
    const r = await signInFrom("203.0.113.41");
    await r.arrayBuffer();
    const cookie = r.headers
      .getSetCookie()
      .find((c) => c.includes("session_token"))!;
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    expect(cookie).toMatch(/Max-Age=\d+/i);
    // https deployments get Secure + __Secure- (test/auth-config.test.ts);
    // production refuses plain http outside loopback (instrumentation.ts).
    expect(cookie).not.toMatch(/;\s*Secure/i);
  });
});

describe("disabled sign-in paths", () => {
  it("social sign-in is not available", async () => {
    const r = await postJson(
      "/api/auth/sign-in/social",
      { provider: "google", callbackURL: "/dashboard" },
      "",
      {
        "x-forwarded-for": "203.0.113.50",
      },
    );
    const body = await r.text();
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(body).not.toMatch(/accounts\.google\.com/);
  });

  it("public registration stays disabled", async () => {
    const other = `signup-${randomUUID().slice(0, 8)}@example.test`;
    const r = await postJson(
      "/api/auth/sign-up/email",
      { email: other, password: "x".repeat(20), name: "Nobody" },
      "",
      {
        "x-forwarded-for": "203.0.113.51",
      },
    );
    await r.arrayBuffer();
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(await db.select().from(user).where(eq(user.email, other))).toEqual(
      [],
    );
  });
});

afterAll(async () => {
  await db.delete(rateLimit);
});
