// External links (title + http/https URL, internal or client-visible). The
// server never fetches a link. Removing a link keeps the row (removed_at)
// and the audit history. Audit entries record the link id, its visibility
// and change markers, never the title or URL (they may carry tokens or
// client details; review L1). A link is always changed through its project
// (scope, archived and lock checks of lockProjectForChange).
import "server-only";
import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { writeAudit } from "@/server/core/audit/write";
import type { Actor } from "@/server/core/authz/actor";
import { authorize } from "@/server/core/authz/authorize";
import { conflict, notFound } from "@/server/core/authz/errors";
import { appRegistry, type Registry } from "@/server/core/registry";
import { auditContext, parseInput } from "@/server/core/service-utils";
import { lockProjectForChange, rethrowProjectError } from "./repository";
import { projectLink } from "./schema";
import { addLinkSchema, linkRefSchema, updateLinkSchema } from "./validation";

const KEY = "projects.manage_links";

export async function addLink(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ linkId: string }> {
  authorize(actor, KEY, registry);
  const data = parseInput(addLinkSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const { me, target } = await lockProjectForChange(
        tx,
        actor,
        [KEY],
        data.projectId,
        registry,
      );
      const [row] = await tx
        .insert(projectLink)
        .values({
          projectId: target.id,
          title: data.title,
          url: data.url,
          visibility: data.visibility,
          createdBy: me.userId,
          updatedBy: me.userId,
        })
        .returning({ id: projectLink.id });
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "project.link_added",
        entityType: "project",
        entityId: target.id,
        // Never the title or URL (they may carry tokens or client
        // details): the link id and its visibility only.
        after: { linkId: row.id, visibility: data.visibility },
        context: auditContext(me),
      });
      return { linkId: row.id };
    });
  } catch (e) {
    rethrowProjectError(e);
  }
}

/** The link's project id (unscoped; the caller then scopes the project). */
async function linkProjectId(linkId: string): Promise<string> {
  const [row] = await db
    .select({ projectId: projectLink.projectId })
    .from(projectLink)
    .where(eq(projectLink.id, linkId));
  if (!row) throw notFound("Link not found.");
  return row.projectId;
}

async function lockLink(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  actor: Actor,
  linkId: string,
  expectedVersion: number,
  registry: Registry,
) {
  const projectId = await linkProjectId(linkId);
  const { me, target } = await lockProjectForChange(
    tx,
    actor,
    [KEY],
    projectId,
    registry,
  ).catch((e) => {
    // Out-of-scope projects make their links "not found" too.
    if ((e as { code?: string }).code === "NOT_FOUND")
      throw notFound("Link not found.");
    throw e;
  });
  const [link] = await tx
    .select()
    .from(projectLink)
    .where(
      and(eq(projectLink.id, linkId), eq(projectLink.projectId, target.id)),
    )
    .for("update");
  if (!link) throw notFound("Link not found.");
  if (link.removedAt) throw conflict("This link was removed.");
  if (link.version !== expectedVersion) {
    throw conflict(
      "This link was changed by someone else. Reload and try again.",
    );
  }
  return { me, target, link };
}

export async function updateLink(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ changed: boolean; version: number }> {
  authorize(actor, KEY, registry);
  const data = parseInput(updateLinkSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const { me, target, link } = await lockLink(
        tx,
        actor,
        data.linkId,
        data.expectedVersion,
        registry,
      );
      const set: Record<string, unknown> = {};
      const before: Record<string, unknown> = { linkId: link.id };
      const after: Record<string, unknown> = { linkId: link.id };
      for (const k of ["title", "url", "visibility"] as const) {
        const v = data[k];
        if (v === undefined || v === link[k]) continue;
        set[k] = v;
        if (k === "visibility") {
          before[k] = link[k];
          after[k] = v;
        } else {
          // Title and URL: a change marker only, never the text.
          after[`${k}Changed`] = true;
        }
      }
      if (Object.keys(set).length === 0)
        return { changed: false, version: link.version };
      const version = link.version + 1;
      await tx
        .update(projectLink)
        .set({ ...set, version, updatedBy: me.userId, updatedAt: new Date() })
        .where(eq(projectLink.id, link.id));
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "project.link_updated",
        entityType: "project",
        entityId: target.id,
        before,
        after,
        context: auditContext(me),
      });
      return { changed: true, version };
    });
  } catch (e) {
    rethrowProjectError(e);
  }
}

export async function removeLink(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ removed: true }> {
  authorize(actor, KEY, registry);
  const data = parseInput(linkRefSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const { me, target, link } = await lockLink(
        tx,
        actor,
        data.linkId,
        data.expectedVersion,
        registry,
      );
      const now = new Date();
      await tx
        .update(projectLink)
        .set({
          removedAt: now,
          removedBy: me.userId,
          version: link.version + 1,
          updatedBy: me.userId,
          updatedAt: now,
        })
        .where(eq(projectLink.id, link.id));
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "project.link_removed",
        entityType: "project",
        entityId: target.id,
        before: { linkId: link.id, visibility: link.visibility },
        context: auditContext(me),
      });
      return { removed: true as const };
    });
  } catch (e) {
    rethrowProjectError(e);
  }
}
