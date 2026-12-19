// Commission rates: one amount (USD) per application or the global default,
// each from a date on. Rows are immutable.
//
//   supersede  add a row with a later date: earlier dates keep the old rate
//   retire     add a row without an amount: from its date the application
//              uses the global default (a retired global default: no rate)
//   correct    void the incorrect row and, if needed, add its replacement in
//              the same transaction
//
// Selection on a date is one SQL function, chronexa_tag_rule_on() (migration
// 0015). Nothing here changes a recorded commission: each keeps its own
// amount and rate reference until it is corrected on purpose.
import "server-only";
import { desc, eq, isNull, sql } from "drizzle-orm";
import { type DbExecutor, db } from "@/db";
import { checkAmount } from "@/lib/currency";
import { cmp, dec } from "@/lib/money";
import { lockActor, type Actor } from "@/server/core/authz/actor";
import { authorize } from "@/server/core/authz/authorize";
import { conflict, notFound, validation } from "@/server/core/authz/errors";
import {
  assertQueryableFields,
  assertWritableFields,
  maskMany,
} from "@/server/core/authz/fields";
import { writeAudit } from "@/server/core/audit/write";
import { appRegistry, type Registry } from "@/server/core/registry";
import { auditContext, parseInput } from "@/server/core/service-utils";
import { assertSelectableReferenceItem } from "../reference-data/options";
import { referenceItem } from "../reference-data/schema";
import { TAG_PAGE_SIZE } from "./constants";
import { STALE_MESSAGE, rethrowTagError } from "./errors";
import { MODULE } from "./repository";
import { tagCommissionRule } from "./schema";
import {
  addRateSchema,
  correctRateSchema,
  listRatesSchema,
  rateOnSchema,
} from "./validation";

function assertManage(actor: Actor, registry: Registry) {
  authorize(actor, "tags.manage_rules", registry);
  assertWritableFields(actor, MODULE, { rateAmount: true }, registry);
}

function usd(raw: string | null, path: string): string | null {
  if (raw === null) return null;
  const c = checkAmount(raw, "USD", { allowZero: true });
  if (!c.ok) {
    throw validation(c.message, { issues: [{ path, message: c.message }] });
  }
  return c.value;
}

interface RateValues {
  zohoApplicationId: string | null;
  /** null: retired from this date. */
  amount: string | null;
  effectiveFrom: string;
}

async function insertRate(
  tx: DbExecutor,
  me: Actor,
  v: RateValues,
): Promise<string> {
  const [row] = await tx
    .insert(tagCommissionRule)
    .values({ ...v, createdBy: me.userId, updatedBy: me.userId })
    .returning({ id: tagCommissionRule.id });
  await writeAudit(tx, {
    actorUserId: me.userId,
    actorType: "employee",
    action: "tag.rate_added",
    entityType: "tag_commission_rule",
    entityId: row.id,
    after: {
      zohoApplicationId: v.zohoApplicationId,
      rateAmount: v.amount,
      effectiveFrom: v.effectiveFrom,
      retired: v.amount === null,
    },
    context: auditContext(me),
  });
  return row.id;
}

/** Adds a rate, or retires one from a date (amount null). */
export async function addRate(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ ruleId: string }> {
  assertManage(actor, registry);
  const d = parseInput(addRateSchema, input);
  const amount = usd(d.amount, "amount");
  try {
    return await db.transaction(async (tx) => {
      const me = await lockActor(tx, actor, registry);
      assertManage(me, registry);
      // The rate of an inactive application can still be retired.
      if (d.zohoApplicationId && amount !== null) {
        await assertSelectableReferenceItem(
          tx,
          "zoho_application",
          d.zohoApplicationId,
          "zohoApplicationId",
        );
      }
      return { ruleId: await insertRate(tx, me, { ...d, amount }) };
    });
  } catch (e) {
    rethrowTagError(e);
  }
}

/** Voids an incorrect rate (final), optionally with its replacement. */
export async function correctRate(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ ruleId: string; replacementId: string | null }> {
  assertManage(actor, registry);
  const d = parseInput(correctRateSchema, input);
  const replacement = d.replacement && {
    amount: usd(d.replacement.amount, "replacement.amount"),
    effectiveFrom: d.replacement.effectiveFrom,
  };
  try {
    return await db.transaction(async (tx) => {
      const me = await lockActor(tx, actor, registry);
      assertManage(me, registry);
      const [r] = await tx
        .select()
        .from(tagCommissionRule)
        .where(eq(tagCommissionRule.id, d.ruleId))
        .for("update");
      if (!r) throw notFound("Commission rate not found.");
      if (r.version !== d.expectedVersion) throw conflict(STALE_MESSAGE);
      if (r.voidedAt) throw conflict("This rate is already voided.");
      const sameAmount =
        replacement &&
        (replacement.amount === null || r.amount === null
          ? replacement.amount === r.amount
          : cmp(dec(replacement.amount), dec(r.amount)) === 0);
      if (sameAmount && replacement?.effectiveFrom === r.effectiveFrom) {
        throw conflict("Nothing would change.");
      }
      await tx
        .update(tagCommissionRule)
        .set({
          voidedAt: new Date(),
          voidedBy: me.userId,
          voidReason: d.reason,
          version: r.version + 1,
          updatedBy: me.userId,
          updatedAt: new Date(),
        })
        .where(eq(tagCommissionRule.id, r.id));
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "tag.rate_voided",
        entityType: "tag_commission_rule",
        entityId: r.id,
        before: {
          zohoApplicationId: r.zohoApplicationId,
          rateAmount: r.amount,
          effectiveFrom: r.effectiveFrom,
        },
        after: { voided: true, reasonGiven: true },
        context: auditContext(me),
      });
      return {
        ruleId: r.id,
        replacementId: replacement
          ? await insertRate(tx, me, {
              zohoApplicationId: r.zohoApplicationId,
              ...replacement,
            })
          : null,
      };
    });
  } catch (e) {
    rethrowTagError(e);
  }
}

/**
 * The rate a tag of this application would use on a date (tags.view and
 * Commissions Read). null: there is none, so tagging is refused; "0.0000"
 * is an explicit zero rate. Only informative: tagging selects it again.
 */
export async function rateOnDate(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ rateAmount: string | null }> {
  authorize(actor, "tags.view", registry);
  assertQueryableFields(actor, MODULE, ["rateAmount"], registry);
  const d = parseInput(rateOnSchema, input);
  const [row] = await db
    .select({ rateAmount: tagCommissionRule.amount })
    .from(tagCommissionRule)
    .where(
      sql`${tagCommissionRule.id} = (select "chronexa_tag_rule_on"(${d.zohoApplicationId}::uuid, ${d.date}::date))`,
    );
  return { rateAmount: row?.rateAmount ?? null };
}

/** Rates (tags.view and Commissions Read), global default first. */
export async function listRates(
  actor: Actor,
  input: unknown = {},
  registry: Registry = appRegistry,
) {
  authorize(actor, "tags.view", registry);
  assertQueryableFields(actor, MODULE, ["rateAmount"], registry);
  const f = parseInput(listRatesSchema, input ?? {});
  const r = tagCommissionRule;
  const rows = await db
    .select({
      id: r.id,
      zohoApplicationId: r.zohoApplicationId,
      applicationLabel: referenceItem.label,
      /** null: retired from effectiveFrom. */
      rateAmount: r.amount,
      effectiveFrom: r.effectiveFrom,
      /** First date of the next row of the same application, or null. */
      nextFrom: sql<
        string | null
      >`(select min(n.effective_from)::text from tag_commission_rule n
          where n.zoho_application_id is not distinct from ${r.zohoApplicationId}
            and n.voided_at is null and ${r.voidedAt} is null
            and n.effective_from > ${r.effectiveFrom})`,
      voided: sql<boolean>`${r.voidedAt} is not null`,
      voidReason: r.voidReason,
      version: r.version,
      createdAt: r.createdAt,
    })
    .from(r)
    .leftJoin(referenceItem, eq(referenceItem.id, r.zohoApplicationId))
    .where(f.includeVoided ? undefined : isNull(r.voidedAt))
    .orderBy(
      sql`${r.zohoApplicationId} is not null`,
      sql`lower(${referenceItem.label})`,
      desc(r.effectiveFrom),
      desc(r.createdAt),
      desc(r.id),
    )
    .limit(TAG_PAGE_SIZE + 1)
    .offset((f.page - 1) * TAG_PAGE_SIZE);
  return {
    // Void reasons are internal text: Notes Read.
    rows: maskMany(actor, MODULE, rows.slice(0, TAG_PAGE_SIZE), registry),
    page: f.page,
    hasMore: rows.length > TAG_PAGE_SIZE,
  };
}
