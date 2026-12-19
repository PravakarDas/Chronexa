// Finance access (FN3/FN5): module disabled, scopes intersected with
// Projects visibility, field groups (revenue, fees, references), no
// inference through warnings or lists, and audit privacy. Synthetic data
// only.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import { appRegistry } from "@/server/core/registry";
import { listAuditEntries } from "@/server/modules/audit/service";
import { actorOf, errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { releaseConnections } from "@/test/locks";
import { setProjectPricing } from "../../projects/pricing-service";
import { FULL } from "../../projects/tests/helpers";
import { blob } from "../../tasks/tests/service-helpers";
import { recordTime } from "../../timesheets/tests/helpers";
import {
  NOT_BILLABLE_MESSAGE,
  PAYMENT_REFUSED_MESSAGE,
  listTransactions,
  getTransaction,
  recordPayment,
} from "../ledger-service";
import { projectFinanceSummary } from "../valuation-service";
import {
  FIN_ALL,
  FIN_FIELDS_EDIT,
  employeeWith,
  enableFinance,
  fieldEdit,
  fieldRead,
  financeAt,
  financeWorld,
  makePaymentMethod,
  makeProject,
  onTeam,
  pay,
  paymentInput,
} from "./helpers";

let ctx: Awaited<ReturnType<typeof setupAccess>>;

beforeEach(async () => {
  await resetDatabase();
  ctx = await setupAccess();
});
afterEach(async () => {
  await releaseConnections();
});

describe("module switch", () => {
  it("is optional, disabled by default and depends on Projects only", () => {
    const m = appRegistry.getModule("finance");
    expect(m).toMatchObject({ defaultEnabled: false, dependsOn: ["projects"] });
    expect(m?.fields?.salary?.sensitivity).toBe("personal");
  });

  it("disabled by default: every Finance service refuses; time tracking still works", async () => {
    const w = await financeWorld();
    await enableFinance(false);
    const boss = await actorOf(w.boss.user.id);
    expect(
      await errorCode(projectFinanceSummary(boss, { projectId: w.projectId })),
    ).toBe("MODULE_DISABLED");
    expect(
      await errorCode(recordPayment(boss, paymentInput(w.projectId))),
    ).toBe("MODULE_DISABLED");
    expect(
      await errorCode(recordTime(boss, w.projectId, { minutes: 30 })),
    ).toBe("OK");
  });

  it("no automatic grants: preset roles hold no Finance permission", async () => {
    await enableFinance();
    const admin = await actorOf(ctx.users.admin.id);
    const manager = await actorOf(ctx.users.manager.id);
    for (const a of [admin, manager]) {
      expect(
        [...a.grants.keys()].filter((k) => k.startsWith("finance.")),
      ).toEqual([]);
    }
  });
});

describe("scopes", () => {
  it("own/assigned: only projects the actor owns or works on; others are NOT_FOUND", async () => {
    const w = await financeWorld();
    await pay(w.boss.actor, w.projectId, { amount: "10" });
    const member = await employeeWith(
      [
        ["projects.view", "assigned"],
        ...financeAt("assigned"),
        ...FIN_FIELDS_EDIT,
      ],
      "Assigned Finance",
    );
    expect(
      await errorCode(
        projectFinanceSummary(member.actor, { projectId: w.projectId }),
      ),
    ).toBe("NOT_FOUND");
    expect((await listTransactions(member.actor, {})).rows).toHaveLength(0);
    await onTeam(w.projectId, member.user.id);
    expect(
      await errorCode(
        projectFinanceSummary(member.actor, { projectId: w.projectId }),
      ),
    ).toBe("OK");
    expect((await listTransactions(member.actor, {})).rows).toHaveLength(1);
  });

  it("Finance All is still limited by Projects visibility", async () => {
    const w = await financeWorld();
    const p = await pay(w.boss.actor, w.projectId, { amount: "10" });
    const outsider = await employeeWith(
      [["projects.view", "own"], ...FIN_ALL, ...FIN_FIELDS_EDIT],
      "Outsider",
    );
    expect(
      await errorCode(
        getTransaction(outsider.actor, { transactionId: p.transactionId }),
      ),
    ).toBe("NOT_FOUND");
    expect(
      await errorCode(recordPayment(outsider.actor, paymentInput(w.projectId))),
    ).toBe("NOT_FOUND");
  });
});

describe("field groups", () => {
  it("without revenue Read: no amounts, no status; without references Read: no notes", async () => {
    const w = await financeWorld();
    await pay(w.boss.actor, w.projectId, {
      amount: "10",
      transactionReference: "SYN-REF",
      notes: "Synthetic note",
    });
    const viewer = await employeeWith(
      [...FULL, ["finance.view", "all"]],
      "Plain Viewer",
    );
    const s = await projectFinanceSummary(viewer.actor, {
      projectId: w.projectId,
    });
    expect(s).not.toHaveProperty("amountDue");
    expect(s).not.toHaveProperty("outstanding");
    expect(s).not.toHaveProperty("contractCurrency");
    expect(s.settlementStatus).toBeNull();
    const row = (await listTransactions(viewer.actor, {})).rows[0];
    expect(row).not.toHaveProperty("amount");
    expect(row).not.toHaveProperty("currencyCode");
    expect(row).not.toHaveProperty("contractCurrency");
    expect(row).not.toHaveProperty("marketplaceFee");
    expect(row).not.toHaveProperty("transactionReference");
    expect(row).not.toHaveProperty("notes");
    expect(blob(row)).not.toContain("SYN-REF");
  });

  it("revenue Read without fees Read: amounts yes, fees no", async () => {
    const w = await financeWorld();
    await pay(w.boss.actor, w.projectId, { amount: "10", processingFee: "1" });
    const v = await employeeWith(
      [...FULL, ["finance.view", "all"], ...fieldRead("revenue")],
      "Revenue Reader",
    );
    const row = (await listTransactions(v.actor, {})).rows[0];
    expect(Number(row.amount)).toBe(10);
    expect(row).not.toHaveProperty("processingFee");
  });

  it("writes need the field groups they touch", async () => {
    const w = await financeWorld();
    const noFees = await employeeWith(
      [...FULL, ...FIN_ALL, ...fieldEdit("revenue")],
      "No Fees",
    );
    expect(
      await errorCode(recordPayment(noFees.actor, paymentInput(w.projectId))),
    ).toBe("FIELD_FORBIDDEN");
    const noRefs = await employeeWith(
      [...FULL, ...FIN_ALL, ...fieldEdit("revenue", "fees")],
      "No Refs",
    );
    expect(
      await errorCode(
        recordPayment(
          noRefs.actor,
          paymentInput(w.projectId, { transactionReference: "X" }),
        ),
      ),
    ).toBe("FIELD_FORBIDDEN");
    expect(
      await errorCode(recordPayment(noRefs.actor, paymentInput(w.projectId))),
    ).toBe("OK");
  });

  it("no overpayment warning for someone who cannot know the amount due", async () => {
    const w = await financeWorld({ agreedAmount: "10" });
    const noPricing = await employeeWith(
      [
        ...FULL.filter(([k]) => k !== "projects.fields.pricing.edit"),
        ...FIN_ALL,
        ...FIN_FIELDS_EDIT,
      ],
      "No Pricing Read",
    );
    const r = await recordPayment(
      noPricing.actor,
      paymentInput(w.projectId, { amount: "50" }),
    );
    expect(r.warnings).not.toContain("overpayment");
    expect(r.transactionId).not.toBeNull();
  });

  it("a refused payment names the pricing models only to someone with pricing Read", async () => {
    const w = await financeWorld({ pricingModel: "internal" });
    const noPricing = await employeeWith(
      [
        ...FULL.filter(([k]) => k !== "projects.fields.pricing.edit"),
        ...FIN_ALL,
        ...FIN_FIELDS_EDIT,
      ],
      "No Pricing Read",
    );
    const input = paymentInput(w.projectId);
    await expect(recordPayment(noPricing.actor, input)).rejects.toMatchObject({
      message: PAYMENT_REFUSED_MESSAGE,
    });
    await expect(recordPayment(w.boss.actor, input)).rejects.toMatchObject({
      message: NOT_BILLABLE_MESSAGE,
    });
  });

  it("duplicate-reference warnings never reveal records outside the actor's scope", async () => {
    const w = await financeWorld({ agreedAmount: "1000" });
    const method = await makePaymentMethod(w.boss.actor);
    const { projectId: other } = await makeProject(w.boss.actor);
    await pay(w.boss.actor, w.projectId, {
      paymentMethodId: method,
      transactionReference: "SHARED-1",
    });
    const member = await employeeWith(
      [
        ["projects.view", "assigned"],
        ["projects.fields.pricing.read", null],
        ...financeAt("assigned"),
        ...FIN_FIELDS_EDIT,
      ],
      "Scoped Member",
    );
    await onTeam(other, member.user.id);
    await setProjectPricing(w.boss.actor, {
      projectId: other,
      expectedPricingVersion: null,
      pricingModel: "fixed",
      currencyCode: "USD",
      agreedAmount: "1000",
      hourlyRate: null,
    });
    const r = await recordPayment(
      member.actor,
      paymentInput(other, {
        paymentMethodId: method,
        transactionReference: "shared-1",
      }),
    );
    expect(r.warnings).toEqual([]);
    expect(r.transactionId).not.toBeNull();
  });
});

describe("audit privacy", () => {
  it("never stores note or reason text; amounts are masked per reader", async () => {
    const w = await financeWorld();
    await pay(w.boss.actor, w.projectId, {
      amount: "10",
      notes: "Synthetic secret note",
    });
    const { rows } = await pool.query(
      "select after from audit_log where entity_type = 'finance_transaction'",
    );
    expect(blob(rows)).not.toContain("Synthetic secret note");

    const auditor = await employeeWith(
      [
        ["audit.view", "all"],
        ["projects.view", "all"],
        ["finance.view", "all"],
      ],
      "Finance Auditor",
    );
    const log = await listAuditEntries(auditor.actor, {
      entityType: "finance_transaction",
    });
    expect(log.rows).toHaveLength(1);
    expect(log.rows[0].after).not.toHaveProperty("amount");
  });

  it("the global audit log hides finance events of projects out of scope", async () => {
    const w = await financeWorld();
    await pay(w.boss.actor, w.projectId, { amount: "10" });
    const auditor = await employeeWith(
      [
        ["audit.view", "all"],
        ["projects.view", "own"],
        ["finance.view", "all"],
      ],
      "Scoped Auditor",
    );
    const log = await listAuditEntries(auditor.actor, {
      entityType: "finance_transaction",
    });
    expect(log.rows).toHaveLength(0);
  });
});
