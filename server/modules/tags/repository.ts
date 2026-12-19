// Database access shared by the tag services. No authorization here except
// the record scopes of the grants the callers pass in.
//
// Lock order (docs/DATABASE.md "Tags lock order"; the 0015 guards follow it
// and only re-acquire these locks):
//   1. lockActor()        – actor's employee and role rows, modules
//   2. client  FOR SHARE  – a concurrent client archive waits
//   3. project FOR SHARE  – archive, owner and team changes take it FOR UPDATE
//   4. tag     FOR UPDATE – one writer per tag, its commissions included
//   5. the developers' employee rows FOR SHARE, in id order
//   6. application or commission rate FOR SHARE
// Every write runs in READ COMMITTED and never inside a savepoint (the xmin
// check of commission shares would fail closed).
import "server-only";
import { and, asc, eq, inArray, isNull, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbExecutor } from "@/db";
import { user } from "@/db/schema";
import { lockActor, type Actor } from "@/server/core/authz/actor";
import { type Grant, authorize } from "@/server/core/authz/authorize";
import { conflict, notFound } from "@/server/core/authz/errors";
import { scopeSubject, scopeWhere } from "@/server/core/authz/scope";
import type { Registry } from "@/server/core/registry";
import { client } from "../clients/schema";
import { lockActiveEmployees } from "../projects/repository";
import { project, projectAssignment } from "../projects/schema";
import { projectScopeCondition } from "../projects/scope-sql";
import { projectVisibleCondition } from "../timesheets/scope-sql";
import {
  ARCHIVED_CLIENT_MESSAGE,
  ARCHIVED_PROJECT_MESSAGE,
  REVIEW_DEVELOPERS_MESSAGE,
  STALE_MESSAGE,
} from "./errors";
import { tag, tagCommission, tagCommissionShare, tagDeveloper } from "./schema";

export const MODULE = "tags";
export const TAG_NOT_FOUND = "Tag not found.";
export const PROJECT_NOT_FOUND = "Project not found.";
export const TASK_NOT_FOUND = "Task not found.";

/** REPEATABLE READ snapshot for reads made of several queries. */
export const SNAPSHOT = {
  isolationLevel: "repeatable read",
  accessMode: "read only",
} as const;

export type TagRecord = typeof tag.$inferSelect;

/** A tag inside the grant's record scope (base included). */
export async function findTagInScope(
  tx: DbExecutor,
  actor: Actor,
  grant: Grant,
  tagId: string,
  registry: Registry,
): Promise<TagRecord | undefined> {
  const [row] = await tx
    .select()
    .from(tag)
    .where(and(eq(tag.id, tagId), scopeWhere(actor, grant, registry)));
  return row;
}

/**
 * Projects a tag may be created in: inside projects.view and, at Assigned
 * scope, owned by the actor or with them on the team.
 */
export function creatableProjects(
  actor: Actor,
  create: Grant,
  registry: Registry,
) {
  return and(
    projectVisibleCondition(
      actor.userId,
      scopeSubject(actor, registry).grantScope("projects.view"),
    ),
    projectScopeCondition(
      actor.userId,
      create.scope === "all" ? "all" : "assigned",
    ),
  );
}

/** Steps 2–3. Refuses archived clients and projects (read-only). */
export async function lockTagProject(
  tx: DbExecutor,
  projectId: string,
): Promise<{ clientId: string }> {
  const [p] = await tx
    .select({ clientId: project.clientId })
    .from(project)
    .where(eq(project.id, projectId));
  if (!p) throw notFound(PROJECT_NOT_FOUND);
  const [c] = await tx
    .select({ archivedAt: client.archivedAt })
    .from(client)
    .where(eq(client.id, p.clientId))
    .for("share");
  const [locked] = await tx
    .select({ archivedAt: project.archivedAt })
    .from(project)
    .where(eq(project.id, projectId))
    .for("share");
  if (c.archivedAt) throw conflict(ARCHIVED_CLIENT_MESSAGE);
  if (locked.archivedAt) throw conflict(ARCHIVED_PROJECT_MESSAGE);
  return { clientId: p.clientId };
}

/**
 * Shared start of every change of a tag: the actor re-read under lock, the
 * actions checked, then steps 2–4 and the scope of every action re-checked
 * under the locks (a team removal may have committed while waiting).
 * Missing and out-of-scope tags are both NOT_FOUND.
 */
export async function lockTagForChange(
  tx: DbExecutor,
  actor: Actor,
  keys: readonly string[],
  d: { tagId: string; expectedVersion: number },
  registry: Registry,
): Promise<{ me: Actor; target: TagRecord; clientId: string }> {
  const me = await lockActor(tx, actor, registry);
  const grants = ["tags.view", ...keys].map((k) => authorize(me, k, registry));
  const inScope = async () => {
    let row: TagRecord | undefined;
    for (const g of grants) {
      row = await findTagInScope(tx, me, g, d.tagId, registry);
      if (!row) throw notFound(TAG_NOT_FOUND);
    }
    return row!;
  };
  const seen = await inScope();
  const { clientId } = await lockTagProject(tx, seen.projectId);
  await tx
    .select({ id: tag.id })
    .from(tag)
    .where(eq(tag.id, d.tagId))
    .for("update");
  const target = await inScope();
  if (target.version !== d.expectedVersion) throw conflict(STALE_MESSAGE);
  return { me, target, clientId };
}

/** Selected developers of a tag, in id order. */
export async function developerIds(
  tx: DbExecutor,
  tagId: string,
): Promise<string[]> {
  const rows = await tx
    .select({ userId: tagDeveloper.userId })
    .from(tagDeveloper)
    .where(eq(tagDeveloper.tagId, tagId))
    .orderBy(asc(tagDeveloper.userId));
  return rows.map((r) => r.userId);
}

/**
 * Step 5: every one of `ids` must be active and the project's owner or a
 * current team member, else one message that names nobody (the actor may
 * not be allowed to see the developers). The project is share-locked, so its
 * owner and team cannot change before the commit.
 */
export async function assertEligibleDevelopers(
  tx: DbExecutor,
  projectId: string,
  ids: readonly string[],
): Promise<void> {
  if (ids.length === 0) return;
  const active = await lockActiveEmployees(tx, ids);
  const members = await tx
    .select({ userId: projectAssignment.userId })
    .from(projectAssignment)
    .where(
      and(
        eq(projectAssignment.projectId, projectId),
        inArray(projectAssignment.userId, [...ids]),
        isNull(projectAssignment.removedAt),
      ),
    );
  const [p] = await tx
    .select({ owner: project.ownerUserId })
    .from(project)
    .where(eq(project.id, projectId));
  const eligible = new Set([p.owner, ...members.map((m) => m.userId)]);
  if (!ids.every((id) => active.has(id) && eligible.has(id))) {
    throw conflict(REVIEW_DEVELOPERS_MESSAGE);
  }
}

/** Makes `next` the selected developers (the tag is locked). */
export async function replaceDevelopers(
  tx: DbExecutor,
  tagId: string,
  before: readonly string[],
  next: readonly string[],
): Promise<void> {
  const removed = before.filter((id) => !next.includes(id));
  const added = next.filter((id) => !before.includes(id));
  if (removed.length > 0) {
    await tx
      .delete(tagDeveloper)
      .where(
        and(
          eq(tagDeveloper.tagId, tagId),
          inArray(tagDeveloper.userId, removed),
        ),
      );
  }
  if (added.length > 0) {
    await tx
      .insert(tagDeveloper)
      .values(added.map((userId) => ({ tagId, userId })));
  }
}

const reversal = alias(tagCommission, "reversal");

/** SQL: this tag_commission row is a commission that is still in force. */
export function inForce(tx: DbExecutor) {
  return and(
    eq(tagCommission.kind, "commission"),
    notExists(
      tx
        .select({ one: sql`1` })
        .from(reversal)
        .where(eq(reversal.reversesId, tagCommission.id)),
    ),
  );
}

/** The commission in force of a tag with its shares, or null. */
export async function activeCommission(tx: DbExecutor, tagId: string) {
  const [c] = await tx
    .select()
    .from(tagCommission)
    .where(and(eq(tagCommission.tagId, tagId), inForce(tx)));
  if (!c) return null;
  const shares = await tx
    .select({
      userId: tagCommissionShare.userId,
      amount: tagCommissionShare.amount,
    })
    .from(tagCommissionShare)
    .where(eq(tagCommissionShare.commissionId, c.id))
    .orderBy(asc(tagCommissionShare.userId));
  return { ...c, shares };
}
export type ActiveCommission = NonNullable<
  Awaited<ReturnType<typeof activeCommission>>
>;

/** Selected developers with names, per tag. */
export async function developersOf(
  tx: DbExecutor,
  tagIds: readonly string[],
): Promise<Map<string, { userId: string; name: string }[]>> {
  const out = new Map<string, { userId: string; name: string }[]>();
  if (tagIds.length === 0) return out;
  const rows = await tx
    .select({
      tagId: tagDeveloper.tagId,
      userId: user.id,
      name: user.name,
    })
    .from(tagDeveloper)
    .innerJoin(user, eq(user.id, tagDeveloper.userId))
    .where(inArray(tagDeveloper.tagId, [...tagIds]))
    .orderBy(asc(user.name), asc(user.id));
  for (const { tagId, ...d } of rows) {
    const list = out.get(tagId);
    if (list) list.push(d);
    else out.set(tagId, [d]);
  }
  return out;
}
