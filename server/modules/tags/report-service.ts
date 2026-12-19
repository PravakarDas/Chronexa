// Tag and commission reports, and the employee's own commissions. Read-only;
// each report is one REPEATABLE READ snapshot, totalled by the database.
//
// - Tag counts use the request date and the CURRENT status: they do not say
//   what the status was at an earlier time.
// - Commission amounts use the entry date: the tagged date for commissions,
//   undone taggings and corrections (so a correction changes the month of
//   the original commission), the disassociation date for disassociations.
//     gross            commissions first recorded by a tagging
//     corrections      undone taggings, corrected commissions and their
//                      replacements
//     disassociations  reversals by disassociation
//     net              the sum of the three
// - Totals are given only when nothing can be hidden from the viewer
//   (`complete`); otherwise they are null, never a partial sum shown as the
//   company's. Grouped by developer, tag counts overlap (a tag with two
//   developers counts for both): `additive` is false.
// - Finance is not involved: its cash profit does not include commissions.
import "server-only";
import { type SQL, and, count, desc, eq, gte, lte, sql } from "drizzle-orm";
import { db } from "@/db";
import { user } from "@/db/schema";
import { companyToday, daysBetween } from "@/lib/company-time";
import type { Actor } from "@/server/core/authz/actor";
import { authorize, grantOf } from "@/server/core/authz/authorize";
import { assertQueryableFields } from "@/server/core/authz/fields";
import { scopeWhere } from "@/server/core/authz/scope";
import { appRegistry, type Registry } from "@/server/core/registry";
import { parseInput } from "@/server/core/service-utils";
import { client } from "../clients/schema";
import { visibleClientCondition } from "../projects/repository";
import { project } from "../projects/schema";
import { referenceItem } from "../reference-data/schema";
import { visibleProjects } from "../timesheets/repository";
import { TAG_PAGE_SIZE } from "./constants";
import { MODULE, SNAPSHOT } from "./repository";
import { tag, tagCommission, tagCommissionShare, tagDeveloper } from "./schema";
import { assertTagFilters, tagConditions } from "./tag-service";
import {
  commissionReportSchema,
  ownCommissionsSchema,
  tagReportSchema,
} from "./validation";

type Group = ReturnType<typeof tagReportSchema.parse>["groupBy"];

/** Key and display label of a group; the rows are already in scope. */
function groupOf(group: Group, dateColumn: SQL): { key: SQL; label: SQL } {
  switch (group) {
    case "status":
      return { key: sql`${tag.status}::text`, label: sql`${tag.status}::text` };
    case "application":
      return {
        key: sql`${referenceItem.id}::text`,
        label: sql`${referenceItem.label}`,
      };
    case "client":
      return {
        key: sql`${client.id}::text`,
        label: sql`${client.code} || ' · ' || ${client.name}`,
      };
    case "project":
      return {
        key: sql`${project.id}::text`,
        label: sql`${project.code} || ' · ' || ${project.name}`,
      };
    case "developer":
      return { key: sql`${user.id}::text`, label: sql`${user.name}` };
    case "month": {
      const month = sql`to_char(${dateColumn}, 'YYYY-MM')`;
      return { key: month, label: month };
    }
  }
}

/**
 * Access shared by both reports (view_reports is already checked): the
 * record scope, the filter permissions and whether the viewer's scopes can
 * hide anything.
 */
function reportAccess(
  actor: Actor,
  f: {
    groupBy: Group;
    clientId: string | null;
    developerUserId: string | null;
  },
  registry: Registry,
): { where: SQL | undefined; complete: boolean } {
  const grant = authorize(actor, "tags.view", registry);
  if (f.groupBy === "developer")
    assertQueryableFields(actor, MODULE, ["developers"], registry);
  const byClient = f.groupBy === "client" || f.clientId !== null;
  if (byClient) authorize(actor, "clients.view", registry);
  const all = (key: string) => grantOf(actor, key, registry)?.scope === "all";
  return {
    where: and(
      scopeWhere(actor, grant, registry),
      assertTagFilters(actor, f, registry),
      byClient ? visibleClientCondition(actor, registry) : undefined,
    ),
    complete:
      grant.scope === "all" &&
      all("projects.view") &&
      all("tasks.view") &&
      (!byClient || all("clients.view")),
  };
}

const page = <T>(rows: T[], number: number) => ({
  rows: rows.slice(0, TAG_PAGE_SIZE),
  page: number,
  hasMore: rows.length > TAG_PAGE_SIZE,
});

/** Dashboard: pending tags the actor can see, and the longest wait. */
export async function pendingTags(
  actor: Actor,
  registry: Registry = appRegistry,
): Promise<{ count: number; oldestDays: number | null }> {
  const grant = authorize(actor, "tags.view", registry);
  const [row] = await db
    .select({
      count: sql<number>`count(*)::int`,
      oldest: sql<string | null>`min(${tag.requestedOn})::text`,
    })
    .from(tag)
    .where(and(scopeWhere(actor, grant, registry), eq(tag.status, "pending")));
  return {
    count: row.count,
    oldestDays: row.oldest ? daysBetween(row.oldest, companyToday()) : null,
  };
}

/** Tag counts by current status, over the request date. */
export async function tagReport(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
) {
  authorize(actor, "tags.view_reports", registry);
  const f = parseInput(tagReportSchema, input);
  const access = reportAccess(actor, f, registry);
  const where = and(
    access.where,
    tagConditions(f),
    f.status ? eq(tag.status, f.status) : undefined,
    f.from ? gte(tag.requestedOn, f.from) : undefined,
    f.to ? lte(tag.requestedOn, f.to) : undefined,
  );
  const of = (status: string) =>
    sql<number>`(count(*) filter (where ${tag.status} = ${status}))::int`;
  const counts = {
    total: sql<number>`count(*)::int`,
    pending: of("pending"),
    tagged: of("tagged"),
    taggedBefore: of("tagged_before"),
    rejected: of("rejected"),
    disassociated: of("disassociated"),
  };
  const { key, label } = groupOf(f.groupBy, sql`${tag.requestedOn}`);
  const byDeveloper = f.groupBy === "developer";
  return db.transaction(async (tx) => {
    const rows = await tx
      .select({
        /** null: tags without a developer. */
        key: sql<string | null>`${key}`,
        label: sql<string | null>`${label}`,
        ...counts,
      })
      .from(tag)
      .innerJoin(project, eq(project.id, tag.projectId))
      .innerJoin(client, eq(client.id, project.clientId))
      .innerJoin(referenceItem, eq(referenceItem.id, tag.zohoApplicationId))
      // Joined only when grouping by developer (else one row per tag).
      .leftJoin(
        tagDeveloper,
        byDeveloper ? eq(tagDeveloper.tagId, tag.id) : sql`false`,
      )
      .leftJoin(user, eq(user.id, tagDeveloper.userId))
      .where(
        and(
          where,
          // One developer's report lists that developer only.
          byDeveloper && f.developerUserId
            ? eq(tagDeveloper.userId, f.developerUserId)
            : undefined,
        ),
      )
      .groupBy(key, label)
      .orderBy(label, key)
      .limit(TAG_PAGE_SIZE + 1)
      .offset((f.page - 1) * TAG_PAGE_SIZE);
    const totals = access.complete
      ? (
          await tx
            .select(counts)
            .from(tag)
            .innerJoin(project, eq(project.id, tag.projectId))
            .innerJoin(client, eq(client.id, project.clientId))
            .where(where)
        )[0]
      : null;
    return {
      ...page(rows, f.page),
      groupBy: f.groupBy,
      additive: !byDeveloper,
      complete: access.complete,
      /** Distinct tags; null when something may be hidden. */
      totals,
    };
  }, SNAPSHOT);
}

/** Sums of ledger amounts (a commission's, or one developer's shares). */
function sums(amount: SQL) {
  const of = (condition?: SQL) =>
    condition
      ? sql<string>`coalesce(sum(${amount}) filter (where ${condition}), 0)::numeric(19,2)::text`
      : sql<string>`coalesce(sum(${amount}), 0)::numeric(19,2)::text`;
  return {
    grossAmount: of(sql`${tagCommission.cause} = 'tagged'`),
    correctionAmount: of(
      sql`${tagCommission.cause} in ('corrected', 'undone')`,
    ),
    disassociationAmount: of(sql`${tagCommission.cause} = 'disassociated'`),
    netAmount: of(),
  };
}

/** Commissions over the entry date (Commissions Read). */
export async function commissionReport(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
) {
  authorize(actor, "tags.view_reports", registry);
  const f = parseInput(commissionReportSchema, input);
  const access = reportAccess(actor, f, registry);
  assertQueryableFields(actor, MODULE, ["netAmount"], registry);
  // By developer, or for one: that developer's shares (kept in the ledger
  // even when a correction removed them from the tag).
  const byShare = f.groupBy === "developer" || f.developerUserId !== null;
  const amounts = sums(
    byShare ? sql`${tagCommissionShare.amount}` : sql`${tagCommission.amount}`,
  );
  const where = and(
    access.where,
    tagConditions({ ...f, developerUserId: null }),
    f.developerUserId
      ? eq(tagCommissionShare.userId, f.developerUserId)
      : undefined,
    f.from ? gte(tagCommission.entryDate, f.from) : undefined,
    f.to ? lte(tagCommission.entryDate, f.to) : undefined,
  );
  const { key, label } = groupOf(f.groupBy, sql`${tagCommission.entryDate}`);
  return db.transaction(async (tx) => {
    const ledger = (fields: { key: SQL; label: SQL }) =>
      tx
        .select({
          key: sql<string>`${fields.key}`,
          label: sql<string>`${fields.label}`,
          ...amounts,
        })
        .from(tagCommission)
        .innerJoin(tag, eq(tag.id, tagCommission.tagId))
        .innerJoin(project, eq(project.id, tag.projectId))
        .innerJoin(client, eq(client.id, project.clientId))
        .innerJoin(referenceItem, eq(referenceItem.id, tag.zohoApplicationId))
        // Joined only when shares are summed (else one row per ledger row).
        .leftJoin(
          tagCommissionShare,
          byShare
            ? eq(tagCommissionShare.commissionId, tagCommission.id)
            : sql`false`,
        )
        .leftJoin(user, eq(user.id, tagCommissionShare.userId))
        .where(where);
    const rows = await ledger({ key, label })
      .groupBy(key, label)
      .orderBy(label, key)
      .limit(TAG_PAGE_SIZE + 1)
      .offset((f.page - 1) * TAG_PAGE_SIZE);
    const [all] = access.complete
      ? await ledger({ key: sql`'total'`, label: sql`'total'` })
      : [];
    return {
      ...page(rows, f.page),
      groupBy: f.groupBy,
      complete: access.complete,
      /** null when something may be hidden. */
      totals: all
        ? {
            grossAmount: all.grossAmount,
            correctionAmount: all.correctionAmount,
            disassociationAmount: all.disassociationAmount,
            netAmount: all.netAmount,
          }
        : null,
    };
  }, SNAPSHOT);
}

/**
 * The actor's own commission shares (tags.view_own_commissions only; the
 * employee is always the actor). Also covers projects they have left. Those
 * rows are `restricted`: date, kind and own amount, and nothing that tells
 * which project, application or customer it was. No row contains a
 * commission total, a rate, a colleague or a number of developers.
 */
export async function myCommissions(
  actor: Actor,
  input: unknown = {},
  registry: Registry = appRegistry,
) {
  authorize(actor, "tags.view_own_commissions", registry);
  const f = parseInput(ownCommissionsSchema, input ?? {});
  const where = and(
    eq(tagCommissionShare.userId, actor.userId),
    f.from ? gte(tagCommission.entryDate, f.from) : undefined,
    f.to ? lte(tagCommission.entryDate, f.to) : undefined,
  );
  return db.transaction(async (tx) => {
    const rows = await tx
      .select({
        entryDate: tagCommission.entryDate,
        cause: tagCommission.cause,
        kind: tagCommission.kind,
        ownAmount: tagCommissionShare.amount,
        recordedAt: tagCommission.createdAt,
        projectId: tag.projectId,
        applicationLabel: referenceItem.label,
      })
      .from(tagCommissionShare)
      .innerJoin(
        tagCommission,
        eq(tagCommission.id, tagCommissionShare.commissionId),
      )
      .innerJoin(tag, eq(tag.id, tagCommission.tagId))
      .innerJoin(referenceItem, eq(referenceItem.id, tag.zohoApplicationId))
      .where(where)
      .orderBy(
        desc(tagCommission.entryDate),
        desc(tagCommission.createdAt),
        desc(tagCommission.id),
      )
      .limit(TAG_PAGE_SIZE)
      .offset((f.page - 1) * TAG_PAGE_SIZE);
    const projects = await visibleProjects(
      tx,
      actor,
      rows.map((r) => r.projectId),
      registry,
    );
    const { total, ...own } = (
      await tx
        .select({
          total: count(),
          ...sums(sql`${tagCommissionShare.amount}`),
        })
        .from(tagCommissionShare)
        .innerJoin(
          tagCommission,
          eq(tagCommission.id, tagCommissionShare.commissionId),
        )
        .where(where)
    )[0];
    return {
      rows: rows.map(({ projectId, applicationLabel, ...r }) => {
        const p = projects.get(projectId);
        return {
          ...r,
          restricted: !p,
          project: p ? { id: p.id, code: p.code, name: p.name } : null,
          applicationLabel: p ? applicationLabel : null,
        };
      }),
      /** Number of the actor's own ledger rows, for paging. */
      total,
      page: f.page,
      pageSize: TAG_PAGE_SIZE,
      /** Of the whole period, not only this page. */
      totals: own,
    };
  }, SNAPSHOT);
}
