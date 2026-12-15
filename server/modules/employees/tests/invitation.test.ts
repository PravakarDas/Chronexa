// Staff invitations end to end (service + public handler + Better Auth
// sign-in) against chronexa_test. Mail goes to an in-memory outbox.
import { randomBytes } from "node:crypto";
import { betterAuth } from "better-auth";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/db";
import { account, user } from "@/db/schema";
import { authOptions } from "@/lib/auth";
import { auditLog } from "@/server/core/audit/schema";
import { loadActor } from "@/server/core/authz/actor";
import { CLIENT_IP_HEADER } from "@/server/core/trusted-proxy";
import { listEmployees } from "@/server/modules/access/assignment-service";
import { employee } from "@/server/modules/access/schema";
import {
  createEmployee as createEmployeeService,
  deactivateEmployee,
} from "@/server/modules/employees/employee-service";
import {
  acceptInvitation,
  MAX_SENDS_PER_HOUR,
  maskEmail,
  previewInvitation,
  resendInvitation,
  revokeInvitation,
} from "@/server/modules/employees/invitation-service";
import {
  handleAccept,
  handlePreview,
} from "@/server/modules/employees/public-api";
import { actorOf, errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import {
  createEmployee,
  createRoleWithGrants,
  roleIdByKey,
} from "@/test/fixtures";
import { installOutbox } from "@/test/mail";

const outbox = installOutbox();
const BASE = "http://127.0.0.1:3999";
const GOOD_PASSWORD = "Str0ng!Passw0rd";

let ctx: Awaited<ReturnType<typeof setupAccess>>;
let hr: Awaited<ReturnType<typeof actorOf>>;
let ip = 0;
const nextIp = () => `198.51.100.${(ip = (ip % 250) + 1)}`;

beforeEach(async () => {
  process.env.BETTER_AUTH_URL = BASE;
  await resetDatabase();
  ctx = await setupAccess();
  await createRoleWithGrants("hr", [
    ["employees.view", "all"],
    ["employees.create", null],
    ["employees.invite", null],
    ["employees.deactivate", null],
  ]);
  hr = await actorOf((await createEmployee("hr")).id);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function invite(email = "invitee@example.test") {
  const { userId } = await createEmployeeService(hr, {
    name: "Invited Person",
    email,
    roleId: await roleIdByKey("developer"),
  });
  return { userId, token: outbox.lastToken() };
}

function signIn(email: string, password: string) {
  const auth = betterAuth(
    authOptions({
      BETTER_AUTH_URL: BASE,
      BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET,
    }),
  );
  return auth.handler(
    new Request(`${BASE}/api/auth/sign-in/email`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: BASE,
        [CLIENT_IP_HEADER]: nextIp(),
      },
      body: JSON.stringify({ email, password }),
    }),
  );
}

function publicRequest(
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
) {
  return new Request(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE, ...headers },
    body: JSON.stringify(body),
  });
}

describe("accepting an invitation", () => {
  it("sets the password, activates the account, and only then allows sign-in", async () => {
    const { userId, token } = await invite();
    expect((await signIn("invitee@example.test", GOOD_PASSWORD)).status).toBe(
      401,
    );
    expect((await loadActor(db, userId, { via: "test" }))?.hasAccess).toBe(
      false,
    );

    await acceptInvitation(
      { token, password: GOOD_PASSWORD },
      { ip: "203.0.113.9" },
    );

    const [emp] = await db
      .select()
      .from(employee)
      .where(eq(employee.userId, userId));
    expect(emp.status).toBe("active");
    const [u] = await db.select().from(user).where(eq(user.id, userId));
    expect(u.emailVerified).toBe(true);
    const accounts = await db
      .select()
      .from(account)
      .where(eq(account.userId, userId));
    expect(accounts).toHaveLength(1);
    expect(accounts[0].providerId).toBe("credential");
    expect(accounts[0].password).not.toContain(GOOD_PASSWORD);

    expect((await signIn("invitee@example.test", GOOD_PASSWORD)).status).toBe(
      200,
    );
    expect((await loadActor(db, userId, { via: "test" }))?.hasAccess).toBe(
      true,
    );

    const [entry] = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "employee.invitation_accepted"));
    expect(entry).toMatchObject({ actorUserId: userId, entityId: userId });
    expect(JSON.stringify(entry)).not.toContain(token);
    expect(JSON.stringify(entry)).not.toContain(GOOD_PASSWORD);
  });

  it("is single use", async () => {
    const { token } = await invite();
    await acceptInvitation({ token, password: GOOD_PASSWORD });
    expect(
      await errorCode(
        acceptInvitation({ token, password: "An0ther!Passw0rd" }),
      ),
    ).toBe("CONFLICT");
    expect(await previewInvitation(token)).toBeNull();
  });

  it("two concurrent accepts with the same token: exactly one succeeds", async () => {
    const { userId, token } = await invite();
    const results = await Promise.all(
      Array.from({ length: 4 }, (_, i) =>
        errorCode(acceptInvitation({ token, password: `Str0ng!Passw0rd${i}` })),
      ),
    );
    expect(results.filter((r) => r === "OK")).toHaveLength(1);
    expect(results.filter((r) => r === "CONFLICT")).toHaveLength(3);
    expect(
      await db.select().from(account).where(eq(account.userId, userId)),
    ).toHaveLength(1);
  });

  it("expires", async () => {
    const { token } = await invite();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 72 * 3_600_000 + 1000);
    expect(await previewInvitation(token)).toBeNull();
    expect(
      await errorCode(acceptInvitation({ token, password: GOOD_PASSWORD })),
    ).toBe("CONFLICT");
    vi.useRealTimers();
    // Shown as expired in the directory once the clock passes expiry.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 73 * 3_600_000);
    const expiredRows = (await listEmployees(hr, {})).rows.filter(
      (r) => r.displayStatus === "expired",
    );
    expect(expiredRows).toHaveLength(1);
  });

  it("rejects a weak password without consuming the token", async () => {
    const { token } = await invite();
    for (const weak of [
      "short1!A",
      "alllowercase1!x",
      "NoSpecialChars123",
      "Has space!1Aaaaaa",
    ]) {
      expect(await errorCode(acceptInvitation({ token, password: weak }))).toBe(
        "VALIDATION",
      );
    }
    expect(
      await errorCode(acceptInvitation({ token, password: GOOD_PASSWORD })),
    ).toBe("OK");
  });

  it("is invalid after the employee is deactivated", async () => {
    const { userId, token } = await invite();
    await deactivateEmployee(hr, {
      employeeUserId: userId,
      expectedVersion: 1,
    });
    expect(
      await errorCode(acceptInvitation({ token, password: GOOD_PASSWORD })),
    ).toBe("CONFLICT");
    expect(
      await db.select().from(account).where(eq(account.userId, userId)),
    ).toEqual([]);
  });

  it("preview shows the name and a masked email only for a valid token", async () => {
    const { token } = await invite("someone.long@example.test");
    expect(await previewInvitation(token)).toEqual({
      name: "Invited Person",
      email: "s******@example.test",
    });
    expect(await previewInvitation("A".repeat(43))).toBeNull();
    expect(await previewInvitation("not a token")).toBeNull();
    expect(await previewInvitation(undefined)).toBeNull();
    expect(maskEmail("ab@x.test")).toBe("a**@x.test");
  });
});

describe("resending and revoking", () => {
  it("a resend replaces the token: the old link stops working", async () => {
    const { userId, token: first } = await invite();
    const res = await resendInvitation(hr, { employeeUserId: userId });
    expect(res.sent).toBe(true);
    const second = outbox.lastToken();
    expect(second).not.toBe(first);
    expect(await previewInvitation(first)).toBeNull();
    expect(
      await errorCode(
        acceptInvitation({ token: first, password: GOOD_PASSWORD }),
      ),
    ).toBe("CONFLICT");
    expect(
      await errorCode(
        acceptInvitation({ token: second, password: GOOD_PASSWORD }),
      ),
    ).toBe("OK");
    const actions = (await db.select().from(auditLog)).map((e) => e.action);
    expect(actions).toContain("employee.invitation_resent");
  });

  it(`allows at most ${MAX_SENDS_PER_HOUR} sends per employee per hour, first send included`, async () => {
    const { userId } = await invite();
    for (let i = 1; i < MAX_SENDS_PER_HOUR; i += 1) {
      expect(
        await errorCode(resendInvitation(hr, { employeeUserId: userId })),
      ).toBe("OK");
    }
    expect(
      await errorCode(resendInvitation(hr, { employeeUserId: userId })),
    ).toBe("RATE_LIMITED");
    expect(outbox.messages).toHaveLength(MAX_SENDS_PER_HOUR);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 61 * 60_000);
    expect(
      await errorCode(resendInvitation(hr, { employeeUserId: userId })),
    ).toBe("OK");
  });

  it("revoking cancels the link; the employee stays invited", async () => {
    const { userId, token } = await invite();
    expect(await revokeInvitation(hr, { employeeUserId: userId })).toEqual({
      revoked: true,
    });
    expect(await revokeInvitation(hr, { employeeUserId: userId })).toEqual({
      revoked: false,
    });
    expect(await previewInvitation(token)).toBeNull();
    const [emp] = await db
      .select()
      .from(employee)
      .where(eq(employee.userId, userId));
    expect(emp.status).toBe("invited");
  });

  it("cannot invite active employees, the Super Admin or without permission", async () => {
    expect(
      await errorCode(
        resendInvitation(hr, { employeeUserId: ctx.users.developer.id }),
      ),
    ).toBe("CONFLICT");
    expect(
      await errorCode(
        resendInvitation(hr, { employeeUserId: ctx.users.superAdmin.id }),
      ),
    ).toBe("FORBIDDEN");
    const { userId } = await invite();
    expect(
      await errorCode(resendInvitation(ctx.admin, { employeeUserId: userId })),
    ).toBe("FORBIDDEN");
  });
});

describe("public endpoints", () => {
  it("accept works through the handler and never echoes or logs the token", async () => {
    const logs: string[] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args) => {
        logs.push(args.map(String).join(" "));
      });
    }
    const { token } = await invite();
    const preview = await handlePreview(
      publicRequest("/api/invitations/preview", { token }),
    );
    expect(preview.status).toBe(200);
    expect(preview.headers.get("cache-control")).toBe("no-store");
    expect(preview.headers.get("referrer-policy")).toBe("no-referrer");
    expect(await preview.json()).toMatchObject({ valid: true });

    const weak = await handleAccept(
      publicRequest("/api/invitations/accept", { token, password: "weak" }),
    );
    expect(weak.status).toBe(422);
    const ok = await handleAccept(
      publicRequest("/api/invitations/accept", {
        token,
        password: GOOD_PASSWORD,
      }),
    );
    expect(ok.status).toBe(200);
    const again = await handleAccept(
      publicRequest("/api/invitations/accept", {
        token,
        password: GOOD_PASSWORD,
      }),
    );
    expect(again.status).toBe(400);
    const body = await again.text();
    expect(body).toContain("INVALID_INVITATION");
    expect(body).not.toContain(token);
    expect(logs.join("\n")).not.toContain(token);
  });

  it("rejects other origins and non-JSON bodies", async () => {
    const { token } = await invite();
    const foreign = await handleAccept(
      publicRequest(
        "/api/invitations/accept",
        { token, password: GOOD_PASSWORD },
        {
          origin: "https://evil.example",
        },
      ),
    );
    expect(foreign.status).toBe(403);
    const form = await handleAccept(
      new Request(`${BASE}/api/invitations/accept`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: BASE,
        },
        body: `token=${token}&password=${GOOD_PASSWORD}`,
      }),
    );
    expect(form.status).toBe(400);
    expect(await previewInvitation(token)).not.toBeNull();
  });

  it("rate-limits accept attempts per client", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 7; i += 1) {
      const res = await handleAccept(
        publicRequest("/api/invitations/accept", {
          token: randomBytes(32).toString("base64url"),
          password: GOOD_PASSWORD,
        }),
      );
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 5)).toEqual([400, 400, 400, 400, 400]);
    expect(statuses.slice(5)).toEqual([429, 429]);
  });
});
