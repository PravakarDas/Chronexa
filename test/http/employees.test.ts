// Employee management over real HTTP, against the production build on
// chronexa_test: employee pages and their permissions, the public invitation
// endpoints (/api/invitations/*), invitation acceptance, Better Auth password
// reset, and session revocation on deactivation.
//
// Mail: the server under test sends to the in-process SMTP sink started here
// (test/http/smtp-sink.ts, 127.0.0.1 only; see test/http/server.ts). Employees
// are created through the service layer in this process (server actions have
// no stable HTTP surface); that process is pointed at the same sink, so every
// link and token in these tests travelled through real SMTP.
//
// Synthetic users only; passwords are random per run and never printed.
import { randomBytes, randomUUID } from "node:crypto";
import { hashPassword } from "better-auth/crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db, pool } from "@/db";
import { account, user, verification } from "@/db/schema";
import { auditLog } from "@/server/core/audit/schema";
import type { Actor } from "@/server/core/authz/actor";
import { bootstrapProtectedAdmin } from "@/server/modules/access/bootstrap";
import { employee } from "@/server/modules/access/schema";
import {
  activateEmployee,
  createEmployee as createEmployeeService,
  deactivateEmployee,
} from "@/server/modules/employees/employee-service";
import {
  resendInvitation,
  revokeInvitation,
} from "@/server/modules/employees/invitation-service";
import { ACCEPT_RULE } from "@/server/modules/employees/public-api";
import { employeeInvitation } from "@/server/modules/employees/schema";
import { actorOf } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import {
  createEmployee,
  createRoleWithGrants,
  createUser,
  roleIdByKey,
} from "@/test/fixtures";
import { assertConnectedToTestDatabase } from "@/test/test-database";
import { baseUrl, get, postJson, signIn, summary } from "./client";
import {
  type CapturedMail,
  HTTP_TEST_SMTP_PORT,
  mailText,
  startSmtpSink,
} from "./smtp-sink";

type Who =
  | "superAdmin"
  | "admin"
  | "manager"
  | "developer"
  | "hr"
  | "viewerOwn";

const password = randomBytes(18).toString("base64url");
// Satisfies lib/password-policy.ts: 12+ chars, upper, lower, digit, special.
const newPassword = () => `Aa1!${randomBytes(12).toString("hex")}`.slice(0, 24);
const WEAK_PASSWORD = "short1A!";

const users = {} as Record<Who, { id: string; email: string }>;
const cookies = {} as Record<Who, string>;
let superAdmin: Actor;
let developerRoleId: string;
let sink: Awaited<ReturnType<typeof startSmtpSink>>;

// Distinct simulated client addresses, so tests never share a rate-limit
// bucket (TEST-NET-2, 198.51.100.0/24 and neighbours).
let ipCounter = 0;
function nextIp(): string {
  ipCounter += 1;
  return `198.51.${100 + Math.floor(ipCounter / 250)}.${(ipCounter % 250) + 1}`;
}

const SAVED_ENV_KEYS = [
  "SMTP_HOST",
  "SMTP_PORT",
  "SMTP_SECURE",
  "SMTP_REQUIRE_TLS",
  "SMTP_USER",
  "SMTP_PASSWORD",
  "MAIL_FROM",
  "BETTER_AUTH_URL",
  "INVITATION_TTL_HOURS",
] as const;
const savedEnv: Partial<Record<(typeof SAVED_ENV_KEYS)[number], string>> = {};

async function withPassword(u: { id: string }, pw = password) {
  await db.insert(account).values({
    id: randomUUID(),
    accountId: u.id,
    providerId: "credential",
    userId: u.id,
    password: await hashPassword(pw),
  });
}

beforeAll(async () => {
  await assertConnectedToTestDatabase((q) => pool.query(q));
  await resetDatabase();

  sink = await startSmtpSink();
  // Mail sent from this process (service-layer invitations) goes to the same
  // sink, with links pointing at the server under test.
  for (const k of SAVED_ENV_KEYS) savedEnv[k] = process.env[k];
  Object.assign(process.env, {
    SMTP_HOST: "127.0.0.1",
    SMTP_PORT: String(HTTP_TEST_SMTP_PORT),
    SMTP_SECURE: "false",
    SMTP_REQUIRE_TLS: "false",
    SMTP_USER: "",
    SMTP_PASSWORD: "",
    MAIL_FROM: "Chronexa Test <no-reply@example.test>",
    BETTER_AUTH_URL: baseUrl(),
    INVITATION_TTL_HOURS: "",
  });

  const sa = await createUser("HTTP Emp Super Admin");
  await bootstrapProtectedAdmin(db, sa.email);
  await withPassword(sa);
  users.superAdmin = sa;
  for (const who of ["admin", "manager", "developer"] as const) {
    const u = await createEmployee(who, { name: `HTTP Emp ${who}` });
    await withPassword(u);
    users[who] = u;
  }

  await createRoleWithGrants("http_hr", [
    ["employees.view", "all"],
    ["employees.create", null],
    ["employees.invite", null],
    ["employees.update", null],
    ["employees.deactivate", null],
    ["employees.activate", null],
    ["employees.view_activity", "all"],
  ]);
  const hr = await createEmployee("http_hr", { name: "HTTP Emp HR" });
  await withPassword(hr);
  users.hr = hr;

  await createRoleWithGrants("http_emp_viewer_own", [
    ["employees.view", "own"],
  ]);
  const viewer = await createEmployee("http_emp_viewer_own", {
    name: "HTTP Emp Viewer",
  });
  await withPassword(viewer);
  users.viewerOwn = viewer;

  developerRoleId = await roleIdByKey("developer");
  superAdmin = await actorOf(sa.id);

  // Canary: these accounts exist only in chronexa_test.
  try {
    cookies.superAdmin = await signIn(users.superAdmin.email, password);
  } catch (e) {
    throw new Error(
      `The test server is not using chronexa_test (${(e as Error).message}).`,
    );
  }
  for (const who of Object.keys(users) as Who[]) {
    if (!cookies[who]) cookies[who] = await signIn(users[who].email, password);
  }
});

afterAll(async () => {
  for (const k of SAVED_ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  await sink?.close();
});

// ------------------------------------------------------------------ helpers

function tokenIn(m: CapturedMail, path: string): string {
  const text = mailText(m);
  const re = new RegExp(`${path.replace(/\//g, "\\/")}#token=([A-Za-z0-9_-]+)`);
  const hit = re.exec(text);
  if (!hit) throw new Error(`No ${path} link in the captured email.`);
  return hit[1];
}

function mailsTo(email: string): CapturedMail[] {
  return sink.messages.filter((m) =>
    m.to.some((t) => t.toLowerCase() === email.toLowerCase()),
  );
}

async function waitForMailTo(email: string, after = 0): Promise<CapturedMail> {
  await sink.waitFor(() => mailsTo(email).length > after);
  return mailsTo(email)[after];
}

/** Creates an invited employee and returns the token from the emailed link. */
async function invite(label: string, actor: Actor = superAdmin) {
  const email = `invitee-${label}-${randomUUID().slice(0, 8)}@example.test`;
  const r = await createEmployeeService(actor, {
    name: `Invitee ${label}`,
    email,
    roleId: developerRoleId,
  });
  expect(r.invitationSent).toBe(true);
  const mail = await waitForMailTo(email);
  return { userId: r.userId, email, token: tokenIn(mail, "/invite") };
}

const preview = (body: unknown, ip = nextIp()) =>
  postJson("/api/invitations/preview", body, "", { "x-forwarded-for": ip });

const accept = (body: unknown, ip = nextIp()) =>
  postJson("/api/invitations/accept", body, "", { "x-forwarded-for": ip });

async function statusAndJson(p: Promise<Response>) {
  const r = await p;
  const text = await r.text();
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: r.status, body, text, headers: r.headers };
}

async function signInStatus(email: string, pw: string): Promise<number> {
  const r = await postJson(
    "/api/auth/sign-in/email",
    { email, password: pw },
    "",
    {
      "x-forwarded-for": nextIp(),
    },
  );
  await r.arrayBuffer();
  return r.status;
}

async function versionOf(userId: string): Promise<number> {
  const [row] = await db
    .select({ version: employee.version })
    .from(employee)
    .where(eq(employee.userId, userId));
  return row.version;
}

async function auditText(): Promise<string> {
  const rows = await db.select().from(auditLog);
  return JSON.stringify(rows);
}

const FORBIDDEN = "→/forbidden";

// ------------------------------------------------------------- page access

describe("public token pages", () => {
  it.each(["/invite", "/reset-password", "/forgot-password"])(
    "%s is reachable without a session and is not cached, indexed or referred",
    async (page) => {
      const r = await get(page);
      await r.arrayBuffer();
      expect(r.status).toBe(200);
      expect(r.headers.get("referrer-policy")).toBe("no-referrer");
      expect(r.headers.get("x-robots-tag")).toContain("noindex");
      expect(r.headers.get("cache-control") ?? "").toContain("no-store");
    },
  );

  it.each(["/invite", "/reset-password"])(
    "%s is shown to a signed-in user too (a redirect would drop the fragment)",
    async (page) => {
      expect(await summary(page, cookies.developer)).toBe("200");
    },
  );
});

describe("employee pages", () => {
  it("anonymous visitors are sent to sign-in", async () => {
    expect(await summary("/admin/employees/new")).toBe("→/sign-in");
    expect(await summary(`/admin/employees/${users.developer.id}`)).toBe(
      "→/sign-in",
    );
  });

  it.each([
    ["superAdmin", "200"],
    ["hr", "200"],
    ["admin", FORBIDDEN],
    ["manager", FORBIDDEN],
    ["developer", FORBIDDEN],
    ["viewerOwn", FORBIDDEN],
  ] as const)("/admin/employees/new for %s → %s", async (who, expected) => {
    expect(await summary("/admin/employees/new", cookies[who])).toBe(expected);
  });

  it("the New employee button is shown only with employees.create", async () => {
    const withCreate = await (await get("/admin/employees", cookies.hr)).text();
    const without = await (await get("/admin/employees", cookies.admin)).text();
    expect(withCreate).toContain('href="/admin/employees/new"');
    expect(without).not.toContain('href="/admin/employees/new"');
  });

  it("details page: all-scope viewers see any employee", async () => {
    for (const who of ["superAdmin", "admin", "manager", "hr"] as const) {
      expect(
        await summary(`/admin/employees/${users.developer.id}`, cookies[who]),
      ).toBe("200");
    }
  });

  it("details page: own-scope viewers see only themselves", async () => {
    expect(
      await summary(
        `/admin/employees/${users.viewerOwn.id}`,
        cookies.viewerOwn,
      ),
    ).toBe("200");
    expect(
      await summary(
        `/admin/employees/${users.developer.id}`,
        cookies.viewerOwn,
      ),
    ).toBe("404");
  });

  it("details page: no employees.view → forbidden", async () => {
    expect(
      await summary(`/admin/employees/${users.admin.id}`, cookies.developer),
    ).toBe(FORBIDDEN);
  });

  it.each([
    "/admin/employees/not-a-uuid",
    "/admin/employees/00000000-0000-4000-8000-000000000000",
  ])("details page %s → 404", async (path) => {
    expect(await summary(path, cookies.superAdmin)).toBe("404");
  });

  it("details page never renders invitation tokens or hashes", async () => {
    const inv = await invite("detail-page");
    const page = await (
      await get(`/admin/employees/${inv.userId}`, cookies.superAdmin)
    ).text();
    const [row] = await db
      .select({ hash: employeeInvitation.tokenHash })
      .from(employeeInvitation)
      .where(eq(employeeInvitation.employeeUserId, inv.userId));
    expect(page).toContain(inv.email);
    expect(page).not.toContain(inv.token);
    expect(page).not.toContain(row.hash);
  });
});

// --------------------------------------------- public invitation endpoints

describe("invitation endpoints: request guards", () => {
  it("refuse a cross-origin request", async () => {
    const r = await statusAndJson(
      postJson("/api/invitations/preview", { token: "x" }, "", {
        origin: "https://evil.example",
        "x-forwarded-for": nextIp(),
      }),
    );
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ code: "FORBIDDEN" });
  });

  it("refuse a request without Origin", async () => {
    const r = await postJson("/api/invitations/accept", { token: "x" }, "", {
      origin: null,
      "x-forwarded-for": nextIp(),
    });
    await r.arrayBuffer();
    expect(r.status).toBe(403);
  });

  it("refuse a request that did not come through the trusted proxy", async () => {
    const r = await statusAndJson(
      postJson("/api/invitations/preview", { token: "x" }, "", {
        "x-forwarded-for": null,
      }),
    );
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ code: "CLIENT_IP_UNAVAILABLE" });
  });

  it("refuse a non-JSON body", async () => {
    const r = await fetch(`${baseUrl()}/api/invitations/preview`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: baseUrl(),
        "x-forwarded-for": nextIp(),
      },
      body: "token=abc",
    });
    expect(r.status).toBe(400);
    expect(await r.json()).toMatchObject({ code: "VALIDATION" });
  });

  it("refuse an oversized body", async () => {
    const r = await statusAndJson(preview({ token: "A".repeat(10_000) }));
    expect(r.status).toBe(400);
  });

  it("refuse a JSON array body", async () => {
    const r = await statusAndJson(preview(["token"]));
    expect(r.status).toBe(400);
  });

  it("send no-store and no-referrer on every response", async () => {
    const r = await statusAndJson(preview({ token: "A".repeat(43) }));
    expect(r.headers.get("cache-control")).toContain("no-store");
    expect(r.headers.get("referrer-policy")).toBe("no-referrer");
  });

  it("are not reachable with GET", async () => {
    const r = await fetch(`${baseUrl()}/api/invitations/preview`, {
      headers: { "x-forwarded-for": nextIp() },
      redirect: "manual",
    });
    await r.arrayBuffer();
    expect(r.status).toBe(405);
  });

  it(`accept is rate limited (${ACCEPT_RULE.max} per ${ACCEPT_RULE.window} s per IP)`, async () => {
    const ip = nextIp();
    const statuses: number[] = [];
    for (let i = 0; i < ACCEPT_RULE.max; i += 1) {
      const r = await accept(
        { token: "B".repeat(43), password: newPassword() },
        ip,
      );
      await r.arrayBuffer();
      statuses.push(r.status);
    }
    expect(statuses).toEqual(Array(ACCEPT_RULE.max).fill(400));
    const limited = await accept(
      { token: "B".repeat(43), password: newPassword() },
      ip,
    );
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await limited.json()).toMatchObject({ code: "RATE_LIMITED" });
    // Another client is unaffected.
    const other = await accept({
      token: "B".repeat(43),
      password: newPassword(),
    });
    await other.arrayBuffer();
    expect(other.status).toBe(400);
  });
});

describe("invitation acceptance over HTTP", () => {
  it("full flow: email → preview → weak password refused → accept → sign in", async () => {
    const inv = await invite("full");

    // The invited user has no password yet and cannot sign in.
    expect(await signInStatus(inv.email, newPassword())).toBe(401);

    // The emailed link points at this server's /invite page, token in the fragment.
    const mail = mailsTo(inv.email)[0];
    expect(mailText(mail)).toContain(`${baseUrl()}/invite#token=`);
    expect(mailText(mail)).not.toMatch(/\/invite\?token=/);

    const p = await statusAndJson(preview({ token: inv.token }));
    expect(p.status).toBe(200);
    expect(p.body).toMatchObject({ valid: true, name: "Invitee full" });
    // Masked address only; never the full address, the token or its hash.
    expect((p.body as { email: string }).email).toMatch(/^i\*+@example\.test$/);
    expect(p.text).not.toContain(inv.email);
    expect(p.text).not.toContain(inv.token);

    const weak = await statusAndJson(
      accept({ token: inv.token, password: WEAK_PASSWORD }),
    );
    expect(weak.status).toBe(422);
    expect(weak.body).toMatchObject({ code: "VALIDATION" });
    // A refused password does not consume the token.
    expect(
      (await statusAndJson(preview({ token: inv.token }))).body,
    ).toMatchObject({ valid: true });

    const pw = newPassword();
    const ok = await statusAndJson(accept({ token: inv.token, password: pw }));
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ ok: true });
    // Acceptance signs nobody in.
    expect(
      ok.headers.getSetCookie().some((c) => c.includes("session_token")),
    ).toBe(false);

    const [row] = await db
      .select({ status: employee.status, verified: user.emailVerified })
      .from(employee)
      .innerJoin(user, eq(user.id, employee.userId))
      .where(eq(employee.userId, inv.userId));
    expect(row).toEqual({ status: "active", verified: true });

    // Single use.
    const again = await statusAndJson(
      accept({ token: inv.token, password: pw }),
    );
    expect(again.status).toBe(400);
    expect(again.body).toMatchObject({ code: "INVALID_INVITATION" });
    expect((await statusAndJson(preview({ token: inv.token }))).body).toEqual({
      valid: false,
    });

    // The new employee signs in normally and reaches the dashboard.
    const cookie = await signIn(inv.email, pw);
    expect(await summary("/dashboard", cookie)).toBe("200");

    const audit = await auditText();
    expect(audit).toContain("employee.invitation_accepted");
    expect(audit).not.toContain(inv.token);
  });

  it("unknown, malformed and missing tokens all look the same", async () => {
    for (const token of ["A".repeat(43), "short", "", 42, null]) {
      const p = await statusAndJson(preview({ token }));
      expect(p.status).toBe(200);
      expect(p.body).toEqual({ valid: false });
      const a = await statusAndJson(accept({ token, password: newPassword() }));
      expect(a.status).toBe(400);
      expect(a.body).toMatchObject({ code: "INVALID_INVITATION" });
    }
  });

  it("exactly one of two concurrent accepts succeeds", async () => {
    const inv = await invite("race");
    const [a, b] = await Promise.all([
      statusAndJson(accept({ token: inv.token, password: newPassword() })),
      statusAndJson(accept({ token: inv.token, password: newPassword() })),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 400]);
    const accounts = await db
      .select({ id: account.id })
      .from(account)
      .where(eq(account.userId, inv.userId));
    expect(accounts).toHaveLength(1);
  });

  it("resending replaces the token: the old link stops working", async () => {
    const inv = await invite("resend");
    const r = await resendInvitation(superAdmin, {
      employeeUserId: inv.userId,
    });
    expect(r.sent).toBe(true);
    const second = await waitForMailTo(inv.email, 1);
    const fresh = tokenIn(second, "/invite");
    expect(fresh).not.toBe(inv.token);

    expect((await statusAndJson(preview({ token: inv.token }))).body).toEqual({
      valid: false,
    });
    expect(
      (
        await statusAndJson(
          accept({ token: inv.token, password: newPassword() }),
        )
      ).status,
    ).toBe(400);
    expect(
      (await statusAndJson(accept({ token: fresh, password: newPassword() })))
        .status,
    ).toBe(200);
  });

  it("a cancelled invitation cannot be used", async () => {
    const inv = await invite("revoke");
    expect(
      await revokeInvitation(superAdmin, { employeeUserId: inv.userId }),
    ).toEqual({ revoked: true });
    expect((await statusAndJson(preview({ token: inv.token }))).body).toEqual({
      valid: false,
    });
    expect(
      (
        await statusAndJson(
          accept({ token: inv.token, password: newPassword() }),
        )
      ).status,
    ).toBe(400);
  });

  it("deactivating an invited employee invalidates their link", async () => {
    const inv = await invite("deactivated");
    await deactivateEmployee(superAdmin, {
      employeeUserId: inv.userId,
      expectedVersion: await versionOf(inv.userId),
    });
    expect(
      (
        await statusAndJson(
          accept({ token: inv.token, password: newPassword() }),
        )
      ).status,
    ).toBe(400);
  });

  it("an employee created by a delegated HR role is invited the same way", async () => {
    const hr = await actorOf(users.hr.id);
    const inv = await invite("by-hr", hr);
    expect(
      (
        await statusAndJson(
          accept({ token: inv.token, password: newPassword() }),
        )
      ).status,
    ).toBe(200);
  });
});

// ------------------------------------------------------------- deactivation

describe("deactivation over HTTP", () => {
  it("signs the employee out everywhere at once; activation needs a new sign-in", async () => {
    const u = await createEmployee("developer", { name: "HTTP Emp Leaver" });
    await withPassword(u);
    const first = await signIn(u.email, password);
    const second = await signIn(u.email, password);
    expect(await summary("/dashboard", first)).toBe("200");

    const r = await deactivateEmployee(superAdmin, {
      employeeUserId: u.id,
      expectedVersion: await versionOf(u.id),
    });
    expect(r.sessionsRevoked).toBe(2);
    expect(await summary("/dashboard", first)).toBe("→/sign-in");
    expect(await summary("/dashboard", second)).toBe("→/sign-in");

    // Credentials still verify, but an inactive employee gets no access.
    const inactiveCookie = await signIn(u.email, password);
    expect(await summary("/dashboard", inactiveCookie)).toBe("→/no-access");

    const a = await activateEmployee(superAdmin, {
      employeeUserId: u.id,
      expectedVersion: await versionOf(u.id),
    });
    expect(a.status).toBe("active");
    const back = await signIn(u.email, password);
    expect(await summary("/dashboard", back)).toBe("200");
  });
});

// ---------------------------------------------------------- password reset

describe("password reset over HTTP", () => {
  const request = (email: string, ip = nextIp()) =>
    statusAndJson(
      postJson("/api/auth/request-password-reset", { email }, "", {
        "x-forwarded-for": ip,
      }),
    );
  const reset = (token: string, pw: string, ip = nextIp()) =>
    statusAndJson(
      postJson("/api/auth/reset-password", { token, newPassword: pw }, "", {
        "x-forwarded-for": ip,
      }),
    );

  it("active employee: email → weak password refused → reset → old sessions gone", async () => {
    const u = await createEmployee("developer", { name: "HTTP Emp Forgetful" });
    await withPassword(u);
    const oldCookie = await signIn(u.email, password);

    const r = await request(u.email);
    expect(r.status).toBe(200);
    const mail = await waitForMailTo(u.email);
    expect(mailText(mail)).toContain(`${baseUrl()}/reset-password#token=`);
    const token = tokenIn(mail, "/reset-password");

    // Stored hashed: the raw token is nowhere in the verification table.
    const rows = await db.select().from(verification);
    expect(JSON.stringify(rows)).not.toContain(token);

    const weak = await reset(token, WEAK_PASSWORD);
    expect(weak.status).toBe(400);
    const policy = await reset(token, "alllowercase-no-digits");
    expect(policy.status).toBe(400);
    expect(policy.body).toMatchObject({ code: "PASSWORD_POLICY" });

    const pw = newPassword();
    const ok = await reset(token, pw);
    expect(ok.status).toBe(200);

    // Sessions revoked; old password gone; new one works.
    expect(await summary("/dashboard", oldCookie)).toBe("→/sign-in");
    expect(await signInStatus(u.email, password)).toBe(401);
    const fresh = await signIn(u.email, pw);
    expect(await summary("/dashboard", fresh)).toBe("200");

    // Single use.
    expect((await reset(token, newPassword())).status).toBe(400);

    const audit = await auditText();
    expect(audit).toContain("employee.password_reset");
    expect(audit).not.toContain(token);
  });

  it("invited, inactive, non-employee and unknown addresses get the same answer and no email", async () => {
    const invited = await invite("reset-invited");
    const inactive = await createEmployee("developer", {
      name: "HTTP Emp Gone",
      status: "inactive",
    });
    await withPassword(inactive);
    const outsider = await createUser("HTTP Emp Outsider");
    await withPassword(outsider);
    const unknown = `nobody-${randomUUID().slice(0, 8)}@example.test`;

    const known = await createEmployee("developer", { name: "HTTP Emp Known" });
    await withPassword(known);
    const reference = await request(known.email);
    await waitForMailTo(known.email);

    const before = {
      invited: mailsTo(invited.email).length,
      inactive: mailsTo(inactive.email).length,
      outsider: mailsTo(outsider.email).length,
      unknown: mailsTo(unknown).length,
    };
    for (const email of [
      invited.email,
      inactive.email,
      outsider.email,
      unknown,
    ]) {
      const r = await request(email);
      expect(r.status).toBe(reference.status);
      expect(r.body).toEqual(reference.body);
    }
    // Give any (wrongly) queued email time to arrive before asserting none did.
    await new Promise((res) => setTimeout(res, 2_000));
    expect(mailsTo(invited.email).length).toBe(before.invited);
    expect(mailsTo(inactive.email).length).toBe(before.inactive);
    expect(mailsTo(outsider.email).length).toBe(before.outsider);
    expect(mailsTo(unknown).length).toBe(before.unknown);

    // And no reset token was stored for them.
    const ids = [invited.userId, inactive.id, outsider.id];
    const stored = await db
      .select({ value: verification.value })
      .from(verification)
      .where(inArray(verification.value, ids));
    expect(stored).toEqual([]);
  });

  it("an unknown or forged reset token is refused", async () => {
    expect((await reset("A".repeat(24), newPassword())).status).toBe(400);
  });
});
