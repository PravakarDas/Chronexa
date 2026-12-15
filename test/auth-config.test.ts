// Better Auth configuration: cookies, account linking, IP handling and the
// PostgreSQL-backed rate limiter, exercised through auth.handler against
// chronexa_test (no HTTP server needed).
import { randomBytes, randomUUID } from "node:crypto";
import { betterAuth } from "better-auth";
import { hashPassword } from "better-auth/crypto";
import { eq, like } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db } from "@/db";
import { account, rateLimit, session, user } from "@/db/schema";
import { authOptions } from "@/lib/auth";
import { RateLimitConfigError, signInRule } from "@/lib/auth-rate-limit";
import { CLIENT_IP_HEADER } from "@/server/core/trusted-proxy";
import { resetDatabase } from "./db";

const BASE = "http://127.0.0.1:3999";
const password = randomBytes(18).toString("base64url");
let email: string;

function makeAuth(env: Record<string, string | undefined> = {}) {
  return betterAuth(
    authOptions({
      BETTER_AUTH_URL: BASE,
      BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET,
      ...env,
    }),
  );
}

function signInRequest(
  ip: string | null,
  body: { email: string; password: string },
  extra: Record<string, string> = {},
) {
  return new Request(`${BASE}/api/auth/sign-in/email`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: BASE,
      ...(ip ? { [CLIENT_IP_HEADER]: ip } : {}),
      ...extra,
    },
    body: JSON.stringify(body),
  });
}

beforeAll(async () => {
  await resetDatabase();
  const [u] = await db
    .insert(user)
    .values({
      name: "Auth Config",
      email: `auth-config-${randomUUID().slice(0, 8)}@example.test`,
      emailVerified: true,
    })
    .returning();
  email = u.email;
  await db.insert(account).values({
    id: randomUUID(),
    accountId: u.id,
    providerId: "credential",
    userId: u.id,
    password: await hashPassword(password),
  });
});

beforeEach(async () => {
  await db.delete(rateLimit);
});

describe("cookies", () => {
  it("are Secure with the __Secure- prefix when the public URL is https", async () => {
    const ctx = await betterAuth(
      authOptions({
        BETTER_AUTH_URL: "https://chronexa.example",
        BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET,
      }),
    ).$context;
    expect(ctx.authCookies.sessionToken.attributes.secure).toBe(true);
    expect(ctx.authCookies.sessionToken.name).toMatch(/^__Secure-/);
    expect(ctx.authCookies.sessionToken.attributes.httpOnly).toBe(true);
    expect(ctx.authCookies.sessionToken.attributes.sameSite).toMatch(/lax/i);
  });

  it("are not Secure on a plain-http loopback URL (local only; production refuses http)", async () => {
    const ctx = await makeAuth().$context;
    expect(ctx.authCookies.sessionToken.attributes.secure).toBeFalsy();
    expect(ctx.authCookies.sessionToken.name).toBe("better-auth.session_token");
  });
});

describe("account and registration settings", () => {
  it("disables account linking, public sign-up and origin inference", () => {
    const o = authOptions({ BETTER_AUTH_URL: BASE });
    expect(o.account.accountLinking.enabled).toBe(false);
    expect(o.emailAndPassword.disableSignUp).toBe(true);
    expect(o.advanced.trustedProxyHeaders).toBe(false);
    expect(o.advanced.ipAddress.ipAddressHeaders).toEqual([CLIENT_IP_HEADER]);
  });

  it("enables PostgreSQL rate limiting with the configured sign-in rule", () => {
    const o = authOptions({ BETTER_AUTH_URL: BASE });
    expect(o.rateLimit).toMatchObject({ enabled: true, storage: "database" });
    expect(o.rateLimit.customRules["/sign-in/email"]).toEqual({
      window: 60,
      max: 5,
    });
  });
});

describe("sign-in rate-limit policy", () => {
  it("defaults to 5 attempts per 60 seconds", () => {
    expect(signInRule({})).toEqual({ max: 5, window: 60 });
  });

  it("is configurable", () => {
    expect(
      signInRule({
        AUTH_SIGN_IN_MAX_ATTEMPTS: "10",
        AUTH_SIGN_IN_WINDOW_SECONDS: "300",
      }),
    ).toEqual({
      max: 10,
      window: 300,
    });
  });

  it.each([
    { AUTH_SIGN_IN_MAX_ATTEMPTS: "0" },
    { AUTH_SIGN_IN_MAX_ATTEMPTS: "abc" },
    { AUTH_SIGN_IN_MAX_ATTEMPTS: "1000" },
    { AUTH_SIGN_IN_WINDOW_SECONDS: "5" },
    { AUTH_SIGN_IN_WINDOW_SECONDS: "-60" },
  ])("rejects %j", (env) => {
    expect(() => signInRule(env)).toThrow(RateLimitConfigError);
  });
});

describe("rate limiting through auth.handler (PostgreSQL storage)", () => {
  const wrong = () => ({ email, password: "wrong-password-123" });

  it("allows 5 sign-in attempts per IP and minute, then answers 429", async () => {
    const auth = makeAuth();
    const statuses: number[] = [];
    for (let i = 0; i < 6; i += 1)
      statuses.push(
        (await auth.handler(signInRequest("203.0.113.10", wrong()))).status,
      );
    expect(statuses.slice(0, 5).every((s) => s === 401)).toBe(true);
    expect(statuses[5]).toBe(429);
    // A correct password is also refused while limited.
    expect(
      (await auth.handler(signInRequest("203.0.113.10", { email, password })))
        .status,
    ).toBe(429);
  });

  it("counts each client IP separately", async () => {
    const auth = makeAuth();
    for (let i = 0; i < 6; i += 1)
      await auth.handler(signInRequest("203.0.113.11", wrong()));
    expect(
      (await auth.handler(signInRequest("203.0.113.12", { email, password })))
        .status,
    ).toBe(200);
  });

  it("stores counters in PostgreSQL, so a new server instance (restart) is still limited", async () => {
    const first = makeAuth();
    for (let i = 0; i < 5; i += 1)
      await first.handler(signInRequest("203.0.113.13", wrong()));
    const rows = await db
      .select()
      .from(rateLimit)
      .where(like(rateLimit.key, "203.0.113.13|%"));
    expect(rows).toEqual([
      expect.objectContaining({ key: "203.0.113.13|/sign-in/email", count: 5 }),
    ]);

    const restarted = makeAuth();
    expect(
      (await restarted.handler(signInRequest("203.0.113.13", wrong()))).status,
    ).toBe(429);
  });

  it("ignores client-supplied forwarding headers", async () => {
    const auth = makeAuth();
    for (let i = 0; i < 5; i += 1)
      await auth.handler(signInRequest("203.0.113.14", wrong()));
    const spoofed = await auth.handler(
      signInRequest("203.0.113.14", wrong(), {
        "x-forwarded-for": `198.51.100.${Math.floor(Math.random() * 200)}`,
        "x-real-ip": "198.51.100.250",
        "cf-connecting-ip": "198.51.100.251",
      }),
    );
    expect(spoofed.status).toBe(429);
  });

  it("records the session IP from the trusted header only", async () => {
    const auth = makeAuth();
    const r = await auth.handler(
      signInRequest(
        "203.0.113.15",
        { email, password },
        { "x-forwarded-for": "198.51.100.66" },
      ),
    );
    expect(r.status).toBe(200);
    const { token } = (await r.json()) as { token: string };
    const [row] = await db
      .select()
      .from(session)
      .where(eq(session.token, token));
    expect(row.ipAddress).toBe("203.0.113.15");
  });
});
