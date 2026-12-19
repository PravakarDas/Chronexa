// Tags: create, edit, list, details and duplicate warnings. Status changes
// and commissions are in status-service.ts.
//
// - A tag is always created Pending. While pending its customer,
//   application, request date and developers can change; the task and notes
//   can change until the project or client is archived.
// - Warnings cover only tags the actor can see, and are confirmed with an
//   opaque token bound to the request and to those tags. Unique rules the
//   database enforces give neutral messages (errors.ts).
// - Idempotency: one tag per creator and request id. The same request again
//   returns the first result; a reused id with other input is refused.
//   Changes are protected by the expected version instead.
import "server-only";
import {
  type SQL,
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  lte,
  ne,
  or,
  sql,
} from "drizzle-orm";
import { type DbExecutor, db } from "@/db";
import { companyToday, daysBetween } from "@/lib/company-time";
import { lockActor, type Actor } from "@/server/core/authz/actor";
import { authorize } from "@/server/core/authz/authorize";
import { conflict, notFound, validation } from "@/server/core/authz/errors";
import {
  assertQueryableFields,
  assertWritableFields,
  canField,
  maskFields,
} from "@/server/core/authz/fields";
import { scopeWhere } from "@/server/core/authz/scope";
import { writeAudit } from "@/server/core/audit/write";
import {
  issueConfirmationToken,
  stateFingerprint,
  verifyConfirmationToken,
} from "@/server/core/confirmation-token";
import { appRegistry, type Registry } from "@/server/core/registry";
import { auditContext, parseInput } from "@/server/core/service-utils";
import { client } from "../clients/schema";
import { userNames, visibleClientCondition } from "../projects/repository";
import { project } from "../projects/schema";
import { assertSelectableReferenceItem } from "../reference-data/options";
import { referenceItem } from "../reference-data/schema";
import { requestHash } from "../timesheets/entry-service";
import { visibleClients, visibleTasks } from "../timesheets/repository";
import { TAG_PAGE_SIZE, TAG_WARNINGS, type TagWarning } from "./constants";
import { isUniqueViolation, rethrowTagError } from "./errors";
import {
  MODULE,
  PROJECT_NOT_FOUND,
  SNAPSHOT,
  TAG_NOT_FOUND,
  TASK_NOT_FOUND,
  assertEligibleDevelopers,
  creatableProjects,
  developerIds,
  developersOf,
  findTagInScope,
  inForce,
  lockTagForChange,
  lockTagProject,
  replaceDevelopers,
} from "./repository";
import {
  tag,
  tagCommission,
  tagCommissionRule,
  tagCommissionShare,
  tagDeveloper,
  tagStatusChange,
} from "./schema";
import {
  createTagSchema,
  listTagsSchema,
  tagIdSchema,
  updateTagSchema,
} from "./validation";

export const REQUEST_REUSED_MESSAGE =
  "This request was already used with different values. Reload the form and try again.";
export const REQUEST_DONE_MESSAGE = "This request was already completed.";
export const FROZEN_MESSAGE =
  "The customer, application, request date and developers can only be changed while the tag is pending.";
export const FUTURE_REQUEST_MESSAGE =
  "The request date cannot be in the future.";

export interface TagWriteResult {
  tagId: string | null;
  version: number | null;
  replayed: boolean;
  /** True when nothing was written: confirm the warnings and resend. */
  needsConfirmation: boolean;
  warnings: TagWarning[];
  confirmationToken: string | null;
}

const written = (
  tagId: string,
  version: number,
  replayed = false,
): TagWriteResult => ({
  tagId,
  version,
  replayed,
  needsConfirmation: false,
  warnings: [],
  confirmationToken: null,
});

function notFuture(requestedOn: string) {
  if (requestedOn > companyToday()) {
    throw validation(FUTURE_REQUEST_MESSAGE, {
      issues: [{ path: "requestedOn", message: FUTURE_REQUEST_MESSAGE }],
    });
  }
}

async function assertTaskOfProject(
  tx: DbExecutor,
  me: Actor,
  projectId: string,
  taskId: string,
  registry: Registry,
) {
  const t = (await visibleTasks(tx, me, [taskId], registry)).get(taskId);
  if (t?.projectId !== projectId) throw notFound(TASK_NOT_FOUND);
}

// ---------------------------------------------------------------- warnings

/**
 * Returns a "needs confirmation" result when tags the actor can see look
 * like this one and the token does not confirm exactly this request.
 */
async function confirmOrAsk(
  tx: DbExecutor,
  me: Actor,
  d: {
    /** The tag being changed, or null for a new one. */
    tagId: string | null;
    version: number;
    projectId: string;
    clientId: string;
    customerEmail: string;
    zohoApplicationId: string;
    hash: string;
    token: string | null | undefined;
  },
  registry: Registry,
): Promise<TagWriteResult | null> {
  const view = authorize(me, "tags.view", registry);
  // That two projects share a client is told only to who can see the client.
  const clientVisible = (
    await visibleClients(tx, me, [d.clientId], registry)
  ).has(d.clientId);
  const similar = await tx
    .select({
      id: tag.id,
      status: tag.status,
      sameCustomer: sql<boolean>`${tag.customerEmail} = ${d.customerEmail}`,
    })
    .from(tag)
    .innerJoin(project, eq(project.id, tag.projectId))
    .where(
      and(
        eq(tag.zohoApplicationId, d.zohoApplicationId),
        or(
          eq(tag.customerEmail, d.customerEmail),
          clientVisible ? eq(project.clientId, d.clientId) : undefined,
        ),
        d.tagId ? ne(tag.id, d.tagId) : undefined,
        scopeWhere(me, view, registry),
      ),
    );
  if (similar.length === 0) return null;
  const warnings: TagWarning[] = [];
  if (similar.some((s) => s.sameCustomer))
    warnings.push(TAG_WARNINGS.sameCustomer);
  if (similar.some((s) => !s.sameCustomer))
    warnings.push(TAG_WARNINGS.sameClient);
  const binding = {
    purpose: "tags.duplicate",
    actorUserId: me.userId,
    subjectId: d.tagId ?? d.projectId,
    subjectVersion: d.version,
    extra: [d.hash, ...warnings],
    fingerprint: stateFingerprint(similar.map((s) => `${s.id}:${s.status}`)),
  };
  if (verifyConfirmationToken(d.token, binding)) return null;
  return {
    tagId: null,
    version: null,
    replayed: false,
    needsConfirmation: true,
    warnings,
    confirmationToken: issueConfirmationToken(binding),
  };
}

// ---------------------------------------------------------------- create

async function replay(
  actor: Actor,
  requestId: string,
  hash: string,
  registry: Registry,
): Promise<TagWriteResult | null> {
  const [row] = await db
    .select({ id: tag.id, requestHash: tag.requestHash })
    .from(tag)
    .where(
      and(eq(tag.createdBy, actor.userId), eq(tag.clientRequestId, requestId)),
    );
  if (!row) return null;
  if (row.requestHash !== hash) throw conflict(REQUEST_REUSED_MESSAGE);
  const view = authorize(actor, "tags.view", registry);
  const visible = await findTagInScope(db, actor, view, row.id, registry);
  if (!visible) throw conflict(REQUEST_DONE_MESSAGE);
  return written(row.id, visible.version, true);
}

function assertCreateFields(
  actor: Actor,
  d: { notes: string | null; developerUserIds: readonly string[] },
  registry: Registry,
) {
  assertWritableFields(
    actor,
    MODULE,
    {
      customerEmail: true,
      ...(d.notes ? { notes: true } : {}),
      ...(d.developerUserIds.length > 0 ? { developerUserIds: true } : {}),
    },
    registry,
  );
}

/** Creates a Pending tag (tags.create; Customer Edit). */
export async function createTag(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<TagWriteResult> {
  authorize(actor, "tags.create", registry);
  const d = parseInput(createTagSchema, input);
  assertCreateFields(actor, d, registry);
  const { requestId, confirmationToken, ...values } = d;
  const hash = requestHash("tags.create", values);
  const earlier = await replay(actor, requestId, hash, registry);
  if (earlier) return earlier;
  notFuture(d.requestedOn);
  try {
    const result = await db.transaction(async (tx) => {
      const me = await lockActor(tx, actor, registry);
      const grant = authorize(me, "tags.create", registry);
      assertCreateFields(me, d, registry);
      const allowed = async () => {
        const [p] = await tx
          .select({ id: project.id })
          .from(project)
          .where(
            and(
              eq(project.id, d.projectId),
              creatableProjects(me, grant, registry),
            ),
          );
        if (!p) throw notFound(PROJECT_NOT_FOUND);
      };
      await allowed();
      const { clientId } = await lockTagProject(tx, d.projectId);
      // Again under the project lock: the team may have changed meanwhile.
      await allowed();
      if (d.taskId)
        await assertTaskOfProject(tx, me, d.projectId, d.taskId, registry);
      const ask = await confirmOrAsk(
        tx,
        me,
        {
          ...values,
          tagId: null,
          version: 0,
          clientId,
          hash,
          token: confirmationToken,
        },
        registry,
      );
      if (ask) return ask;
      await assertEligibleDevelopers(tx, d.projectId, d.developerUserIds);
      await assertSelectableReferenceItem(
        tx,
        "zoho_application",
        d.zohoApplicationId,
        "zohoApplicationId",
      );
      const { developerUserIds, ...row } = values;
      const [created] = await tx
        .insert(tag)
        .values({
          ...row,
          statusDate: d.requestedOn,
          clientRequestId: requestId,
          requestHash: hash,
          createdBy: me.userId,
          updatedBy: me.userId,
        })
        .returning({ id: tag.id, version: tag.version });
      await replaceDevelopers(tx, created.id, [], developerUserIds);
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "tag.created",
        entityType: "tag",
        entityId: created.id,
        after: {
          projectId: d.projectId,
          clientId,
          taskId: d.taskId,
          customerEmail: d.customerEmail,
          zohoApplicationId: d.zohoApplicationId,
          requestedOn: d.requestedOn,
          status: "pending",
          developerUserIds,
          // Note text never enters the audit log.
          notesGiven: !!d.notes,
        },
        context: auditContext(me),
      });
      return written(created.id, created.version);
    });
    if (!result.needsConfirmation) return result;
    // The "similar" tag may be this same request, committed meanwhile.
    return (await replay(actor, requestId, hash, registry)) ?? result;
  } catch (e) {
    // Any unique rule may be hit first by an identical concurrent request.
    if (isUniqueViolation(e)) {
      const again = await replay(actor, requestId, hash, registry);
      if (again) return again;
    }
    rethrowTagError(e);
  }
}

// ---------------------------------------------------------------- update

type UpdateInput = ReturnType<typeof updateTagSchema.parse>;

/**
 * Every given property needs its Edit permission, changed or not (an equal
 * value that passes silently would confirm a guess). The application is part
 * of the duplicate check on the customer, so it needs Customer Edit too.
 */
function assertUpdateFields(actor: Actor, d: UpdateInput, registry: Registry) {
  assertWritableFields(
    actor,
    MODULE,
    {
      ...(d.customerEmail !== undefined || d.zohoApplicationId !== undefined
        ? { customerEmail: true }
        : {}),
      ...(d.notes !== undefined ? { notes: true } : {}),
      ...(d.developerUserIds !== undefined ? { developerUserIds: true } : {}),
    },
    registry,
  );
}

/** Edits a tag (tags.update). Never touches its status or commissions. */
export async function updateTag(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<TagWriteResult> {
  authorize(actor, "tags.update", registry);
  const d = parseInput(updateTagSchema, input);
  assertUpdateFields(actor, d, registry);
  try {
    return await db.transaction(async (tx) => {
      const { me, target, clientId } = await lockTagForChange(
        tx,
        actor,
        ["tags.update"],
        d,
        registry,
      );
      assertUpdateFields(me, d, registry);
      const next = {
        taskId: d.taskId === undefined ? target.taskId : d.taskId,
        customerEmail: d.customerEmail ?? target.customerEmail,
        zohoApplicationId: d.zohoApplicationId ?? target.zohoApplicationId,
        requestedOn: d.requestedOn ?? target.requestedOn,
        notes: d.notes === undefined ? target.notes : d.notes,
      };
      const selected = await developerIds(tx, target.id);
      const developers = d.developerUserIds ?? selected;
      const added = developers.filter((id) => !selected.includes(id));
      const developersChanged =
        added.length > 0 || developers.length !== selected.length;
      const emailChanged = next.customerEmail !== target.customerEmail;
      const appChanged = next.zohoApplicationId !== target.zohoApplicationId;
      const dateChanged = next.requestedOn !== target.requestedOn;
      const taskChanged = next.taskId !== target.taskId;
      const notesChanged = next.notes !== target.notes;
      if (
        target.status !== "pending" &&
        (emailChanged || appChanged || dateChanged || developersChanged)
      ) {
        throw conflict(FROZEN_MESSAGE);
      }
      if (
        !(emailChanged || appChanged || dateChanged) &&
        !(developersChanged || taskChanged || notesChanged)
      ) {
        return written(target.id, target.version);
      }
      if (dateChanged) notFuture(next.requestedOn);
      if (taskChanged && next.taskId) {
        await assertTaskOfProject(
          tx,
          me,
          target.projectId,
          next.taskId,
          registry,
        );
      }
      if (emailChanged || appChanged) {
        const { confirmationToken, ...request } = d;
        const ask = await confirmOrAsk(
          tx,
          me,
          {
            ...next,
            tagId: target.id,
            version: target.version,
            projectId: target.projectId,
            clientId,
            hash: requestHash("tags.update", request),
            token: confirmationToken,
          },
          registry,
        );
        if (ask) return ask;
      }
      await assertEligibleDevelopers(tx, target.projectId, added);
      if (appChanged) {
        await assertSelectableReferenceItem(
          tx,
          "zoho_application",
          next.zohoApplicationId,
          "zohoApplicationId",
        );
      }
      const version = target.version + 1;
      await tx
        .update(tag)
        .set({
          ...next,
          version,
          updatedBy: me.userId,
          updatedAt: new Date(),
        })
        .where(eq(tag.id, target.id));
      await replaceDevelopers(tx, target.id, selected, developers);
      const changed = (
        v: Pick<
          typeof target,
          "taskId" | "customerEmail" | "zohoApplicationId" | "requestedOn"
        >,
        ids: readonly string[],
      ) => ({
        projectId: target.projectId,
        clientId,
        ...(taskChanged ? { taskId: v.taskId } : {}),
        ...(emailChanged ? { customerEmail: v.customerEmail } : {}),
        ...(appChanged ? { zohoApplicationId: v.zohoApplicationId } : {}),
        ...(dateChanged ? { requestedOn: v.requestedOn } : {}),
        ...(developersChanged ? { developerUserIds: ids } : {}),
      });
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "tag.updated",
        entityType: "tag",
        entityId: target.id,
        before: changed(target, selected),
        after: {
          ...changed(next, developers),
          ...(notesChanged ? { notesChanged: true } : {}),
        },
        context: auditContext(me),
      });
      return written(target.id, version);
    });
  } catch (e) {
    rethrowTagError(e);
  }
}

// ---------------------------------------------------------------- reads

/** Filters shared by the list and the tag report (checked by the caller). */
export function tagConditions(f: {
  projectId: string | null;
  clientId: string | null;
  zohoApplicationId: string | null;
  developerUserId: string | null;
}): SQL | undefined {
  return and(
    f.projectId ? eq(tag.projectId, f.projectId) : undefined,
    f.clientId ? eq(project.clientId, f.clientId) : undefined,
    f.zohoApplicationId
      ? eq(tag.zohoApplicationId, f.zohoApplicationId)
      : undefined,
    f.developerUserId
      ? sql`exists (select 1 from ${tagDeveloper} where ${tagDeveloper.tagId} = ${tag.id} and ${tagDeveloper.userId} = ${f.developerUserId})`
      : undefined,
  );
}

/**
 * Filtering by client needs clients.view and by developer Developers Read;
 * a client outside the actor's scope matches nothing.
 */
export function assertTagFilters(
  actor: Actor,
  f: { clientId: string | null; developerUserId: string | null },
  registry: Registry,
): SQL | undefined {
  if (f.developerUserId)
    assertQueryableFields(actor, MODULE, ["developerUserIds"], registry);
  if (!f.clientId) return undefined;
  authorize(actor, "clients.view", registry);
  return visibleClientCondition(actor, registry);
}

const listColumns = {
  t: tag,
  project: { id: project.id, code: project.code, name: project.name },
  clientId: project.clientId,
  applicationLabel: referenceItem.label,
};

/** Turns tag rows into views: names the actor may see, fields masked. */
async function tagViews(
  tx: DbExecutor,
  actor: Actor,
  rows: {
    t: typeof tag.$inferSelect;
    project: { id: string; code: string; name: string };
    clientId: string;
    applicationLabel: string;
  }[],
  registry: Registry,
) {
  const ids = rows.map((r) => r.t.id);
  const [clients, tasks, developers, amounts] = [
    await visibleClients(
      tx,
      actor,
      rows.map((r) => r.clientId),
      registry,
    ),
    await visibleTasks(
      tx,
      actor,
      rows.map((r) => r.t.taskId),
      registry,
    ),
    await developersOf(tx, ids),
    await tx
      .select({ tagId: tagCommission.tagId, amount: tagCommission.amount })
      .from(tagCommission)
      .where(and(inArray(tagCommission.tagId, ids), inForce(tx))),
  ];
  const amountOf = new Map(amounts.map((a) => [a.tagId, a.amount]));
  const today = companyToday();
  return rows.map(({ t, project: p, clientId, applicationLabel }) => {
    const linked = t.taskId ? tasks.get(t.taskId) : undefined;
    return maskFields(
      actor,
      MODULE,
      {
        id: t.id,
        // Visible: the project is part of every tag scope.
        project: p,
        client: clients.get(clientId) ?? null,
        task: linked
          ? { id: linked.id, code: linked.code, name: linked.name }
          : null,
        customerEmail: t.customerEmail,
        zohoApplicationId: t.zohoApplicationId,
        applicationLabel,
        status: t.status,
        statusDate: t.statusDate,
        statusReason: t.statusReason,
        requestedOn: t.requestedOn,
        /** Days a pending tag has waited since the request date. */
        ageDays:
          t.status === "pending" ? daysBetween(t.requestedOn, today) : null,
        notes: t.notes,
        developers: developers.get(t.id) ?? [],
        /** USD of the commission in force; null without one. */
        commissionAmount: amountOf.get(t.id) ?? null,
        version: t.version,
        createdAt: t.createdAt,
        updatedAt: t.updatedAt,
      },
      registry,
    );
  });
}

/**
 * Tags in scope. The pending report is this list with status "pending" and
 * sort "oldest".
 */
export async function listTags(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
) {
  const grant = authorize(actor, "tags.view", registry);
  const f = parseInput(listTagsSchema, input ?? {});
  const clientScope = assertTagFilters(actor, f, registry);
  if (f.customer)
    assertQueryableFields(actor, MODULE, ["customerEmail"], registry);
  const direction = f.sort === "oldest" ? asc : desc;
  return db.transaction(async (tx) => {
    const rows = await tx
      .select(listColumns)
      .from(tag)
      .innerJoin(project, eq(project.id, tag.projectId))
      .innerJoin(client, eq(client.id, project.clientId))
      .innerJoin(referenceItem, eq(referenceItem.id, tag.zohoApplicationId))
      .where(
        and(
          scopeWhere(actor, grant, registry),
          clientScope,
          tagConditions(f),
          f.taskId ? eq(tag.taskId, f.taskId) : undefined,
          f.status ? eq(tag.status, f.status) : undefined,
          f.from ? gte(tag.requestedOn, f.from) : undefined,
          f.to ? lte(tag.requestedOn, f.to) : undefined,
          f.customer
            ? sql`strpos(${tag.customerEmail}, ${f.customer}) > 0`
            : undefined,
        ),
      )
      .orderBy(
        direction(tag.requestedOn),
        direction(tag.createdAt),
        direction(tag.id),
      )
      .limit(TAG_PAGE_SIZE + 1)
      .offset((f.page - 1) * TAG_PAGE_SIZE);
    return {
      rows: await tagViews(tx, actor, rows.slice(0, TAG_PAGE_SIZE), registry),
      page: f.page,
      hasMore: rows.length > TAG_PAGE_SIZE,
    };
  }, SNAPSHOT);
}

/** One tag with its status history and commission ledger. */
export async function getTag(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
) {
  const grant = authorize(actor, "tags.view", registry);
  const { tagId } = parseInput(tagIdSchema, input);
  return db.transaction(async (tx) => {
    const rows = await tx
      .select(listColumns)
      .from(tag)
      .innerJoin(project, eq(project.id, tag.projectId))
      .innerJoin(referenceItem, eq(referenceItem.id, tag.zohoApplicationId))
      .where(and(eq(tag.id, tagId), scopeWhere(actor, grant, registry)));
    if (rows.length === 0) throw notFound(TAG_NOT_FOUND);
    const [view] = await tagViews(tx, actor, rows, registry);
    const history = await tx
      .select()
      .from(tagStatusChange)
      .where(eq(tagStatusChange.tagId, tagId))
      .orderBy(asc(tagStatusChange.changedAt), asc(tagStatusChange.id));
    const reads = (group: string) =>
      canField(actor, MODULE, group, "read", registry);
    const ledger = reads("commissions")
      ? await tx
          .select({
            c: tagCommission,
            rateFrom: tagCommissionRule.effectiveFrom,
            rateIsGlobal: sql<boolean>`${tagCommissionRule.zohoApplicationId} is null`,
          })
          .from(tagCommission)
          .innerJoin(
            tagCommissionRule,
            eq(tagCommissionRule.id, tagCommission.ruleId),
          )
          .where(eq(tagCommission.tagId, tagId))
          // A reversal and its replacement share created_at.
          .orderBy(asc(tagCommission.createdAt), desc(tagCommission.kind))
      : [];
    // Shares name colleagues: Developers Read as well.
    const shares =
      ledger.length > 0 && reads("developers")
        ? await tx
            .select({
              commissionId: tagCommissionShare.commissionId,
              userId: tagCommissionShare.userId,
              amount: tagCommissionShare.amount,
            })
            .from(tagCommissionShare)
            .innerJoin(
              tagCommission,
              eq(tagCommission.id, tagCommissionShare.commissionId),
            )
            .where(eq(tagCommission.tagId, tagId))
            .orderBy(asc(tagCommissionShare.userId))
        : null;
    const names = await userNames(tx, [
      ...history.map((h) => h.changedBy),
      ...(shares ?? []).map((s) => s.userId),
    ]);
    return {
      ...view,
      history: history.map((h) =>
        maskFields(
          actor,
          MODULE,
          {
            fromStatus: h.fromStatus,
            toStatus: h.toStatus,
            /** The date it took effect; changedAt is when it was recorded. */
            effectiveOn: h.effectiveOn,
            reason: h.reason,
            changedByName: h.changedBy
              ? (names.get(h.changedBy) ?? null)
              : null,
            changedAt: h.changedAt,
          },
          registry,
        ),
      ),
      /** null: not readable. */
      commissions: reads("commissions")
        ? ledger.map(({ c, rateFrom, rateIsGlobal }) =>
            maskFields(
              actor,
              MODULE,
              {
                id: c.id,
                kind: c.kind,
                cause: c.cause,
                commissionAmount: c.amount,
                rateFrom,
                rateIsGlobal,
                entryDate: c.entryDate,
                reversesId: c.reversesId,
                replacesId: c.replacesId,
                reason: c.reason,
                recordedAt: c.createdAt,
                shares:
                  shares
                    ?.filter((s) => s.commissionId === c.id)
                    .map((s) => ({
                      userId: s.userId,
                      name: names.get(s.userId) ?? null,
                      amount: s.amount,
                    })) ?? null,
              },
              registry,
            ),
          )
        : null,
    };
  }, SNAPSHOT);
}
