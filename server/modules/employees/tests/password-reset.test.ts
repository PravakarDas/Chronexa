// Standard Better Auth password reset with Chronexa's policy: only active
// employees with a password receive a link, tokens are stored hashed, the
// link carries the token in the URL fragment, sessions are revoked and the
// reset is audited. Exercised through auth.handler against chronexa_test.
import { betterAuth } from "better-auth";
import { hashPassword } from "better-auth/crypto";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/db";
import { account, session, verification } from "@/db/schema";
import { authOptions } from "@/lib/auth";
import { auditLog } from "@/server/core/audit/schema";
import { CLIENT_IP_HEADER } from "@/server/core/trusted-proxy";
import { employee } from "@/server/modules/access/schema";
import { setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { createEmployee, createUser } from "@/test/fixtures";
import { installOutbox } from "@/test/mail";

const outbox = installOutbox();
const BASE = "http://127.0.0.1:3999";
const OLD_PASSWORD = "Old!Passw0rd12";
const NEW_PASSWORD = "New!Passw0rd34";

let ipCounter = 0;
const nextIp = () => `192.0.2.${(ipCounter = (ipCounter % 250) + 1)}`;

const auth = () =>
  betterAuth(
    authOptions({
      BETTER_AUTH_URL: BASE,
      BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET,
    }),
  );

function post(path: string, body: unknown) {
  return auth().handler(
    new Request(`${BASE}/api/auth${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: BASE,
        [CLIENT_IP_HEADER]: nextIp(),
      },
      body: JSON.stringify(body),
    }),
  );
}

/** The reset email is sent in the background; wait for it briefly. */
async function waitForMail(count: number) {
  for (let i = 0; i < 50 && outbox.messages.length < count; i += 1) {
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function withPassword(userId: string, password = OLD_PASSWORD) {
  await db.insert(account).values({
    userId,
    accountId: userId,
    providerId: "credential",
    password: await hashPassword(password),
  });
}

beforeEach(async () => {
  process.env.BETTER_AUTH_URL = BASE;
  await resetDatabase();
  await setupAccess();
});

describe("password reset", () => {
  it("emails a fragment link to an active employee, stores only a hash, resets once and revokes sessions", async () => {
    const u = await createEmployee("developer");
    await withPassword(u.id);
    expect(
      (await post("/sign-in/email", { email: u.email, password: OLD_PASSWORD }))
        .status,
    ).toBe(200);
    expect(
      await db.select().from(session).where(eq(session.userId, u.id)),
    ).toHaveLength(1);

    const res = await post("/request-password-reset", { email: u.email });
    expect(res.status).toBe(200);
    await waitForMail(1);
    expect(outbox.messages).toHaveLength(1);
    const msg = outbox.last();
    expect(msg.to).toBe(u.email);
    const m = /\/reset-password#token=([A-Za-z0-9_-]+)/.exec(msg.text);
    expect(m).not.toBeNull();
    const token = m![1];
    // Not the Better Auth GET callback URL (token in the path → access logs).
    expect(msg.text).not.toContain("/api/auth/reset-password/");

    const rows = await db.select().from(verification);
    expect(rows).toHaveLength(1);
    expect(rows[0].identifier).not.toContain(token);
    expect(rows[0].identifier.startsWith("reset-password:")).toBe(false);

    const weak = await post("/reset-password", {
      token,
      newPassword: "weakpassword12",
    });
    expect(weak.status).toBe(400);

    const done = await post("/reset-password", {
      token,
      newPassword: NEW_PASSWORD,
    });
    expect(done.status).toBe(200);
    expect(
      await db.select().from(session).where(eq(session.userId, u.id)),
    ).toEqual([]);
    expect(
      (await post("/sign-in/email", { email: u.email, password: OLD_PASSWORD }))
        .status,
    ).toBe(401);
    expect(
      (await post("/sign-in/email", { email: u.email, password: NEW_PASSWORD }))
        .status,
    ).toBe(200);

    const again = await post("/reset-password", {
      token,
      newPassword: "Third!Passw0rd56",
    });
    expect(again.status).toBe(400);

    const [entry] = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "employee.password_reset"));
    expect(entry).toMatchObject({ entityId: u.id, actorUserId: u.id });
    expect(JSON.stringify(entry)).not.toContain(token);
  });

  it("sends nothing to invited, inactive or non-employee users, with the same response", async () => {
    const unknown = await (
      await post("/request-password-reset", { email: "nobody@example.test" })
    ).json();

    const outsider = await createUser("Outsider");
    await withPassword(outsider.id);
    const inactive = await createEmployee("developer", { status: "inactive" });
    await withPassword(inactive.id);
    const invited = await createEmployee("developer");
    await db
      .update(employee)
      .set({ status: "invited" })
      .where(eq(employee.userId, invited.id));
    const noPassword = await createEmployee("developer");

    for (const target of [outsider, inactive, invited, noPassword]) {
      const res = await post("/request-password-reset", {
        email: target.email,
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(unknown);
    }
    await waitForMail(1);
    expect(outbox.messages).toEqual([]);
    expect(await db.select().from(verification)).toEqual([]);
    // In particular, the invited employee did not get a password this way.
    expect(
      await db.select().from(account).where(eq(account.userId, invited.id)),
    ).toEqual([]);
  });

  it("public sign-up stays disabled", async () => {
    const res = await post("/sign-up/email", {
      name: "Self Signup",
      email: "self@example.test",
      password: NEW_PASSWORD,
    });
    expect(res.status).toBe(400);
  });
});
