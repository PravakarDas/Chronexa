// Project pricing terms (project_pricing, 1:1, optional). Field group
// projects.fields.pricing: reading needs Read, creating or changing needs
// Edit plus projects.update. Pricing is never selected for actors without
// Read, and never searched, sorted, filtered or totalled in this module.
//
// Amounts are exact decimal strings validated against the currency's ISO
// 4217 minor units (no rounding, no floats). A missing amount means "not
// agreed yet", never zero. Model rules (also enforced by the database):
//   fixed, monthly   agreed amount (optional until agreed); no hourly rate
//   hourly           hourly rate (optional until agreed); no agreed amount
//   task_based, free, internal, non_billable   no amounts
// Payments, FX, fees, costs and profit belong to the future Finance module.
import "server-only";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { checkAmount } from "@/lib/currency";
import { writeAudit } from "@/server/core/audit/write";
import type { Actor } from "@/server/core/authz/actor";
import { authorize } from "@/server/core/authz/authorize";
import { conflict, forbidden, validation } from "@/server/core/authz/errors";
import { appRegistry, type Registry } from "@/server/core/registry";
import { auditContext, parseInput } from "@/server/core/service-utils";
import { clearContractRate } from "../finance/contract-rate";
import { PRICING_MODEL_RULES } from "./constants";
import { assertWritable } from "./project-service";
import { lockProjectForChange, rethrowProjectError } from "./repository";
import { type ProjectPricingModel, projectPricing } from "./schema";
import { setPricingSchema } from "./validation";

const PRICING_PROPS = [
  "pricingModel",
  "currencyCode",
  "agreedAmount",
  "hourlyRate",
] as const;

/**
 * Messages of the project_pricing guard added by the Finance migration
 * (0014; a Finance test checks the migration raises both). Once a project
 * has financial records, its pricing changes only through Finance, and the
 * contract currency never changes while records use another currency.
 * Projects without financial records are unaffected (Finance disabled
 * included).
 */
export const PRICING_FINANCE_GUARD_MESSAGES = {
  throughFinance:
    "Pricing of a project with financial records changes only through Finance",
  currency:
    "The contract currency cannot change while financial records use another currency",
} as const;

function rethrowPricingError(e: unknown): never {
  const pg =
    (e as { cause?: { message?: string } })?.cause ??
    (e as { message?: string });
  if (
    Object.values<string | undefined>(PRICING_FINANCE_GUARD_MESSAGES).includes(
      pg?.message,
    )
  ) {
    // Neutral: the actor may have no Finance access, so the refusal does not
    // say that financial records exist.
    throw forbidden(
      "The pricing of this project cannot be changed here. Ask an administrator.",
    );
  }
  rethrowProjectError(e);
}

function fieldError(path: string, message: string): never {
  throw validation(message, { issues: [{ path, message }] });
}

/** Applies the model rules and the currency's decimal places. */
export function validatePricing(input: {
  pricingModel: ProjectPricingModel;
  currencyCode: string;
  agreedAmount: string | null;
  hourlyRate: string | null;
}): { agreedAmount: string | null; hourlyRate: string | null } {
  const rule = PRICING_MODEL_RULES[input.pricingModel];
  let agreedAmount: string | null = null;
  let hourlyRate: string | null = null;
  if (input.agreedAmount !== null) {
    if (rule.amount !== "agreed") {
      fieldError(
        "agreedAmount",
        `${rule.label} pricing takes no agreed amount.`,
      );
    }
    const c = checkAmount(input.agreedAmount, input.currencyCode);
    if (!c.ok) fieldError("agreedAmount", c.message);
    agreedAmount = c.value;
  }
  if (input.hourlyRate !== null) {
    if (rule.amount !== "hourly") {
      fieldError("hourlyRate", `${rule.label} pricing takes no hourly rate.`);
    }
    const c = checkAmount(input.hourlyRate, input.currencyCode);
    if (!c.ok) fieldError("hourlyRate", c.message);
    hourlyRate = c.value;
  }
  return { agreedAmount, hourlyRate };
}

export async function setProjectPricing(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ version: number }> {
  authorize(actor, "projects.update", registry);
  assertWritable(actor, PRICING_PROPS, registry);
  const data = parseInput(setPricingSchema, input);
  const model = data.pricingModel as ProjectPricingModel;
  const amounts = validatePricing({
    pricingModel: model,
    currencyCode: data.currencyCode,
    agreedAmount: data.agreedAmount,
    hourlyRate: data.hourlyRate,
  });
  try {
    return await db.transaction(async (tx) => {
      const { me, target } = await lockProjectForChange(
        tx,
        actor,
        ["projects.update"],
        data.projectId,
        registry,
      );
      assertWritable(me, PRICING_PROPS, registry);
      const [current] = await tx
        .select({
          pricingModel: projectPricing.pricingModel,
          currencyCode: projectPricing.currencyCode,
          agreedAmount: projectPricing.agreedAmount,
          hourlyRate: projectPricing.hourlyRate,
          version: projectPricing.version,
        })
        .from(projectPricing)
        .where(eq(projectPricing.projectId, target.id))
        .for("update");
      if ((current?.version ?? null) !== data.expectedPricingVersion) {
        throw conflict(
          "The pricing was changed by someone else. Reload and try again.",
        );
      }
      const next = {
        pricingModel: model,
        currencyCode: data.currencyCode,
        agreedAmount: amounts.agreedAmount,
        hourlyRate: amounts.hourlyRate,
      };
      const now = new Date();
      let version: number;
      if (!current) {
        version = 1;
        await tx.insert(projectPricing).values({
          projectId: target.id,
          ...next,
          createdBy: me.userId,
          updatedBy: me.userId,
        });
      } else {
        version = current.version + 1;
        await tx
          .update(projectPricing)
          .set({ ...next, version, updatedBy: me.userId, updatedAt: now })
          .where(eq(projectPricing.projectId, target.id));
      }
      // After the pricing write, so the Finance guard still sees it first.
      if (current?.currencyCode !== next.currencyCode) {
        await clearContractRate(tx, me, target.id);
      }
      // Pricing values are top-level properties of the pricing field group,
      // so audit readers without pricing Read never see them.
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "project.pricing_updated",
        entityType: "project",
        entityId: target.id,
        before: current
          ? {
              pricingModel: current.pricingModel,
              currencyCode: current.currencyCode,
              agreedAmount: current.agreedAmount,
              hourlyRate: current.hourlyRate,
            }
          : null,
        after: next,
        context: auditContext(me),
      });
      return { version };
    });
  } catch (e) {
    rethrowPricingError(e);
  }
}
