// HTTP security tests against the production build on chronexa_test.
// Synthetic users only; the password is random per run and never printed.
import { randomBytes, randomUUID } from "node:crypto";
import { hashPassword } from "better-auth/crypto";
import { and, eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { db, pool } from "@/db";
import { account, user } from "@/db/schema";
import { bootstrapProtectedAdmin } from "@/server/modules/access/bootstrap";
import { employee, rolePermission } from "@/server/modules/access/schema";
import { resetDatabase } from "@/test/db";
import {
  createEmployee,
  createRoleWithGrants,
  createUser,
  roleIdByKey,
} from "@/test/fixtures";
import { assertConnectedToTestDatabase } from "@/test/test-database";
import {
  get,
  html,
  outcome,
  postJson,
  signIn,
  signOut,
  summary,
} from "./client";

type Who =
  | "superAdmin"
  | "admin"
  | "manager"
  | "developer"
  | "noEmployee"
  | "inactive"
  | "viewerOwn"
  | "mover";

const password = randomBytes(18).toString("base64url");
const users = {} as Record<Who, { id: string; email: string }>;
const cookies = {} as Record<Who, string>;
const roleIds = {} as Record<string, string>;
let moverRoleId: string;

beforeAll(async () => {
  await assertConnectedToTestDatabase((q) => pool.query(q));
  await resetDatabase();
  const hash = await hashPassword(password);
  const withPassword = async (who: Who, u: { id: string; email: string }) => {
    await db.insert(account).values({
      id: randomUUID(),
      accountId: u.id,
      providerId: "credential",
      userId: u.id,
      password: hash,
    });
    users[who] = { id: u.id, email: u.email };
  };

  const sa = await createUser("HTTP Super Admin");
  await bootstrapProtectedAdmin(db, sa.email);
  await withPassword("superAdmin", sa);
  await withPassword(
    "admin",
    await createEmployee("admin", { name: "HTTP Admin" }),
  );
  await withPassword(
    "manager",
    await createEmployee("manager", { name: "HTTP Manager" }),
  );
  await withPassword(
    "developer",
    await createEmployee("developer", { name: "HTTP Developer" }),
  );
  await withPassword("noEmployee", await createUser("HTTP Outsider"));
  await withPassword(
    "inactive",
    await createEmployee("admin", {
      name: "HTTP Inactive",
      status: "inactive",
    }),
  );

  const viewerRole = await createRoleWithGrants("http_viewer_own", [
    ["roles.view", null],
    ["employees.view", "own"],
  ]);
  const viewer = await createUser("HTTP Viewer");
  await db
    .insert(employee)
    .values({ userId: viewer.id, roleId: viewerRole.id });
  await withPassword("viewerOwn", viewer);

  const moverRole = await createRoleWithGrants("http_mover", [
    ["roles.view", null],
    ["employees.view", "all"],
  ]);
  moverRoleId = moverRole.id;
  const mover = await createUser("HTTP Mover");
  await db.insert(employee).values({ userId: mover.id, roleId: moverRole.id });
  await withPassword("mover", mover);

  for (const key of ["super_admin", "admin", "manager", "developer"])
    roleIds[key] = await roleIdByKey(key);

  // Canary: these accounts exist only in chronexa_test, so a successful
  // sign-in proves the server under test uses the test database.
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

const PAGES = [
  "/dashboard",
  "/admin",
  "/admin/roles",
  "/admin/roles/new",
  "/admin/employees",
  "/admin/modules",
  "/admin/audit",
  "/settings",
] as const;

const FORBIDDEN = "→/forbidden";
const NO_ACCESS = "→/no-access";
const OK = "200";

const MATRIX: Record<
  Exclude<Who, "mover" | "viewerOwn">,
  Partial<Record<string, string>> & { "*": string }
> = {
  superAdmin: { "*": OK, "/admin": "→/admin/roles" },
  admin: { "*": OK, "/admin": "→/admin/roles" },
  manager: {
    "*": OK,
    "/admin": "→/admin/roles",
    "/admin/roles/new": FORBIDDEN,
    "/admin/modules": FORBIDDEN,
  },
  developer: { "*": FORBIDDEN, "/dashboard": OK, "/settings": OK },
  noEmployee: { "*": NO_ACCESS },
  inactive: { "*": NO_ACCESS },
};

describe("anonymous visitors", () => {
  it.each(PAGES)("%s redirects to sign-in", async (page) => {
    expect(await summary(page)).toBe("→/sign-in");
  });

  it("the sign-in redirect keeps the requested path as callbackUrl", async () => {
    const r = await get("/admin/roles");
    await r.arrayBuffer();
    expect(
      new URL(r.headers.get("location")!, "http://x").searchParams.get(
        "callbackUrl",
      ),
    ).toBe("/admin/roles");
  });

  it.each([
    "/admin/roles/00000000-0000-4000-8000-000000000000",
    "/totally-unknown",
    "/api/not-auth",
  ])(
    "unknown or deep path %s also redirects to sign-in (deny by default)",
    async (page) => {
      expect(await summary(page)).toBe("→/sign-in");
    },
  );

  it.each(["/", "/sign-in"])("public page %s is reachable", async (page) => {
    expect(await summary(page)).toBe(OK);
  });
});

describe("public registration", () => {
  it("is rejected and creates no user", async () => {
    const email = `signup-${randomUUID().slice(0, 8)}@example.test`;
    const r = await postJson("/api/auth/sign-up/email", {
      email,
      password: "x".repeat(20),
      name: "Nobody",
    });
    await r.arrayBuffer();
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(
      r.headers.getSetCookie().some((c) => c.includes("session_token")),
    ).toBe(false);
    expect(await db.select().from(user).where(eq(user.email, email))).toEqual(
      [],
    );
  });
});

describe("page access by role", () => {
  for (const [who, expected] of Object.entries(MATRIX) as [
    keyof typeof MATRIX,
    (typeof MATRIX)[keyof typeof MATRIX],
  ][]) {
    it.each(PAGES)(`${who}: %s`, async (page) => {
      expect(await summary(page, cookies[who])).toBe(
        expected[page] ?? expected["*"],
      );
    });
  }
});

describe("what each role sees", () => {
  it("Super Admin sees the protected role as protected", async () => {
    expect(
      await html(`/admin/roles/${roleIds.super_admin}`, cookies.superAdmin),
    ).toContain("Protected role");
  });

  it("Admin cannot edit the role they hold", async () => {
    expect(
      await html(`/admin/roles/${roleIds.admin}`, cookies.admin),
    ).toContain("You cannot change the role you hold");
  });

  it("Admin sees role creation and member counts", async () => {
    const page = await html("/admin/roles", cookies.admin);
    expect(page).toContain("New role");
    expect(page).toContain('data-testid="role-member-count-header"');
    expect(
      await html(`/admin/roles/${roleIds.developer}`, cookies.admin),
    ).toContain('data-testid="role-member-count"');
  });

  it("Manager has no create or archive controls and sees only their own audit entries", async () => {
    const roles = await html("/admin/roles", cookies.manager);
    for (const control of ["New role", ">Archive<", ">Duplicate<"])
      expect(roles).not.toContain(control);
    expect(await html("/admin/audit", cookies.manager)).toContain(
      "Actions you performed",
    );
  });

  it("an employee who can only see their own record sees no member counts", async () => {
    const roles = await html("/admin/roles", cookies.viewerOwn);
    expect(roles).not.toContain("role-member-count");
    const detail = await html(
      `/admin/roles/${roleIds.developer}`,
      cookies.viewerOwn,
    );
    expect(detail).not.toContain("role-member-count");
    expect(detail).not.toContain("Members (");
  });
});

describe("direct URL access", () => {
  it("Developer cannot open a role page, even with a valid id", async () => {
    expect(
      await summary(`/admin/roles/${roleIds.super_admin}`, cookies.developer),
    ).toBe(FORBIDDEN);
    expect(
      await summary(`/admin/roles/${roleIds.developer}`, cookies.developer),
    ).toBe(FORBIDDEN);
  });

  it("Developer cannot reach the audit log through a filtered link", async () => {
    expect(
      await summary(
        `/admin/audit?relatedRoleId=${roleIds.admin}`,
        cookies.developer,
      ),
    ).toBe(FORBIDDEN);
  });

  it("unknown and malformed role ids are 404 for Admin", async () => {
    expect(await summary(`/admin/roles/${randomUUID()}`, cookies.admin)).toBe(
      "404",
    );
    expect(await summary("/admin/roles/not-a-uuid", cookies.admin)).toBe("404");
  });

  it("users without access cannot reach role pages by id", async () => {
    expect(
      await summary(`/admin/roles/${roleIds.admin}`, cookies.noEmployee),
    ).toBe(NO_ACCESS);
    expect(
      await summary(`/admin/roles/${roleIds.admin}`, cookies.inactive),
    ).toBe(NO_ACCESS);
  });
});

describe("removed demo routes", () => {
  it.each([
    "/kanban",
    "/mail",
    "/chats",
    // "/tasks" is the real Tasks module since T11 (test/http/tasks.test.ts).
    "/calendar",
    "/pricing/table",
    "/settings/billing",
    "/dashboard2",
  ])("%s is 404 even for Super Admin", async (page) => {
    expect(await summary(page, cookies.superAdmin)).toBe("404");
  });

  it("/users redirects to employee administration", async () => {
    expect(await summary("/users", cookies.superAdmin)).toBe(
      "→/admin/employees",
    );
  });
});

describe("sessions", () => {
  it("a signed-in user is sent from sign-in to the dashboard", async () => {
    expect(await summary("/sign-in", cookies.admin)).toBe("→/dashboard");
  });

  it("a tampered session cookie is treated as signed out", async () => {
    const tampered = cookies.admin.replace(
      /(session_token=)([^;]+)/,
      (_m, k: string, v: string) => `${k}${v.slice(0, -4)}AAAA`,
    );
    expect(tampered).not.toBe(cookies.admin);
    expect(await summary("/admin/roles", tampered)).toBe("→/sign-in");
  });

  it("a signed-out session cannot be reused", async () => {
    const cookie = await signIn(users.developer.email, password);
    expect(await summary("/dashboard", cookie)).toBe(OK);
    await signOut(cookie);
    expect(await summary("/dashboard", cookie)).toBe("→/sign-in");
  });
});

describe("permission changes apply on the next request", () => {
  it("revoking a permission", async () => {
    expect(await summary("/admin/roles", cookies.mover)).toBe(OK);
    await db
      .delete(rolePermission)
      .where(
        and(
          eq(rolePermission.roleId, moverRoleId),
          eq(rolePermission.permissionKey, "roles.view"),
        ),
      );
    expect(await summary("/admin/roles", cookies.mover)).toBe(FORBIDDEN);
    expect(await summary("/admin/employees", cookies.mover)).toBe(OK);
  });

  it("changing the employee's role", async () => {
    await db
      .update(employee)
      .set({ roleId: roleIds.developer })
      .where(eq(employee.userId, users.mover.id));
    expect(await summary("/admin/employees", cookies.mover)).toBe(FORBIDDEN);
    expect(await summary("/dashboard", cookies.mover)).toBe(OK);
  });

  it("deactivating the employee", async () => {
    await db
      .update(employee)
      .set({ status: "inactive", deactivatedAt: new Date() })
      .where(eq(employee.userId, users.mover.id));
    expect(await summary("/dashboard", cookies.mover)).toBe(NO_ACCESS);
    const o = await outcome("/admin/roles", cookies.mover);
    expect(o.location).toBe("/no-access");
  });
});
