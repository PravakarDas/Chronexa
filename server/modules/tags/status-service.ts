// Status changes, the commissions they record or reverse, and commission
// corrections.
//
//   Pending → Tagged           records the commission of the tagged date
//   Tagged → Disassociated     reverses it on the disassociation date
//   Tagged → Pending (undo)    reverses it on its own date; also needs
//                              tags.correct_commissions
//   correction                 reverses it and records a linked replacement,
//                              both on the original date
//
// - Commissions are never edited. Every change runs in one transaction under
//   the tag's row lock; the 0015 guards check the result at commit.
// - A repeated request is refused by the expected version, so it can never
//   record a second commission, reversal or audit entry.
// - Dates are company dates that took effect; the history and the ledger
//   keep the recorded time separately.
// - Results contain no amounts and no developers: the actor may not be
//   allowed to read them.
import "server-only";
import { eq, sql } from "drizzle-orm";
import { type DbExecutor, db } from "@/db";
import { companyToday } from "@/lib/company-time";
import type { Actor } from "@/server/core/authz/actor";
import { authorize } from "@/server/core/authz/authorize";
import { conflict, notFound, validation } from "@/server/core/authz/errors";
import { assertWritableFields } from "@/server/core/authz/fields";
import { writeAudit } from "@/server/core/audit/write";
import { appRegistry, type Registry } from "@/server/core/registry";
import { auditContext, parseInput } from "@/server/core/service-utils";
import { negate, splitEqually } from "./calc";
import { TAG_TRANSITIONS } from "./constants";
import { REVIEW_DEVELOPERS_MESSAGE, rethrowTagError } from "./errors";
import {
  type ActiveCommission,
  MODULE,
  TAG_NOT_FOUND,
  type TagRecord,
  activeCommission,
  assertEligibleDevelopers,
  developerIds,
  findTagInScope,
  lockTagForChange,
  replaceDevelopers,
} from "./repository";
import {
  type TagCommissionCause,
  type TagStatus,
  tag,
  tagCommission,
  tagCommissionRule,
  tagCommissionShare,
} from "./schema";
import { changeStatusSchema, correctCommissionSchema } from "./validation";

export const TRANSITION_MESSAGE = "This status change is not allowed.";
export const NO_RATE_MESSAGE =
  "No commission rate applies on the tagged date. Add a rate first (an explicit zero is allowed).";
export const NOTHING_TO_CORRECT_MESSAGE =
  "Nothing would change. Choose other developers or use the current rate.";
export const NOT_TAGGED_MESSAGE =
  "Only the commission of a tagged record can be corrected.";

function fieldError(path: string, message: string): never {
  throw validation(message, { issues: [{ path, message }] });
}

const editCommissions = (actor: Actor, registry: Registry) =>
  assertWritableFields(actor, MODULE, { commissionAmount: true }, registry);

// ---------------------------------------------------------------- ledger

interface Change {
  tx: DbExecutor;
  me: Actor;
  target: TagRecord;
  clientId: string;
}

async function audit(
  { tx, me, target, clientId }: Change,
  action: string,
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown>,
) {
  await writeAudit(tx, {
    actorUserId: me.userId,
    actorType: "employee",
    action,
    entityType: "tag",
    entityId: target.id,
    before,
    after: { projectId: target.projectId, clientId, ...after },
    context: auditContext(me),
  });
}

/**
 * The rate in force on a date, locked FOR SHARE (voiding it waits). Zero is
 * a rate; a missing one refuses.
 */
async function rateOn(
  tx: DbExecutor,
  zohoApplicationId: string,
  date: string,
): Promise<{ id: string; amount: string }> {
  const found = await tx.execute<{ id: string | null }>(
    sql`select "chronexa_tag_rule_on"(${zohoApplicationId}::uuid, ${date}::date) as id`,
  );
  const id = found.rows[0].id;
  if (!id) throw conflict(NO_RATE_MESSAGE);
  const [rule] = await tx
    .select({
      amount: tagCommissionRule.amount,
      voidedAt: tagCommissionRule.voidedAt,
    })
    .from(tagCommissionRule)
    .where(eq(tagCommissionRule.id, id))
    .for("share");
  if (rule.voidedAt || rule.amount === null) {
    throw conflict("The commission rates just changed. Please try again.");
  }
  return { id, amount: rule.amount };
}

async function recordCommission(
  c: Change,
  v: {
    cause: "tagged" | "corrected";
    rule: { id: string; amount: string };
    entryDate: string;
    developers: readonly string[];
    replacesId: string | null;
  },
) {
  const [row] = await c.tx
    .insert(tagCommission)
    .values({
      tagId: c.target.id,
      kind: "commission",
      cause: v.cause,
      ruleId: v.rule.id,
      amount: v.rule.amount,
      entryDate: v.entryDate,
      replacesId: v.replacesId,
      createdBy: c.me.userId,
    })
    .returning({ id: tagCommission.id });
  await c.tx.insert(tagCommissionShare).values(
    splitEqually(v.rule.amount, v.developers).map((s) => ({
      commissionId: row.id,
      ...s,
    })),
  );
}

async function reverseCommission(
  c: Change,
  active: ActiveCommission,
  v: {
    cause: Exclude<TagCommissionCause, "tagged">;
    entryDate: string;
    reason: string;
  },
) {
  const [row] = await c.tx
    .insert(tagCommission)
    .values({
      tagId: c.target.id,
      kind: "reversal",
      cause: v.cause,
      ruleId: active.ruleId,
      amount: negate(active.amount),
      entryDate: v.entryDate,
      reversesId: active.id,
      reason: v.reason,
      createdBy: c.me.userId,
    })
    .returning({ id: tagCommission.id });
  await c.tx.insert(tagCommissionShare).values(
    active.shares.map((s) => ({
      commissionId: row.id,
      userId: s.userId,
      amount: negate(s.amount),
    })),
  );
}

/** A tagged record always has one (checked at every commit). */
async function commissionInForce(tx: DbExecutor, tagId: string) {
  const active = await activeCommission(tx, tagId);
  if (!active) throw new Error("A tagged record has no commission in force.");
  return active;
}

// ---------------------------------------------------------------- status

/** Dates and reason of a status change, checked against the locked tag. */
function statusDetails(
  target: TagRecord,
  to: TagStatus,
  effectiveOn: string | null,
  reason: string | null,
): { statusDate: string; statusReason: string | null } {
  if (to !== "tagged" && to !== "tagged_before" && !reason) {
    fieldError("reason", "A reason is required.");
  }
  const today = companyToday();
  // Back to pending is always recorded as of today.
  if (to === "pending") return { statusDate: today, statusReason: reason };
  if (!effectiveOn) fieldError("effectiveOn", "Enter the date.");
  if (effectiveOn > today) {
    fieldError("effectiveOn", "The date cannot be in the future.");
  }
  if (effectiveOn < target.requestedOn) {
    fieldError("effectiveOn", "The date cannot be before the request date.");
  }
  if (to === "disassociated" && effectiveOn < target.statusDate) {
    fieldError(
      "effectiveOn",
      "The disassociation date cannot be before the tagged date.",
    );
  }
  return { statusDate: effectiveOn, statusReason: reason };
}

/** Changes a tag's status (tags.change_status). */
export async function changeTagStatus(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ tagId: string; status: TagStatus; version: number }> {
  authorize(actor, "tags.change_status", registry);
  const d = parseInput(changeStatusSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const { me, target, clientId } = await lockTagForChange(
        tx,
        actor,
        ["tags.change_status"],
        d,
        registry,
      );
      const from = target.status;
      const to = d.status;
      if (!TAG_TRANSITIONS[from].includes(to)) {
        throw conflict(TRANSITION_MESSAGE);
      }
      if (from === "tagged" && to === "pending") {
        const correct = authorize(me, "tags.correct_commissions", registry);
        editCommissions(me, registry);
        if (!(await findTagInScope(tx, me, correct, target.id, registry))) {
          throw notFound(TAG_NOT_FOUND);
        }
      }
      const details = statusDetails(target, to, d.effectiveOn, d.reason);
      const c: Change = { tx, me, target, clientId };

      // Everything read and locked before the first write.
      const active =
        from === "tagged" ? await commissionInForce(tx, target.id) : null;
      const developers =
        to === "tagged" ? await developerIds(tx, target.id) : [];
      let rule: { id: string; amount: string } | null = null;
      if (to === "tagged") {
        // At least one, even for a zero commission.
        if (developers.length === 0) throw conflict(REVIEW_DEVELOPERS_MESSAGE);
        await assertEligibleDevelopers(tx, target.projectId, developers);
        rule = await rateOn(tx, target.zohoApplicationId, details.statusDate);
      }

      const version = target.version + 1;
      await tx
        .update(tag)
        .set({
          status: to,
          ...details,
          version,
          updatedBy: me.userId,
          updatedAt: new Date(),
        })
        .where(eq(tag.id, target.id));
      await audit(
        c,
        "tag.status_changed",
        { status: from, statusDate: target.statusDate },
        // Reason text never enters the audit log.
        {
          status: to,
          statusDate: details.statusDate,
          reasonGiven: !!details.statusReason,
        },
      );
      if (rule) {
        await recordCommission(c, {
          cause: "tagged",
          rule,
          entryDate: details.statusDate,
          developers,
          replacesId: null,
        });
        await audit(c, "tag.commission_recorded", undefined, {
          commissionAmount: rule.amount,
          commissionRuleId: rule.id,
          entryDate: details.statusDate,
          developerUserIds: developers,
        });
      }
      if (active) {
        const entryDate =
          to === "disassociated" ? details.statusDate : active.entryDate;
        await reverseCommission(c, active, {
          cause: to === "disassociated" ? "disassociated" : "undone",
          entryDate,
          reason: details.statusReason!,
        });
        await audit(c, "tag.commission_reversed", undefined, {
          commissionAmount: negate(active.amount),
          commissionRuleId: active.ruleId,
          entryDate,
        });
      }
      return { tagId: target.id, status: to, version };
    });
  } catch (e) {
    rethrowTagError(e);
  }
}

// ---------------------------------------------------------------- correction

/**
 * Corrects the commission in force (tags.correct_commissions, Commissions
 * and Developers Edit): other developers, or the rate now recorded for the
 * tagged date. Developers who already share this commission may stay after
 * leaving the project or the company; new ones must be eligible now.
 */
export async function correctCommission(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ tagId: string; version: number }> {
  const assertFields = (a: Actor) => {
    editCommissions(a, registry);
    assertWritableFields(a, MODULE, { developerUserIds: true }, registry);
  };
  authorize(actor, "tags.correct_commissions", registry);
  assertFields(actor);
  const d = parseInput(correctCommissionSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const { me, target, clientId } = await lockTagForChange(
        tx,
        actor,
        ["tags.correct_commissions"],
        d,
        registry,
      );
      assertFields(me);
      if (target.status !== "tagged") throw conflict(NOT_TAGGED_MESSAGE);
      const active = await commissionInForce(tx, target.id);
      const before = active.shares.map((s) => s.userId);
      const after = d.developerUserIds;
      const added = after.filter((id) => !before.includes(id));
      await assertEligibleDevelopers(tx, target.projectId, added);
      const rule = d.recalculateRate
        ? await rateOn(tx, target.zohoApplicationId, active.entryDate)
        : { id: active.ruleId, amount: active.amount };
      if (
        added.length === 0 &&
        after.length === before.length &&
        rule.id === active.ruleId
      ) {
        throw conflict(NOTHING_TO_CORRECT_MESSAGE);
      }
      const c: Change = { tx, me, target, clientId };
      const version = target.version + 1;
      await tx
        .update(tag)
        .set({ version, updatedBy: me.userId, updatedAt: new Date() })
        .where(eq(tag.id, target.id));
      await reverseCommission(c, active, {
        cause: "corrected",
        entryDate: active.entryDate,
        reason: d.reason,
      });
      await recordCommission(c, {
        cause: "corrected",
        rule,
        entryDate: active.entryDate,
        developers: after,
        replacesId: active.id,
      });
      await replaceDevelopers(tx, target.id, before, after);
      await audit(
        c,
        "tag.commission_corrected",
        {
          commissionAmount: active.amount,
          commissionRuleId: active.ruleId,
          developerUserIds: before,
        },
        {
          commissionAmount: rule.amount,
          commissionRuleId: rule.id,
          developerUserIds: after,
          entryDate: active.entryDate,
          reasonGiven: true,
        },
      );
      return { tagId: target.id, version };
    });
  } catch (e) {
    rethrowTagError(e);
  }
}
