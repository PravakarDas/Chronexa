// Synthetic test data only. No real names, emails or credentials.
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { db } from "@/db";
import { session, user } from "@/db/schema";
import type { Scope } from "@/server/core/registry/types";
import { employee, role, rolePermission } from "@/server/modules/access/schema";

let counter = 0;

export async function createUser(name = "Test User") {
  counter += 1;
  const [row] = await db
    .insert(user)
    .values({
      name: `${name} ${counter}`,
      email: `user-${counter}-${randomUUID().slice(0, 8)}@example.test`,
      emailVerified: true,
    })
    .returning();
  return row;
}

export async function roleIdByKey(key: string): Promise<string> {
  const [row] = await db
    .select({ id: role.id })
    .from(role)
    .where(eq(role.key, key));
  if (!row) throw new Error(`No role ${key}`);
  return row.id;
}

/** Creates a user + employee with the given role key. */
export async function createEmployee(
  roleKey: string,
  opts: { status?: "active" | "inactive"; name?: string } = {},
) {
  const u = await createUser(opts.name ?? roleKey);
  await db.insert(employee).values({
    userId: u.id,
    roleId: await roleIdByKey(roleKey),
    status: opts.status ?? "active",
    deactivatedAt: opts.status === "inactive" ? new Date() : null,
  });
  return u;
}

/** Creates a custom role directly (bypassing services) for test setup. */
export async function createRoleWithGrants(
  key: string,
  grants: ReadonlyArray<readonly [string, Scope | null]>,
  opts: { isActive?: boolean } = {},
) {
  const [row] = await db
    .insert(role)
    .values({ key, name: `Role ${key}`, isActive: opts.isActive ?? true })
    .returning();
  if (grants.length) {
    await db.insert(rolePermission).values(
      grants.map(([permissionKey, scope]) => ({
        roleId: row.id,
        permissionKey,
        scope,
      })),
    );
  }
  return row;
}

export async function createSession(userId: string) {
  const [row] = await db
    .insert(session)
    .values({
      userId,
      token: randomUUID(),
      expiresAt: new Date(Date.now() + 3_600_000),
    })
    .returning();
  return row;
}
