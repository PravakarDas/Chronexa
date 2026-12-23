// Phase 13.3: magic links, portal sessions, the cookie, rate limits and the
// public portal endpoints. Synthetic data; mail goes to an in-memory outbox.
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db, pool } from "@/db";
import { session as staffSession, user } from "@/db/schema";
import type { Actor } from "@/server/core/authz/actor";
import { setMailTransportForTests } from "@/server/core/mail/send";
import {
  archiveClient,
  deactivateClient,
} from "@/server/modules/clients/client-service";
import { addContact } from "@/server/modules/clients/contact-service";
import { client } from "@/server/modules/clients/schema";
import { employee } from "@/server/modules/access/schema";
import {
  deactivatePortalAccess,
  disablePortal,
  removePortalAccess,
  resendActivationEmail,
} from "@/server/modules/portal/access-service";
import { portalCookie, portalCookieName } from "@/server/modules/portal/cookie";
import {
  INVALID_LINK_MESSAGE,
  LOGIN_IP_RULE,
  VERIFY_IP_RULE,
  handleLoginRequest,
  handleLogout,
  handleVerify,
} from "@/server/modules/portal/http";
import {
  cleanUpPortalLogins,
  consumeLoginToken,
  requestLoginLink,
} from "@/server/modules/portal/login-service";
import { portalRateKey } from "@/server/modules/portal/rate-limit";
import {
  portalIdentity,
  portalLoginToken,
  portalRateLimit,
  portalSession,
} from "@/server/modules/portal/schema";
import { readPortalSession } from "@/server/modules/portal/session-service";
import { createSession } from "@/test/fixtures";
import {
  backendBlockedBy,
  openConnection,
  releaseConnections,
} from "@/test/locks";
import { installOutbox, tokenFrom } from "@/test/mail";
import {
  CONTEXT,
  EMAIL,
  accessRef,
  allSessions,
  allTokens,
  auditOf,
  clientRef,
  identityId,
  insertExpired,
  linkToken,
  loginMails,
  portalClient,
  setPortalModule,
  setupPortal,
  sha256,
  signInToPortal,
} from "./login-helpers";

const BASE = "http://127.0.0.1:3999";
const HOUR = 3_600_000;
const outbox = installOutbox();
let boss: Actor;
let superAdmin: Actor;
let savedProxies: string | undefined;

beforeEach(async () => {
  process.env.BETTER_AUTH_URL = BASE;
  savedProxies = process.env.TRUSTED_PROXY_IPS;
  process.env.TRUSTED_PROXY_IPS = "127.0.0.1";
  const s = await setupPortal();
  boss = s.boss;
  superAdmin = s.ctx.superAdmin;
});
afterEach(async () => {
  if (savedProxies === undefined) delete process.env.TRUSTED_PROXY_IPS;
  else process.env.TRUSTED_PROXY_IPS = savedProxies;
  vi.restoreAllMocks();
  await releaseConnections();
});

/** A POST as the trusted proxy forwards it. */
function post(
  path: string,
  body: unknown,
  headers: Record<string, string | null> = {},
) {
  const all: Record<string, string | null> = {
    "content-type": "application/json",
    origin: BASE,
    "x-forwarded-for": "203.0.113.50",
    ...headers,
  };
  return new Request(BASE + path, {
    method: "POST",
    headers: Object.fromEntries(
      Object.entries(all).filter((e): e is [string, string] => e[1] !== null),
    ),
    body: JSON.stringify(body),
  });
}

/** Runs the login endpoint and then its deferred work, like Next's after(). */
async function login(
  body: unknown,
  headers: Record<string, string | null> = {},
) {
  const tasks: (() => Promise<void>)[] = [];
  const res = await handleLoginRequest(
    post("/portal/api/login", body, headers),
    (t) => void tasks.push(t),
  );
  const mailsAtResponse = loginMails(outbox).length;
  for (const t of tasks) await t();
  return { res, mailsAtResponse, tasks: tasks.length };
}
const verify = (token: unknown, headers: Record<string, string | null> = {}) =>
  handleVerify(post("/portal/api/verify", { token }, headers));
const cookieHeader = (raw: string) => `${portalCookieName()}=${raw}`;

describe("who may sign in", () => {
  it("sends a link to an active address, and to an inactive client", async () => {
    const { clientId } = await portalClient(boss);
    await deactivateClient(boss, await clientRef(clientId));
    const raw = await signInToPortal(outbox);
    expect((await readPortalSession(raw))?.companies.map((c) => c.id)).toEqual([
      clientId,
    ]);
    const [mail] = loginMails(outbox);
    expect(mail.to).toBe(EMAIL);
  });

  it("sends nothing to anyone else, and creates no identity", async () => {
    const { clientId } = await portalClient(boss);
    await addContact(boss, {
      clientId,
      name: "Contact Only",
      email: "contact-only@client.test",
    });
    for (const email of [
      "nobody@client.test",
      "contact-only@client.test",
      superAdmin.email,
    ])
      await requestLoginLink(email, CONTEXT);
    expect(loginMails(outbox)).toEqual([]);
    expect(await allTokens()).toEqual([]);
    expect(await db.select().from(portalIdentity)).toHaveLength(1);
  });

  const ENDED: [string, (clientId: string) => Promise<unknown>][] = [
    [
      "deactivated access",
      async (id) => deactivatePortalAccess(boss, await accessRef(boss, id)),
    ],
    [
      "removed access",
      async (id) => removePortalAccess(boss, await accessRef(boss, id)),
    ],
    [
      "a disabled client portal",
      async (id) => disablePortal(boss, await clientRef(id)),
    ],
    [
      "an archived client",
      async (id) => archiveClient(boss, await clientRef(id)),
    ],
    ["the module off", async () => setPortalModule(superAdmin, false)],
  ];
  it.each(ENDED)("refuses a request with %s", async (_name, end) => {
    const { clientId } = await portalClient(boss);
    await end(clientId);
    await requestLoginLink(EMAIL, CONTEXT);
    expect(loginMails(outbox)).toEqual([]);
    expect(await allTokens()).toEqual([]);
  });

  it("checks again when the link is used and on every request", async () => {
    const { clientId } = await portalClient(boss);
    const unused = await linkToken(outbox);
    // Straight in the table, so no service revoked anything: the checks alone
    // must refuse.
    await db
      .update(client)
      .set({ portalEnabled: false })
      .where(eq(client.id, clientId));
    expect(await consumeLoginToken(unused, CONTEXT)).toBeNull();
    expect(await allSessions()).toEqual([]);
    expect((await allTokens())[0].consumedAt).toBeNull();

    await db
      .update(client)
      .set({ portalEnabled: true })
      .where(eq(client.id, clientId));
    const raw = (await consumeLoginToken(unused, CONTEXT))!.sessionToken;
    expect(await readPortalSession(raw)).not.toBeNull();
    await db.execute(
      sql`update module_setting set enabled = false where module_key = 'portal'`,
    );
    expect(await readPortalSession(raw)).toBeNull();
  });
});

describe("login links", () => {
  it("stores only the hash, for exactly 60 minutes", async () => {
    await portalClient(boss);
    const raw = await linkToken(outbox);
    expect(Buffer.from(raw, "base64url")).toHaveLength(32);
    const [t] = await allTokens();
    expect(t.tokenHash).toBe(sha256(raw));
    expect(JSON.stringify(t)).not.toContain(raw);
    expect(t.expiresAt.getTime() - t.createdAt.getTime()).toBe(HOUR);
  });

  it("sends a link from configuration with no private information", async () => {
    const { clientId } = await portalClient(boss, EMAIL, {
      name: "Very Private Company",
    });
    const raw = await linkToken(outbox);
    const [mail] = loginMails(outbox);
    for (const body of [mail.text, mail.html]) {
      expect(body).toContain(`${BASE}/portal/verify#token=${raw}`);
      expect(body).toContain("60 minutes");
      expect(body).toContain("works once");
      expect(body).not.toContain("Very Private Company");
      expect(body).not.toContain(clientId);
      expect(body).not.toContain(await identityId());
      expect(body).not.toContain(boss.name);
    }
  });

  it("a new link replaces the previous one, also an expired unused one", async () => {
    await portalClient(boss);
    const expired = await insertExpired(portalLoginToken, await identityId());
    const first = await linkToken(outbox);
    const second = await linkToken(outbox);
    const open = (await allTokens()).filter((t) => !t.revokedAt);
    expect(open.map((t) => t.tokenHash)).toEqual([sha256(second)]);
    for (const old of [expired, first])
      expect(await consumeLoginToken(old, CONTEXT)).toBeNull();
    expect(await consumeLoginToken(second, CONTEXT)).not.toBeNull();
  });

  it("works once, and refuses expired, unknown and malformed links alike", async () => {
    await portalClient(boss);
    const expired = await insertExpired(portalLoginToken, await identityId());
    expect(await consumeLoginToken(expired, CONTEXT)).toBeNull();
    const raw = await linkToken(outbox);
    expect(await consumeLoginToken(raw, CONTEXT)).not.toBeNull();
    for (const bad of [raw, "A".repeat(43), "short", "", null, 5, { raw }])
      expect(await consumeLoginToken(bad, CONTEXT)).toBeNull();
    expect(await allSessions()).toHaveLength(1);
  });

  it("concurrent use creates one session", async () => {
    await portalClient(boss);
    const raw = await linkToken(outbox);
    const results = await Promise.all(
      Array.from({ length: 5 }, () => consumeLoginToken(raw, CONTEXT)),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await allSessions()).toHaveLength(1);
    expect(await auditOf("portal.login")).toHaveLength(1);
  });

  it("concurrent requests leave one open link", async () => {
    await portalClient(boss);
    await Promise.all(
      Array.from({ length: 3 }, () => requestLoginLink(EMAIL, CONTEXT)),
    );
    expect(loginMails(outbox)).toHaveLength(3);
    expect((await allTokens()).filter((t) => !t.revokedAt)).toHaveLength(1);
  });

  it("a failed session creation leaves the link usable", async () => {
    await portalClient(boss);
    const raw = await linkToken(outbox);
    await pool.query(
      `create function test_refuse_session() returns trigger language plpgsql as
       $$ begin raise exception 'synthetic failure'; end $$`,
    );
    await pool.query(
      `create trigger test_refuse_session before insert on portal_session
       for each row execute function test_refuse_session()`,
    );
    try {
      await expect(consumeLoginToken(raw, CONTEXT)).rejects.toThrow();
    } finally {
      await pool.query("drop function test_refuse_session() cascade");
    }
    expect((await allTokens())[0].consumedAt).toBeNull();
    expect(await auditOf("portal.login")).toEqual([]);
    expect(await consumeLoginToken(raw, CONTEXT)).not.toBeNull();
  });

  it("cancels the link when its email fails, and audits that", async () => {
    await portalClient(boss);
    outbox.failing = true;
    await requestLoginLink(EMAIL, CONTEXT);
    expect((await allTokens())[0].revokedAt).not.toBeNull();
    expect(await auditOf("portal.login_email_failed")).toHaveLength(1);
  });

  it("an older failed email does not cancel a newer link", async () => {
    await portalClient(boss);
    let older = "";
    let calls = 0;
    setMailTransportForTests({
      async send(m) {
        calls += 1;
        if (calls > 1) {
          outbox.messages.push(m);
          return;
        }
        older = tokenFrom(m);
        // The newer link is requested while this email is still being sent.
        // It also proves that no lock is held during delivery.
        await requestLoginLink(EMAIL, CONTEXT);
        throw new Error("smtp down");
      },
    });
    await requestLoginLink(EMAIL, CONTEXT);
    expect(await consumeLoginToken(older, CONTEXT)).toBeNull();
    const newer = tokenFrom(loginMails(outbox)[0]);
    expect(await consumeLoginToken(newer, CONTEXT)).not.toBeNull();
  });
});

describe("sessions", () => {
  it("stores only the hash, lasts exactly 60 minutes and is never extended", async () => {
    await portalClient(boss);
    const raw = await signInToPortal(outbox);
    expect(Buffer.from(raw, "base64url")).toHaveLength(32);
    const [before] = await allSessions();
    expect(before.tokenHash).toBe(sha256(raw));
    expect(before.expiresAt.getTime() - before.createdAt.getTime()).toBe(HOUR);
    const view = await readPortalSession(raw);
    expect(view!.secondsLeft).toBeGreaterThan(3500);
    expect(view!.secondsLeft).toBeLessThanOrEqual(3600);
    await readPortalSession(raw);
    expect(await allSessions()).toEqual([before]);
  });

  it("refuses expired, revoked, unknown and malformed sessions", async () => {
    await portalClient(boss);
    const expired = await insertExpired(portalSession, await identityId());
    const raw = await signInToPortal(outbox);
    await db.update(portalSession).set({ revokedAt: sql`now()` });
    for (const bad of [expired, raw, "B".repeat(43), "x", "", undefined])
      expect(await readPortalSession(bad)).toBeNull();
  });

  it("each login is independent; signing out ends only that one, repeatably", async () => {
    await portalClient(boss);
    const phone = await signInToPortal(outbox);
    const laptop = await signInToPortal(outbox);
    expect(await readPortalSession(phone)).not.toBeNull();
    for (let i = 0; i < 2; i += 1) {
      const res = await handleLogout(
        post("/portal/api/logout", {}, { cookie: cookieHeader(phone) }),
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("set-cookie")).toBe(portalCookie(null));
    }
    expect(await readPortalSession(phone)).toBeNull();
    expect(await readPortalSession(laptop)).not.toBeNull();
    expect(await auditOf("portal.logout")).toHaveLength(1);
  });

  it("records the verified email and the login", async () => {
    await portalClient(boss);
    await signInToPortal(outbox);
    const [first] = await db.select().from(portalIdentity);
    expect(first.emailVerifiedAt).not.toBeNull();
    expect(first.lastLoginAt).not.toBeNull();
    await signInToPortal(outbox);
    const [second] = await db.select().from(portalIdentity);
    expect(second.emailVerifiedAt).toEqual(first.emailVerifiedAt);
  });

  it("lists only the id and name of companies it may open now", async () => {
    const a = await portalClient(boss, EMAIL, { name: "Alpha Synthetic" });
    const b = await portalClient(boss, EMAIL, { name: "Beta Synthetic" });
    await portalClient(boss, "other@client.test", { name: "Gamma Synthetic" });
    const raw = await signInToPortal(outbox);
    expect((await readPortalSession(raw))!.companies).toEqual([
      { id: a.clientId, name: "Alpha Synthetic" },
      { id: b.clientId, name: "Beta Synthetic" },
    ]);
    // Straight in the table: the session stays, the company goes at once.
    await db
      .update(client)
      .set({ portalEnabled: false })
      .where(eq(client.id, b.clientId));
    expect((await readPortalSession(raw))!.companies.map((c) => c.id)).toEqual([
      a.clientId,
    ]);
  });
});

describe("cookie", () => {
  it("is HttpOnly, Lax, host-only, limited to /portal and to 60 minutes", () => {
    expect(
      portalCookie("T", { BETTER_AUTH_URL: "http://localhost:3000" }),
    ).toBe(
      "chronexa_portal_session=T; Path=/portal; Max-Age=3600; HttpOnly; SameSite=Lax",
    );
  });
  it("is Secure over https, and cleared with the same attributes", () => {
    const env = { BETTER_AUTH_URL: "https://chronexa.example.test" };
    const rest = "HttpOnly; SameSite=Lax; Secure";
    const name = "__Secure-chronexa_portal_session";
    expect(portalCookie("T", env)).toBe(
      `${name}=T; Path=/portal; Max-Age=3600; ${rest}`,
    );
    expect(portalCookie(null, env)).toBe(
      `${name}=; Path=/portal; Max-Age=0; ${rest}`,
    );
  });
});

describe("login endpoint", () => {
  it("answers before doing anything, the same for every address", async () => {
    await portalClient(boss);
    const known = await login({ email: ` ${EMAIL.toUpperCase()} ` });
    const unknown = await login({ email: "nobody@client.test" });
    expect(known.mailsAtResponse).toBe(0);
    expect(loginMails(outbox)).toHaveLength(1);
    for (const r of [known, unknown]) {
      expect(r.tasks).toBe(1);
      expect(r.res.status).toBe(200);
      expect(r.res.headers.get("cache-control")).toBe("no-store");
      expect(r.res.headers.get("referrer-policy")).toBe("no-referrer");
      expect(r.res.headers.get("set-cookie")).toBeNull();
    }
    expect(await known.res.text()).toBe(await unknown.res.text());
  });

  it("refuses other origins, forms, missing proxy addresses and bad input", async () => {
    const body = { email: EMAIL };
    const refused: [Record<string, string | null>, unknown, number][] = [
      [{ origin: "https://evil.example.test" }, body, 403],
      [{ origin: null }, body, 403],
      [{ origin: "null" }, body, 403],
      [{ "x-forwarded-for": null }, body, 403],
      [{ "content-type": "application/x-www-form-urlencoded" }, body, 400],
      [{}, { email: "not-an-email" }, 422],
      [{}, { email: ["a@b.test"] }, 422],
      [{}, { email: "x".repeat(5000) }, 400],
    ];
    for (const [headers, b, status] of refused) {
      const r = await login(b, headers);
      expect(r.res.status).toBe(status);
      expect(r.tasks).toBe(0);
    }
  });

  it("clears a portal cookie that no longer works, and keeps a live one", async () => {
    await portalClient(boss);
    const raw = await signInToPortal(outbox);
    const live = await login({ email: EMAIL }, { cookie: cookieHeader(raw) });
    expect(live.res.headers.get("set-cookie")).toBeNull();
    const dead = await login(
      { email: EMAIL },
      { cookie: cookieHeader("C".repeat(43)) },
    );
    expect(dead.res.headers.get("set-cookie")).toBe(portalCookie(null));
  });
});

describe("verify endpoint", () => {
  it("sets the cookie, returns only where to go, and ignores redirect input", async () => {
    const { clientId } = await portalClient(boss);
    const token = await linkToken(outbox);
    const res = await handleVerify(
      post("/portal/api/verify?next=https://evil.example.test", {
        token,
        redirectTo: "https://evil.example.test",
        clientId: "00000000-0000-4000-8000-000000000000",
      }),
    );
    expect(res.status).toBe(200);
    const raw = /^chronexa_portal_session=([^;]+);/.exec(
      res.headers.get("set-cookie")!,
    )![1];
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ redirectTo: `/portal/${clientId}` });
    expect(text).not.toContain(raw);
    expect(await readPortalSession(raw)).not.toBeNull();
  });

  it("leads to the company choice when there are several", async () => {
    await portalClient(boss);
    await portalClient(boss);
    const res = await verify(await linkToken(outbox));
    expect(await res.json()).toEqual({ redirectTo: "/portal/companies" });
  });

  it("refuses every bad link with the same answer and no cookie", async () => {
    await portalClient(boss);
    const used = await linkToken(outbox);
    await verify(used);
    const revoked = await linkToken(outbox);
    await db
      .update(portalLoginToken)
      .set({ revokedAt: sql`now()` })
      .where(eq(portalLoginToken.tokenHash, sha256(revoked)));
    const expired = await insertExpired(portalLoginToken, await identityId());
    for (const bad of [
      used,
      revoked,
      expired,
      "D".repeat(43),
      "x",
      undefined,
    ]) {
      const res = await verify(bad);
      expect(res.status).toBe(400);
      expect(res.headers.get("set-cookie")).toBeNull();
      expect(await res.json()).toEqual({
        code: "INVALID_LINK",
        message: INVALID_LINK_MESSAGE,
      });
    }
  });

  it("refuses another origin without using the link", async () => {
    await portalClient(boss);
    const token = await linkToken(outbox);
    for (const origin of ["https://evil.example.test", null])
      expect((await verify(token, { origin })).status).toBe(403);
    expect((await verify(token)).status).toBe(200);
  });
});

describe("staff and portal stay apart", () => {
  it("the same email in both systems shares nothing", async () => {
    await portalClient(boss, boss.email);
    const staffBefore = await db.select().from(staffSession);
    const usersBefore = await db.select().from(user);
    const employeesBefore = await db.select().from(employee);
    const raw = await signInToPortal(outbox, boss.email);
    expect(await readPortalSession(raw)).not.toBeNull();
    expect(await db.select().from(staffSession)).toEqual(staffBefore);
    expect(await db.select().from(user)).toEqual(usersBefore);
    expect(await db.select().from(employee)).toEqual(employeesBefore);

    // A staff session token is worth nothing to the portal, and signing out
    // of the portal leaves the staff session alone.
    const staff = await createSession(boss.userId);
    expect(await readPortalSession(staff.token)).toBeNull();
    await handleLogout(
      post(
        "/portal/api/logout",
        {},
        {
          cookie: `better-auth.session_token=${staff.token}; ${cookieHeader(raw)}`,
        },
      ),
    );
    expect(await readPortalSession(raw)).toBeNull();
    expect(
      await db.select().from(staffSession).where(eq(staffSession.id, staff.id)),
    ).toHaveLength(1);
  });
});

describe("rate limits", () => {
  it("allows 3 links per address in 15 minutes and 5 per hour", async () => {
    await portalClient(boss);
    const endWindow = () =>
      db
        .update(portalRateLimit)
        .set({
          windowStartedAt: sql`now() - interval '16 minutes'`,
          expiresAt: sql`now() - interval '1 minute'`,
        })
        .where(
          eq(portalRateLimit.key, portalRateKey("login-email-15m", EMAIL)),
        );
    for (let i = 0; i < 5; i += 1) await requestLoginLink(EMAIL, CONTEXT);
    expect(loginMails(outbox)).toHaveLength(3);
    await endWindow();
    for (let i = 0; i < 3; i += 1) await requestLoginLink(EMAIL, CONTEXT);
    expect(loginMails(outbox)).toHaveLength(5);
    // Refused requests change nothing: the newest link still works.
    const newest = tokenFrom(loginMails(outbox)[4]);
    expect(await consumeLoginToken(newest, CONTEXT)).not.toBeNull();
  });

  it("counts concurrent requests exactly", async () => {
    await portalClient(boss);
    await Promise.all(
      Array.from({ length: 10 }, () => requestLoginLink(EMAIL, CONTEXT)),
    );
    expect(loginMails(outbox)).toHaveLength(3);
  });

  it("counts unknown addresses too, and stores no address", async () => {
    const unknown = "nobody@client.test";
    for (let i = 0; i < 2; i += 1) await requestLoginLink(unknown, CONTEXT);
    await login({ email: unknown });
    const rows = await db.select().from(portalRateLimit);
    expect(
      rows.find((r) => r.key === portalRateKey("login-email-15m", unknown))
        ?.count,
    ).toBe(3);
    expect(JSON.stringify(rows)).not.toContain("nobody");
    expect(JSON.stringify(rows)).not.toContain("203.0.113");
    for (const r of rows) expect(r.key).toMatch(/^[a-z0-9-]+:[0-9a-f]{64}$/);
  });

  it("limits each address of origin, and a whole IPv6 /64 as one", async () => {
    const from = (ip: string) =>
      login({ email: "nobody@client.test" }, { "x-forwarded-for": ip });
    for (let i = 0; i < LOGIN_IP_RULE.max; i += 1)
      expect((await from(`2001:db8:1:2::${i + 1}`)).res.status).toBe(200);
    const over = await from("2001:db8:1:2:ffff::1");
    expect(over.res.status).toBe(429);
    expect(over.res.headers.get("retry-after")).toBe("900");
    expect(over.tasks).toBe(0);
    expect((await from("2001:db8:1:3::1")).res.status).toBe(200);
  });

  it("is not escaped with forged forwarding headers", async () => {
    let last = 0;
    for (let i = 0; i <= LOGIN_IP_RULE.max; i += 1) {
      const r = await login(
        { email: "nobody@client.test" },
        {
          "x-forwarded-for": `198.51.100.${i + 1}, 203.0.113.60`,
          "x-real-ip": `198.51.100.${i + 1}`,
          "x-chronexa-client-ip": `198.51.100.${i + 1}`,
        },
      );
      last = r.res.status;
    }
    expect(last).toBe(429);
  });

  it("limits verification separately", async () => {
    await portalClient(boss);
    const token = await linkToken(outbox);
    for (let i = 0; i < VERIFY_IP_RULE.max; i += 1)
      expect((await verify("E".repeat(43))).status).toBe(400);
    expect((await verify(token)).status).toBe(429);
    // Not used up, and neither another caller nor the login page is affected.
    expect(
      (await verify(token, { "x-forwarded-for": "203.0.113.51" })).status,
    ).toBe(200);
    expect((await login({ email: EMAIL })).res.status).toBe(200);
  });

  it("does not share its counts with activation emails", async () => {
    const { clientId } = await portalClient(boss);
    for (let i = 0; i < 4; i += 1) await requestLoginLink(EMAIL, CONTEXT);
    expect(
      await resendActivationEmail(boss, await accessRef(boss, clientId)),
    ).toEqual({ emailSent: true });
  });

  it("fails closed without the secret", () => {
    const saved = process.env.BETTER_AUTH_SECRET;
    try {
      process.env.BETTER_AUTH_SECRET = "too-short";
      expect(() => portalRateKey("login-ip", "203.0.113.1")).toThrow();
    } finally {
      process.env.BETTER_AUTH_SECRET = saved;
    }
  });
});

describe("cleanup", () => {
  it("deletes only ended windows and long-expired rows", async () => {
    await portalClient(boss);
    const id = await identityId();
    const day = 24 * 60;
    const oldLink = await insertExpired(portalLoginToken, id, 31 * day);
    const oldSession = await insertExpired(portalSession, id, 31 * day);
    const keptSession = await insertExpired(portalSession, id, 29 * day);
    // Signing in closes the old link: an identity has one open link at most.
    const live = await signInToPortal(outbox);
    const keptLink = await insertExpired(portalLoginToken, id, 29 * day);
    const open = await linkToken(outbox);
    expect(await allTokens()).toHaveLength(4);
    await db.insert(portalRateLimit).values({
      key: "test:ended",
      count: 1,
      windowStartedAt: sql`now() - interval '2 hours'`,
      expiresAt: sql`now() - interval '1 hour'`,
    });
    const limits = (await db.select().from(portalRateLimit)).length;
    await cleanUpPortalLogins();
    const links = (await allTokens()).map((t) => t.tokenHash);
    expect(links).toHaveLength(3);
    expect(links).toContain(sha256(keptLink));
    expect(links).not.toContain(sha256(oldLink));
    const sessions = (await allSessions()).map((s) => s.tokenHash);
    expect(sessions).toHaveLength(2);
    expect(sessions).toContain(sha256(keptSession));
    expect(sessions).not.toContain(sha256(oldSession));
    expect(await db.select().from(portalRateLimit)).toHaveLength(limits - 1);
    expect(await readPortalSession(live)).not.toBeNull();
    expect(await consumeLoginToken(open, CONTEXT)).not.toBeNull();
    expect(await db.select().from(portalIdentity)).toHaveLength(1);
  });
});

describe("privacy", () => {
  it("never writes a token, hash, link or address to the audit log or console", async () => {
    const logs: string[] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const)
      vi.spyOn(console, level).mockImplementation((...args) => {
        logs.push(args.map(String).join(" "));
      });
    await portalClient(boss);
    await login({ email: EMAIL });
    const token = tokenFrom(loginMails(outbox)[0]);
    const res = await verify(token);
    const raw = /=([^;]+);/.exec(res.headers.get("set-cookie")!)![1];
    await handleLogout(
      post("/portal/api/logout", {}, { cookie: cookieHeader(raw) }),
    );
    outbox.failing = true;
    await requestLoginLink(EMAIL, CONTEXT);

    const entries = (
      await Promise.all(
        [
          "portal.login_link_issued",
          "portal.login",
          "portal.logout",
          "portal.login_email_failed",
        ].map(auditOf),
      )
    ).flat();
    expect(entries.map((e) => [e.action, e.actorType, e.actorUserId])).toEqual([
      ["portal.login_link_issued", "system", null],
      ["portal.login_link_issued", "system", null],
      ["portal.login", "portal", null],
      ["portal.logout", "portal", null],
      ["portal.login_email_failed", "system", null],
    ]);
    const written = JSON.stringify(entries) + logs.join("\n");
    for (const secret of [
      token,
      raw,
      sha256(token),
      sha256(raw),
      "#token=",
      EMAIL,
    ])
      expect(written).not.toContain(secret);
  });

  it("a wrong link leaves no audit entry", async () => {
    await verify("F".repeat(43));
    expect(await auditOf("portal.login")).toEqual([]);
  });
});

describe("a login waiting for an archive", () => {
  it("finds its access gone", async () => {
    const { clientId } = await portalClient(boss);
    const token = await linkToken(outbox);
    const { client: holder, pid } = await openConnection();
    await holder.query("begin");
    await holder.query("select 1 from client where id = $1 for update", [
      clientId,
    ]);
    const pending = consumeLoginToken(token, CONTEXT);
    await backendBlockedBy(pid);
    await holder.query(
      "update client set portal_enabled = false where id = $1",
      [clientId],
    );
    await holder.query("commit");
    expect(await pending).toBeNull();
    expect(await allSessions()).toEqual([]);
  });

  it("sees a dependency switched off while it waited", async () => {
    await portalClient(boss);
    const token = await linkToken(outbox);
    const { client: holder, pid } = await openConnection();
    await holder.query("begin");
    await holder.query("select 1 from module_setting for update");
    const pending = consumeLoginToken(token, CONTEXT);
    await backendBlockedBy(pid);
    // A new row: invisible to the statement that is already waiting.
    await holder.query(
      `insert into module_setting (module_key, enabled) values ('projects', false)
       on conflict (module_key) do update set enabled = false`,
    );
    await holder.query("commit");
    expect(await pending).toBeNull();
  });
});
