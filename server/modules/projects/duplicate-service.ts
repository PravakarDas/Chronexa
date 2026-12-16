// Project duplication (projects.duplicate, which requires view and create).
//
// The source must be inside the actor's projects.view scope. The target
// client must be visible to the actor (clients.view), owned by the actor or
// clients.view held at All (never access derived from projects), and active. The new
// project gets a new code, the default status and the actor as owner;
// priority is copied. NOTHING else is copied unless selected, and each
// selection needs both reading the source and writing the destination:
//   description, clientNotes   projects.update is implied by create (plain)
//   internalNotes              projects.fields.internal_notes Edit
//   links                      projects.manage_links
//   pricing                    projects.fields.pricing Edit
//   assignments                projects.manage_assignments (active only)
//   zohoApplications           active applications only
// Copying description, notes or links to a DIFFERENT client additionally
// needs confirmCrossClientCopy, so client-specific content never moves to
// another client by accident. Never copied: dates, completion and
// cancellation data, history, audit entries, payments, time, attachments,
// portal access.
//
// Audit: the new project's entry ("project.duplicated") records what was
// copied but not the source, so it cannot reveal a source its readers may
// not see. The source's own history gets "project.duplicate_created" with
// the new project's id (visible only to readers of the source).
import "server-only";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import { writeAudit } from "@/server/core/audit/write";
import { type Actor, lockActor } from "@/server/core/authz/actor";
import { authorize } from "@/server/core/authz/authorize";
import { conflict, notFound } from "@/server/core/authz/errors";
import { appRegistry, type Registry } from "@/server/core/registry";
import { auditContext, parseInput } from "@/server/core/service-utils";
import { client } from "../clients/schema";
import { referenceItem } from "../reference-data/schema";
import {
  assertClientForNewProject,
  assertNoDuplicateName,
  assertWritable,
} from "./project-service";
import {
  defaultStatus,
  findProjectInScope,
  lockActiveEmployees,
  rethrowProjectError,
} from "./repository";
import {
  project,
  projectAssignment,
  projectLink,
  projectPricing,
  projectZohoApplication,
} from "./schema";
import {
  CLIENT_SPECIFIC_COPY_OPTIONS,
  type DuplicateCopyOption,
  duplicateProjectSchema,
} from "./validation";

const PRICING_PROPS = [
  "pricingModel",
  "currencyCode",
  "agreedAmount",
  "hourlyRate",
];

/** Permission checks for the selected copy options (before and under lock). */
function assertCopyAllowed(
  actor: Actor,
  copy: readonly DuplicateCopyOption[],
  registry: Registry,
) {
  if (copy.includes("internalNotes"))
    assertWritable(actor, ["internalNotes"], registry);
  if (copy.includes("pricing")) assertWritable(actor, PRICING_PROPS, registry);
  if (copy.includes("links"))
    authorize(actor, "projects.manage_links", registry);
  if (copy.includes("assignments"))
    authorize(actor, "projects.manage_assignments", registry);
}

async function activeReference(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  id: string | null,
): Promise<string | null> {
  if (!id) return null;
  const [r] = await tx
    .select({
      isActive: referenceItem.isActive,
      archivedAt: referenceItem.archivedAt,
    })
    .from(referenceItem)
    .where(eq(referenceItem.id, id))
    .for("share");
  return r && r.isActive && !r.archivedAt ? id : null;
}

export async function duplicateProject(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ projectId: string; code: string; skippedAssignments: number }> {
  authorize(actor, "projects.duplicate", registry);
  authorize(actor, "projects.create", registry);
  const data = parseInput(duplicateProjectSchema, input);
  assertCopyAllowed(actor, data.copy, registry);

  try {
    return await db.transaction(async (tx) => {
      const me = await lockActor(tx, actor, registry);
      authorize(me, "projects.duplicate", registry);
      authorize(me, "projects.create", registry);
      const viewGrant = authorize(me, "projects.view", registry);
      assertCopyAllowed(me, data.copy, registry);

      const source = await findProjectInScope(
        tx,
        me,
        viewGrant,
        data.sourceProjectId,
        registry,
      );
      if (!source) throw notFound("Project not found.");

      // Target client first: visible, owned or clients.view at All, active.
      // Checked before the cross-client confirmation, so a refused target is
      // never offered a confirmation.
      await assertClientForNewProject(tx, me, data.clientId, registry);

      const crossClient = data.clientId !== source.clientId;
      const clientSpecific = data.copy.filter((c) =>
        CLIENT_SPECIFIC_COPY_OPTIONS.includes(c),
      );
      if (
        crossClient &&
        clientSpecific.length &&
        !data.confirmCrossClientCopy
      ) {
        throw conflict(
          "The new project is for a different client. Confirm that the selected notes, description or links may be copied to it.",
          { reason: "cross_client_copy", options: clientSpecific },
        );
      }

      const status = await defaultStatus(tx);
      if (!data.confirmDuplicate) {
        await assertNoDuplicateName(
          tx,
          me,
          viewGrant,
          data.clientId,
          data.name,
          registry,
        );
      }

      // Marketplace: the source's on the same client; the target client's
      // otherwise (pre-fill rule). Only active marketplaces are used.
      let marketplaceId: string | null;
      if (crossClient) {
        const [c] = await tx
          .select({ marketplaceId: client.marketplaceId })
          .from(client)
          .where(eq(client.id, data.clientId));
        marketplaceId = await activeReference(tx, c?.marketplaceId ?? null);
      } else {
        marketplaceId = await activeReference(tx, source.marketplaceId);
      }

      const has = (o: DuplicateCopyOption) => data.copy.includes(o);
      const values = {
        name: data.name,
        clientId: data.clientId,
        ownerUserId: me.userId,
        statusId: status.id,
        statusCategory: status.category,
        priority: source.priority,
        description: has("description") ? source.description : null,
        clientNotes: has("clientNotes") ? source.clientNotes : null,
        internalNotes: has("internalNotes") ? source.internalNotes : null,
        marketplaceId,
      };
      const [row] = await tx
        .insert(project)
        .values({ ...values, createdBy: me.userId, updatedBy: me.userId })
        .returning({ id: project.id, code: project.code });

      const copied: Record<string, unknown> = {};

      if (has("zohoApplications")) {
        const apps = await tx
          .select({ id: projectZohoApplication.referenceItemId })
          .from(projectZohoApplication)
          .innerJoin(
            referenceItem,
            eq(referenceItem.id, projectZohoApplication.referenceItemId),
          )
          .where(
            and(
              eq(projectZohoApplication.projectId, source.id),
              eq(referenceItem.isActive, true),
              isNull(referenceItem.archivedAt),
            ),
          );
        if (apps.length) {
          await tx.insert(projectZohoApplication).values(
            apps.map((a) => ({
              projectId: row.id,
              referenceItemId: a.id,
              addedBy: me.userId,
            })),
          );
        }
        copied.zohoApplicationIds = apps.map((a) => a.id);
      }

      if (has("links")) {
        const links = await tx
          .select({
            title: projectLink.title,
            url: projectLink.url,
            visibility: projectLink.visibility,
          })
          .from(projectLink)
          .where(
            and(
              eq(projectLink.projectId, source.id),
              isNull(projectLink.removedAt),
            ),
          );
        if (links.length) {
          await tx.insert(projectLink).values(
            links.map((l) => ({
              projectId: row.id,
              ...l,
              createdBy: me.userId,
              updatedBy: me.userId,
            })),
          );
        }
        copied.linkCount = links.length;
      }

      if (has("pricing")) {
        const [pr] = await tx
          .select({
            pricingModel: projectPricing.pricingModel,
            currencyCode: projectPricing.currencyCode,
            agreedAmount: projectPricing.agreedAmount,
            hourlyRate: projectPricing.hourlyRate,
          })
          .from(projectPricing)
          .where(eq(projectPricing.projectId, source.id));
        if (pr) {
          await tx.insert(projectPricing).values({
            projectId: row.id,
            ...pr,
            createdBy: me.userId,
            updatedBy: me.userId,
          });
          // Top-level pricing properties: masked for readers without Read.
          Object.assign(copied, pr);
        }
      }

      let skippedAssignments = 0;
      if (has("assignments")) {
        const current = await tx
          .select({ userId: projectAssignment.userId })
          .from(projectAssignment)
          .where(
            and(
              eq(projectAssignment.projectId, source.id),
              isNull(projectAssignment.removedAt),
            ),
          );
        const ids = current.map((c) => c.userId);
        const active = await lockActiveEmployees(tx, ids);
        const toAssign = ids.filter((id) => active.has(id)).sort();
        skippedAssignments = ids.length - toAssign.length;
        if (toAssign.length) {
          await tx.insert(projectAssignment).values(
            toAssign.map((userId) => ({
              projectId: row.id,
              userId,
              assignedBy: me.userId,
            })),
          );
        }
        copied.assignedUserIds = toAssign;
      }

      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "project.duplicated",
        entityType: "project",
        entityId: row.id,
        after: {
          code: row.code,
          name: values.name,
          clientId: values.clientId,
          ownerUserId: values.ownerUserId,
          statusId: status.id,
          statusLabel: status.label,
          priority: values.priority,
          marketplaceId,
          copied: data.copy,
          ...(values.description ? { descriptionChanged: true } : {}),
          ...(values.clientNotes ? { clientNotesChanged: true } : {}),
          ...(values.internalNotes ? { internalNotesChanged: true } : {}),
          ...copied,
        },
        context: auditContext(me),
      });
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "project.duplicate_created",
        entityType: "project",
        entityId: source.id,
        after: { newProjectId: row.id },
        context: auditContext(me),
      });
      return { projectId: row.id, code: row.code, skippedAssignments };
    });
  } catch (e) {
    rethrowProjectError(e);
  }
}
