// Services behind the Finance pages (FN8): which sections and operations
// are offered, pickers and names, balances, task prices, corrections and
// the finance history, each limited to what the viewer may see. Synthetic
// data only.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import { actorOf, errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { releaseConnections } from "@/test/locks";
import { setProjectPricing } from "../../projects/pricing-service";
import { FULL } from "../../projects/tests/helpers";
import {
  archiveProject,
  completeProject,
  insertTask,
} from "../../tasks/tests/helpers";
import { blob, tasksAt } from "../../tasks/tests/service-helpers";
import { listFinanceActivity } from "../activity-service";
import { correctTransaction, getTransaction } from "../ledger-service";
import {
  financeEmployee,
  financeLabels,
  financeSections,
  projectFinanceAccess,
  searchFinanceEmployees,
  searchFinanceProjects,
  searchFinanceTasks,
} from "../options-service";
import { getTaskPrice, setTaskPrice } from "../pricing-service";
import { balanceReport } from "../report-service";
import {
  FIN_ALL,
  FIN_BOSS,
  FIN_FIELDS_EDIT,
  activate,
  employeeWith,
  enableFinance,
  fieldEdit,
  fieldRead,
  financeAt,
  financeWorld,
  makeProject,
  num,
  onTeam,
  pay,
  paymentInput,
} from "./helpers";

beforeEach(async () => {
  await resetDatabase();
  await setupAccess();
});
afterEach(async () => {
  await releaseConnections();
});

const without = (...keys: string[]) =>
  FIN_BOSS.filter(([k]) => !keys.includes(k));

/** Only closed projects can be archived. */
async function archive(projectId: string) {
  await completeProject(pool, projectId);
  await archiveProject(pool, projectId);
}

describe("sections", () => {
  it("each section needs its own permissions; none without finance.view", async () => {
    const w = await financeWorld();
    expect(new Set(Object.values(financeSections(w.boss.actor)))).toEqual(
      new Set([true]),
    );
    const sections = async (grants: typeof FIN_BOSS, name: string) =>
      financeSections((await employeeWith(grants, name)).actor);
    expect(
      await sections([...FULL, ["finance.view", "all"]], "View Only"),
    ).toEqual({
      payments: true,
      reports: false,
      fees: false,
      currencies: false,
      salaries: false,
      costs: false,
      employeeCosts: false,
      balances: false,
    });
    expect(
      await sections(without("finance.fields.salary.edit"), "No Salary"),
    ).toMatchObject({ salaries: false, employeeCosts: false, costs: true });
    expect(
      await sections(without("employees.view"), "No Directory"),
    ).toMatchObject({ salaries: false, employeeCosts: false });
    expect(
      await sections(without("projects.fields.pricing.edit"), "No Pricing"),
    ).toMatchObject({ balances: false, reports: true });
    await enableFinance(false);
    expect(
      new Set(Object.values(financeSections(await actorOf(w.boss.user.id)))),
    ).toEqual(new Set([false]));
  });
});

describe("project operations", () => {
  it("nothing is offered on an archived project, with the reason", async () => {
    const w = await financeWorld();
    expect(await projectFinanceAccess(w.boss.actor, w.projectId)).toEqual({
      readOnlyReason: null,
      recordPayments: true,
      recordRefunds: true,
      manageExemptions: true,
      voidRecords: true,
      correct: { payment: true, refund: true, exemption: true },
      managePricing: true,
      changeContract: true,
      syncCosts: true,
    });
    await archive(w.projectId);
    expect(await projectFinanceAccess(w.boss.actor, w.projectId)).toMatchObject(
      {
        readOnlyReason: expect.stringContaining("archived"),
        recordPayments: false,
        recordRefunds: false,
        manageExemptions: false,
        voidRecords: false,
        correct: { payment: false, refund: false, exemption: false },
        managePricing: false,
        changeContract: false,
        syncCosts: false,
      },
    );
  });

  it("each action counts at its own scope; out of scope is NOT_FOUND", async () => {
    const w = await financeWorld();
    const viewer = await employeeWith(
      [
        ...FULL,
        ["finance.view", "all"],
        ["finance.record_payments", "assigned"],
        ...fieldEdit("revenue", "fees"),
      ],
      "Assigned Recorder",
    );
    expect(
      (await projectFinanceAccess(viewer.actor, w.projectId)).recordPayments,
    ).toBe(false);
    await onTeam(w.projectId, viewer.user.id);
    expect(
      (await projectFinanceAccess(viewer.actor, w.projectId)).recordPayments,
    ).toBe(true);
    const outsider = await employeeWith(
      [["projects.view", "own"], ...FIN_ALL],
      "Outsider",
    );
    expect(
      await errorCode(projectFinanceAccess(outsider.actor, w.projectId)),
    ).toBe("NOT_FOUND");
  });
});

describe("pickers and names", () => {
  it("give only visible projects and tasks; entry leaves out archived projects", async () => {
    const w = await financeWorld();
    const taskId = await insertTask(pool, w.projectId, w.boss.user.id);
    const archived = await makeProject(w.boss.actor);
    await archive(archived.projectId);
    const projects = async (purpose: string) =>
      (await searchFinanceProjects(w.boss.actor, { purpose })).rows.map(
        (r) => r.id,
      );
    expect(await projects("entry")).toEqual([w.projectId]);
    expect((await projects("filter")).sort()).toEqual(
      [w.projectId, archived.projectId].sort(),
    );
    // "%" is text, not a wildcard.
    expect(
      (await searchFinanceProjects(w.boss.actor, { q: "%" })).rows,
    ).toEqual([]);

    const outsider = await employeeWith(
      [["projects.view", "assigned"], ...tasksAt("assigned"), ...FIN_ALL],
      "Outsider",
    );
    expect((await searchFinanceProjects(outsider.actor, {})).rows).toEqual([]);
    expect(
      (await searchFinanceTasks(outsider.actor, { projectId: w.projectId }))
        .rows,
    ).toEqual([]);
    const ids = { projects: [w.projectId], tasks: [taskId] };
    expect(await financeLabels(outsider.actor, ids)).toEqual({
      projects: {},
      tasks: {},
      clients: {},
      items: {},
    });
    const mine = await financeLabels(w.boss.actor, ids);
    expect(Object.keys(mine.projects)).toEqual([w.projectId]);
    expect(Object.keys(mine.tasks)).toEqual([taskId]);
  });

  it("employees need Salary Read and the directory at All", async () => {
    const w = await financeWorld();
    expect(
      (await searchFinanceEmployees(w.boss.actor, { q: w.boss.user.name }))
        .rows,
    ).toEqual([
      { userId: w.boss.user.id, name: w.boss.user.name, active: true },
    ]);
    for (const [key, name] of [
      ["finance.fields.salary.edit", "No Salary"],
      ["employees.view", "No Directory"],
    ]) {
      const { actor } = await employeeWith(without(key), name);
      expect(await errorCode(searchFinanceEmployees(actor, {}))).not.toBe("OK");
      expect(await errorCode(financeEmployee(actor, w.boss.user.id))).not.toBe(
        "OK",
      );
    }
  });
});

describe("balances", () => {
  it("per currency, outstanding apart from overpayments; unknown ones make it partial", async () => {
    const w = await financeWorld({ agreedAmount: "1000" });
    await pay(w.boss.actor, w.projectId, { amount: "400" });
    await activate(w.boss.actor, "EUR");
    const price = async (currencyCode: string, agreedAmount: string) => {
      const p = await makeProject(w.boss.actor);
      await setProjectPricing(w.boss.actor, {
        projectId: p.projectId,
        expectedPricingVersion: null,
        pricingModel: "fixed",
        currencyCode,
        agreedAmount,
        hourlyRate: null,
      });
      return p.projectId;
    };
    const overpaid = await price("USD", "50");
    await pay(w.boss.actor, overpaid, { amount: "80" });
    await price("EUR", "200");
    const report = async () => {
      const r = await balanceReport(w.boss.actor);
      return {
        complete: r.complete,
        rows: r.rows.map((x) => [
          x.contractCurrency,
          num(x.contractValue),
          num(x.amountDue),
          num(x.outstanding),
          num(x.credit),
        ]),
      };
    };
    const rows = [
      ["EUR", 200, 200, 200, 0],
      ["USD", 1050, 1050, 600, 30],
    ];
    expect(await report()).toEqual({ complete: true, rows });
    await makeProject(w.boss.actor); // no pricing: unknown, not zero
    expect(await report()).toEqual({ complete: false, rows });
  });

  it("needs revenue and Projects pricing Read", async () => {
    await financeWorld();
    for (const [key, name] of [
      ["finance.fields.revenue.edit", "No Revenue"],
      ["projects.fields.pricing.edit", "No Pricing"],
    ]) {
      const { actor } = await employeeWith(without(key), name);
      expect(await errorCode(balanceReport(actor))).not.toBe("OK");
    }
  });
});

describe("task price", () => {
  it("is given with its version to a revenue reader who can see the task", async () => {
    const w = await financeWorld({ pricingModel: "task_based" });
    const taskId = await insertTask(pool, w.projectId, w.boss.user.id);
    expect(await getTaskPrice(w.boss.actor, { taskId })).toEqual({
      price: null,
      currencyCode: null,
      version: null,
      contractCurrency: "USD",
      taskBased: true,
    });
    const { version } = await setTaskPrice(w.boss.actor, {
      taskId,
      expectedVersion: null,
      amount: "12.5",
    });
    const p = await getTaskPrice(w.boss.actor, { taskId });
    expect(num(p.price)).toBe(12.5);
    expect(p.version).toBe(version);

    const noPricing = await employeeWith(
      without("projects.fields.pricing.edit"),
      "No Pricing",
    );
    expect(await getTaskPrice(noPricing.actor, { taskId })).toMatchObject({
      contractCurrency: null,
      taskBased: null,
    });
    const hidden = await employeeWith(
      [
        ["projects.view", "all"],
        ...tasksAt("assigned"),
        ...FIN_ALL,
        ...fieldRead("revenue"),
      ],
      "Other Tasks",
    );
    expect(await errorCode(getTaskPrice(hidden.actor, { taskId }))).toBe(
      "NOT_FOUND",
    );
    const noRevenue = await employeeWith(
      without("finance.fields.revenue.edit"),
      "No Revenue",
    );
    expect(await errorCode(getTaskPrice(noRevenue.actor, { taskId }))).not.toBe(
      "OK",
    );
  });
});

describe("corrections and history", () => {
  it("a replacement names the record it corrects", async () => {
    const w = await financeWorld();
    const p = await pay(w.boss.actor, w.projectId, { amount: "100" });
    const c = await correctTransaction(w.boss.actor, {
      transactionId: p.transactionId!,
      expectedVersion: 1,
      reason: "Synthetic typo",
      replacement: paymentInput(w.projectId, { amount: "120" }),
    });
    const get = (id: string) =>
      getTransaction(w.boss.actor, { transactionId: id });
    const replacement = await get(c.transactionId!);
    expect(replacement.replacesId).toBe(p.transactionId);
    expect(replacement.refunds).toEqual([]);
    const original = await get(p.transactionId!);
    expect(original.replacesId).toBeNull();
    expect(original.transaction.replacedById).toBe(c.transactionId);
  });

  it("covers one project only, masks amounts and leaves out hidden tasks", async () => {
    const w = await financeWorld({ pricingModel: "task_based" });
    const taskId = await insertTask(pool, w.projectId, w.boss.user.id);
    await setTaskPrice(w.boss.actor, {
      taskId,
      expectedVersion: null,
      amount: "4321",
    });
    const p = await pay(w.boss.actor, w.projectId, {
      amount: "7654",
      transactionReference: "SYN-HISTORY",
      notes: "Synthetic history note",
    });
    const all = await listFinanceActivity(w.boss.actor, {
      projectId: w.projectId,
    });
    expect(all.rows.map((r) => r.action)).toContain("finance.task_price_set");
    expect(blob(all)).toContain("7654");
    expect(blob(all)).not.toContain("Synthetic history note");

    const one = await listFinanceActivity(w.boss.actor, {
      projectId: w.projectId,
      transactionId: p.transactionId,
    });
    expect(one.total).toBe(1);
    const other = await makeProject(w.boss.actor);
    expect(
      await errorCode(
        listFinanceActivity(w.boss.actor, {
          projectId: other.projectId,
          transactionId: p.transactionId,
        }),
      ),
    ).toBe("NOT_FOUND");

    const viewer = await employeeWith(
      [
        ["projects.view", "all"],
        ["finance.view", "all"],
        ["finance.view_activity", "all"],
      ],
      "Plain Viewer",
    );
    const masked = await listFinanceActivity(viewer.actor, {
      projectId: w.projectId,
    });
    expect(masked.total).toBe(all.total - 1);
    for (const text of ["7654", "4321", "SYN-HISTORY", taskId])
      expect(blob(masked)).not.toContain(text);
  });

  it("needs view_activity at a scope that covers the project", async () => {
    const w = await financeWorld();
    const viewer = await employeeWith(
      [
        ...FULL,
        ...financeAt("assigned").filter(([k]) => k !== "finance.view"),
        ["finance.view", "all"],
        ...FIN_FIELDS_EDIT,
      ],
      "Assigned History",
    );
    expect(
      await errorCode(
        listFinanceActivity(viewer.actor, { projectId: w.projectId }),
      ),
    ).toBe("NOT_FOUND");
    const none = await employeeWith(
      [...FULL, ["finance.view", "all"]],
      "No History",
    );
    expect(
      await errorCode(
        listFinanceActivity(none.actor, { projectId: w.projectId }),
      ),
    ).toBe("FORBIDDEN");
  });
});
