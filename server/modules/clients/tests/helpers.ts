// Shared setup for client tests. Synthetic data only.
import { eq } from "drizzle-orm";
import { db } from "@/db";
import type { Actor } from "@/server/core/authz/actor";
import type { Scope } from "@/server/core/registry/types";
import { employee } from "@/server/modules/access/schema";
import { createClient } from "@/server/modules/clients/client-service";
import { createReferenceItem } from "@/server/modules/reference-data/service";
import { actorOf } from "@/test/actors";
import { createRoleWithGrants, createUser } from "@/test/fixtures";

type Grants = ReadonlyArray<readonly [string, Scope | null]>;

/** Every client action at All scope plus edit access to both field groups. */
export const FULL_CLIENT_GRANTS: Grants = [
  ["clients.view", "all"],
  ["clients.create", null],
  ["clients.update", null],
  ["clients.manage_contacts", null],
  ["clients.activate", null],
  ["clients.deactivate", null],
  ["clients.archive", null],
  ["clients.restore", null],
  ["clients.view_activity", "all"],
  ["clients.fields.internal_notes.edit", null],
  ["clients.fields.contact_details.edit", null],
];

/** The same actions without any field-group access. */
export const NO_FIELD_GRANTS: Grants = FULL_CLIENT_GRANTS.filter(
  ([k]) => !k.includes(".fields."),
);

/** Replaces the scope of the scoped client actions. */
export function withScope(grants: Grants, scope: Scope): Grants {
  return grants.map(([k, s]) => [k, s === null ? null : scope] as const);
}

let roleCounter = 0;

/** A new active employee holding a new role with exactly these grants. */
export async function employeeWith(grants: Grants, name = "Client tester") {
  roleCounter += 1;
  const r = await createRoleWithGrants(`client_test_${roleCounter}`, grants);
  const u = await createUser(name);
  await db.insert(employee).values({ userId: u.id, roleId: r.id });
  return { user: u, roleId: r.id, actor: await actorOf(u.id) };
}

export async function reload(actor: Actor): Promise<Actor> {
  return actorOf(actor.userId);
}

let clientCounter = 0;

export async function makeClient(
  actor: Actor,
  over: Record<string, unknown> = {},
) {
  clientCounter += 1;
  return createClient(actor, {
    type: "company",
    name: `Synthetic Client ${clientCounter}`,
    ...over,
  });
}

export async function makeMarketplace(
  actor: Actor,
  label = "Synthetic Market",
) {
  return (await createReferenceItem(actor, { category: "marketplace", label }))
    .id;
}

export async function makeChannel(actor: Actor, label = "Synthetic Channel") {
  return (
    await createReferenceItem(actor, { category: "contact_channel", label })
  ).id;
}

export async function deactivateEmployeeRow(userId: string) {
  await db
    .update(employee)
    .set({ status: "inactive", deactivatedAt: new Date() })
    .where(eq(employee.userId, userId));
}
