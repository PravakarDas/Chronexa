// The contract USD rate belongs to one contract currency. Every pricing
// write that changes the currency (Finance's and Projects') calls this in
// its own transaction, whether or not Finance is enabled.
import "server-only";
import { and, eq, isNotNull } from "drizzle-orm";
import type { DbExecutor } from "@/db";
import { writeAudit } from "@/server/core/audit/write";
import type { Actor } from "@/server/core/authz/actor";
import { auditContext } from "@/server/core/service-utils";
import { projectFinance } from "./schema";

/**
 * Clears a saved rate, so the USD valuation is incomplete until a new one is
 * entered. Call it AFTER the project_pricing write: a project_finance row
 * written earlier in the transaction is what lets a change pass the 0014
 * pricing guard, so clearing first would let Projects bypass it. The caller
 * holds the project lock. The audit event is Finance's own: the rate stays
 * masked by the revenue field group and is not told to the caller.
 */
export async function clearContractRate(
  tx: DbExecutor,
  me: Actor,
  projectId: string,
): Promise<void> {
  const [old] = await tx
    .select({
      rate: projectFinance.contractUsdRate,
      version: projectFinance.version,
    })
    .from(projectFinance)
    .where(
      and(
        eq(projectFinance.projectId, projectId),
        isNotNull(projectFinance.contractUsdRate),
      ),
    )
    .for("update");
  if (!old) return;
  await tx
    .update(projectFinance)
    .set({
      contractUsdRate: null,
      version: old.version + 1,
      updatedBy: me.userId,
      updatedAt: new Date(),
    })
    .where(eq(projectFinance.projectId, projectId));
  await writeAudit(tx, {
    actorUserId: me.userId,
    actorType: "employee",
    action: "finance.settings_updated",
    entityType: "project_finance",
    entityId: projectId,
    before: { projectId, contractUsdRate: old.rate },
    after: { projectId, contractUsdRate: null },
    context: auditContext(me),
  });
}
