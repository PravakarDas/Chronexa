// Cost snapshots (FN6): synchronisation after every kind of time entry
// change, historical preservation, unknown and zero costs, explicit
// recalculation, access, idempotency and races. Synthetic data only.
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import { actorOf, errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import {
  backendBlockedBy,
  openConnection,
  releaseConnections,
} from "@/test/locks";
import { archiveProject, completeProject } from "../../tasks/tests/helpers";
import {
  moveEntry,
  updateEntry,
  voidEntry,
} from "../../timesheets/entry-service";
import { recalculateCosts, syncCosts } from "../cost-service";
import { correctSalaryPeriod } from "../salary-service";
import {
  FIN_BOSS,
  type FinanceWorld,
  activate,
  addSalary,
  costRows,
  employeeWith,
  enableFinance,
  financeAt,
  financeAudit,
  financeWorld,
  makeProject,
  onTeam,
  timeOf,
  worker,
} from "./helpers";

beforeEach(async () => {
  await resetDatabase();
  await setupAccess();
});
afterEach(async () => {
  await releaseConnections();
});

const sync = (w: FinanceWorld, actor = w.boss.actor) =>
  syncCosts(actor, { projectId: w.projectId });

const recalculate = (w: FinanceWorld, o: Record<string, unknown> = {}) =>
  recalculateCosts(w.boss.actor, {
    from: "2026-03-01",
    to: "2026-03-31",
    reason: "Synthetic correction",
    ...o,
  });

const edit = (w: FinanceWorld, entryId: string, o: object, version = 1) =>
  updateEntry(w.boss.actor, {
    entryId,
    expectedVersion: version,
    confirmDuplicate: true,
    ...o,
  });

/** Finance, a worker with a salary from 2026-01-01. */
async function costWorld() {
  const w = await financeWorld();
  const dev = await worker(w);
  const rate = await addSalary(w.boss.actor, dev);
  return { ...w, dev, rate };
}

const recalculations = async () =>
  (
    await pool.query<{ n: number }>(
      "select count(*)::int n from finance_cost_recalculation",
    )
  ).rows[0].n;

describe("synchronisation", () => {
  it("costs the actual duration at the period of the work date, whatever is billable", async () => {
    const w = await costWorld();
    const next = await addSalary(w.boss.actor, w.dev, {
      effectiveFrom: "2026-03-10",
      monthlySalary: "2000",
    });
    const a = await timeOf(w, w.dev, { minutes: 90, billable: 0 });
    const b = await timeOf(w, w.dev, { minutes: 90, workDate: "2026-03-10" });
    expect(await sync(w)).toEqual({
      added: 2,
      unknown: 0,
      complete: true,
      skippedArchived: false,
      nextAfter: null,
    });
    expect(await costRows(a)).toMatchObject([
      { cost: 9.375, cost_rate_id: w.rate, entry_version: 1 },
    ]);
    expect(await costRows(b)).toMatchObject([
      { cost: 18.75, cost_rate_id: next },
    ]);
  });

  it("converts at the period's own USD rate, kept to 10 decimals", async () => {
    const w = await financeWorld();
    const dev = await worker(w);
    await activate(w.boss.actor, "BDT");
    await addSalary(w.boss.actor, dev, {
      monthlySalary: "50000",
      salaryCurrency: "BDT",
      salaryUsdRate: "0.0083",
    });
    const id = await timeOf(w, dev, { minutes: 1 });
    await sync(w);
    const { rows } = await pool.query(
      "select cost_usd from time_entry_cost where time_entry_id = $1",
      [id],
    );
    expect(rows[0].cost_usd).toBe("0.0432291667");
  });

  it("writes one audit summary per run that added something: counts, no values", async () => {
    const w = await costWorld();
    await timeOf(w, w.dev, { minutes: 60 });
    await timeOf(w, w.dev, { minutes: 90, workDate: "2026-03-03" });
    await sync(w);
    await sync(w); // adds nothing: no event
    const { rows } = await pool.query(
      "select before, after from audit_log where action = 'finance.costs_synchronised'",
    );
    expect(rows).toEqual([
      {
        before: null,
        after: {
          projectId: w.projectId,
          fromDate: null,
          toDate: null,
          snapshotsAdded: 2,
          snapshotsUnknown: 0,
        },
      },
    ]);
  });

  it("leaves projects that are archived, or whose client is, as they are and reports them", async () => {
    const w = await costWorld();
    const open = await makeProject(w.boss.actor);
    await onTeam(open.projectId, w.dev);
    const openEntry = await timeOf({ ...w, projectId: open.projectId }, w.dev);
    const entry = await timeOf(w, w.dev);
    const range = { from: "2026-03-01", to: "2026-03-31" };
    const skipped = { added: 0, unknown: 0, skippedArchived: true };

    await completeProject(pool, w.projectId);
    await archiveProject(pool, w.projectId);
    expect(await sync(w)).toMatchObject(skipped);
    // A range still costs the other projects.
    expect(await syncCosts(w.boss.actor, range)).toMatchObject({
      added: 1,
      skippedArchived: true,
    });
    expect(await costRows(openEntry)).toHaveLength(1);

    // Archived client, the project itself not archived.
    await timeOf({ ...w, projectId: open.projectId }, w.dev, {
      workDate: "2026-03-03",
    });
    await completeProject(pool, open.projectId);
    await pool.query(
      "update client set status = 'inactive', deactivated_at = now(), archived_at = now() where id = $1",
      [open.clientId],
    );
    expect(
      await syncCosts(w.boss.actor, { projectId: open.projectId }),
    ).toMatchObject(skipped);
    expect(await costRows(entry)).toHaveLength(0);
    const { rows } = await pool.query(
      "select count(*)::int n from audit_log where action = 'finance.costs_synchronised'",
    );
    expect(rows[0].n).toBe(1);
  });

  it("is repeatable: a second run adds nothing", async () => {
    const w = await costWorld();
    const id = await timeOf(w, w.dev);
    await sync(w);
    expect((await sync(w)).added).toBe(0);
    expect(await costRows(id)).toHaveLength(1);
  });

  it("no salary period: unknown, never zero; an explicit zero salary costs 0", async () => {
    const w = await financeWorld();
    const [none, zero] = [await worker(w, "None"), await worker(w, "Zero")];
    await addSalary(w.boss.actor, zero, { monthlySalary: "0" });
    const a = await timeOf(w, none);
    const b = await timeOf(w, zero);
    expect(await sync(w)).toMatchObject({ added: 2, unknown: 1 });
    expect(await costRows(a)).toMatchObject([
      { cost: null, cost_rate_id: null },
    ]);
    expect(await costRows(b)).toMatchObject([{ cost: 0 }]);
  });

  it("recorded costs never change with later salaries", async () => {
    const w = await costWorld();
    const id = await timeOf(w, w.dev);
    await sync(w);
    await addSalary(w.boss.actor, w.dev, {
      effectiveFrom: "2026-03-01",
      monthlySalary: "5000",
    });
    await sync(w);
    expect(await costRows(id)).toMatchObject([
      { cost: 6.25, superseded: false },
    ]);
    // A new version with the same work date keeps its basis.
    await edit(w, id, { duration: 120 });
    await sync(w);
    expect((await costRows(id))[1]).toMatchObject({
      entry_version: 2,
      cost: 12.5,
      cost_rate_id: w.rate,
    });
  });

  it("another work date takes the period in force on that date", async () => {
    const w = await costWorld();
    const id = await timeOf(w, w.dev);
    await sync(w);
    const next = await addSalary(w.boss.actor, w.dev, {
      effectiveFrom: "2026-03-05",
      monthlySalary: "2000",
    });
    await edit(w, id, { workDate: "2026-03-06" });
    await sync(w);
    expect((await costRows(id))[1]).toMatchObject({ cost_rate_id: next });
  });

  it("a voided salary period is never used again", async () => {
    const w = await costWorld();
    const id = await timeOf(w, w.dev);
    await sync(w);
    const { salaryPeriodId } = await correctSalaryPeriod(w.boss.actor, {
      salaryPeriodId: w.rate,
      expectedVersion: 1,
      reason: "Synthetic",
      effectiveFrom: "2026-01-01",
      monthlySalary: "2000",
      salaryCurrency: "USD",
      monthlyMinutes: 9600,
      salaryUsdRate: "1",
    });
    await edit(w, id, { duration: 61 });
    await sync(w);
    const rows = await costRows(id);
    expect(rows[0]).toMatchObject({ cost_rate_id: w.rate, cost: 6.25 });
    expect(rows[1]).toMatchObject({ cost_rate_id: salaryPeriodId });
  });

  it("skips voided entries; a move keeps the basis, also through unsynchronised moves", async () => {
    const w = await costWorld();
    const gone = await timeOf(w, w.dev, { minutes: 30 });
    await voidEntry(w.boss.actor, {
      entryId: gone,
      expectedVersion: 1,
      reason: "Synthetic",
    });
    const first = await timeOf(w, w.dev);
    await sync(w);
    expect(await costRows(gone)).toEqual([]);
    await addSalary(w.boss.actor, w.dev, {
      effectiveFrom: "2026-03-01",
      monthlySalary: "5000",
    });
    let id = first;
    for (let i = 0; i < 2; i += 1) {
      const { projectId } = await makeProject(w.boss.actor);
      await onTeam(projectId, w.dev);
      id = (
        await moveEntry(w.boss.actor, {
          entryId: id,
          expectedVersion: 1,
          requestId: randomUUID(),
          targetProjectId: projectId,
          targetTaskId: null,
          reason: "Synthetic move",
          confirmDuplicate: true,
        })
      ).entryId!;
    }
    expect(
      await syncCosts(w.boss.actor, { from: "2026-03-01", to: "2026-03-31" }),
    ).toMatchObject({ added: 1 });
    expect(await costRows(id)).toMatchObject([
      { cost: 6.25, cost_rate_id: w.rate },
    ]);
  });

  it("time recorded while Finance was disabled is costed by the next run", async () => {
    const w = await costWorld();
    await enableFinance(false);
    const off = await actorOf(w.boss.user.id);
    const id = await timeOf({ ...w, boss: { actor: off } }, w.dev);
    expect(await errorCode(sync(w, off))).toBe("MODULE_DISABLED");
    expect(await costRows(id)).toEqual([]);
    await enableFinance();
    const on = await actorOf(w.boss.user.id);
    expect((await sync(w, on)).added).toBe(1);
  });
});

describe("recalculation", () => {
  it("re-costs the range with a reason; the earlier snapshot stays, superseded", async () => {
    const w = await costWorld();
    const id = await timeOf(w, w.dev);
    const outside = await timeOf(w, w.dev, { workDate: "2026-04-01" });
    await sync(w);
    const next = await addSalary(w.boss.actor, w.dev, {
      effectiveFrom: "2026-02-01",
      monthlySalary: "2000",
    });
    const r = await recalculate(w);
    expect(r).toMatchObject({ changed: 1, complete: true });
    expect(await costRows(id)).toMatchObject([
      { cost: 6.25, superseded: true, recalculation_id: null },
      {
        cost: 12.5,
        superseded: false,
        cost_rate_id: next,
        recalculation_id: r.recalculationId,
      },
    ]);
    expect(await costRows(outside)).toMatchObject([{ superseded: false }]);
    const [log] = await financeAudit(
      "finance_cost_recalculation",
      r.recalculationId!,
    );
    expect(JSON.stringify(log)).not.toContain("Synthetic correction");

    // Nothing differs any more: a repeated request writes nothing.
    expect(await recalculate(w)).toMatchObject({
      recalculationId: null,
      changed: 0,
    });
    expect(await recalculations()).toBe(1);
  });

  it("fills unknown costs once the salary exists; one employee only when asked", async () => {
    const w = await financeWorld();
    const [one, two] = [await worker(w, "One"), await worker(w, "Two")];
    const a = await timeOf(w, one);
    const b = await timeOf(w, two);
    await sync(w);
    await addSalary(w.boss.actor, one);
    await addSalary(w.boss.actor, two);
    await recalculate(w, { employeeUserId: one });
    expect((await costRows(a))[1]).toMatchObject({ cost: 6.25 });
    expect(await costRows(b)).toHaveLength(1);
  });

  it("archived projects are left as they are and reported", async () => {
    const w = await costWorld();
    const id = await timeOf(w, w.dev);
    await sync(w);
    await completeProject(pool, w.projectId);
    await archiveProject(pool, w.projectId);
    await addSalary(w.boss.actor, w.dev, { effectiveFrom: "2026-02-01" });
    expect(await recalculate(w)).toMatchObject({
      recalculationId: null,
      changed: 0,
      skippedArchived: true,
    });
    expect(await costRows(id)).toHaveLength(1);
  });

  it("needs a reason and at most 366 days", async () => {
    const w = await costWorld();
    for (const o of [
      { reason: " " },
      { to: "2026-02-01" },
      { from: "2025-01-01", to: "2026-03-31" },
    ]) {
      expect(await errorCode(recalculate(w, o))).toBe("VALIDATION");
    }
  });
});

describe("access", () => {
  it("needs the action, Costs Edit and Timesheets reports at All, not billing Read", async () => {
    const w = await costWorld();
    await timeOf(w, w.dev);
    const run = async (...without: string[]) => {
      const { actor } = await employeeWith(
        FIN_BOSS.filter(([k]) => !without.includes(k)),
        "Cost Tester",
      );
      return errorCode(sync(w, actor));
    };
    expect(await run("finance.recalculate_costs")).toBe("FORBIDDEN");
    expect(await run("finance.fields.costs.edit")).toBe("FIELD_FORBIDDEN");
    expect(await run("timesheets.view_reports")).toBe("FORBIDDEN");
    expect(await run("timesheets.fields.billing.edit")).toBe("OK");
  });

  it("stays inside the finance scope; choosing an employee needs Salary Read", async () => {
    const w = await costWorld();
    const id = await timeOf(w, w.dev);
    const { actor } = await employeeWith(
      [
        ...FIN_BOSS.filter(
          ([k]) =>
            k !== "finance.fields.salary.edit" &&
            !financeAt("all").some(([f]) => f === k),
        ),
        ...financeAt("own"),
      ],
      "Own Finance",
    );
    expect(await sync(w, actor)).toMatchObject({ added: 0, complete: false });
    expect(await costRows(id)).toEqual([]);
    expect(
      await errorCode(
        recalculateCosts(actor, {
          from: "2026-03-01",
          to: "2026-03-31",
          reason: "x",
          employeeUserId: w.dev,
        }),
      ),
    ).toBe("FIELD_FORBIDDEN");
  });
});

describe("races", () => {
  it("parallel synchronisations leave one snapshot per entry", async () => {
    const w = await costWorld();
    const id = await timeOf(w, w.dev);
    const r = await Promise.all([sync(w), sync(w)]);
    expect(r[0].added + r[1].added).toBe(1);
    expect(await costRows(id)).toHaveLength(1);
  });

  it("parallel recalculations change the costs once", async () => {
    const w = await costWorld();
    const id = await timeOf(w, w.dev);
    await sync(w);
    await addSalary(w.boss.actor, w.dev, { effectiveFrom: "2026-02-01" });
    const r = await Promise.all([recalculate(w), recalculate(w)]);
    expect(r.map((x) => x.changed).sort()).toEqual([0, 1]);
    expect(await recalculations()).toBe(1);
    expect((await costRows(id)).filter((c) => !c.superseded)).toHaveLength(1);
  });

  it("waits for a salary change and uses it whole", async () => {
    const w = await costWorld();
    const id = await timeOf(w, w.dev);
    const { client, pid } = await openConnection();
    await client.query("BEGIN");
    await client.query(
      "select 1 from employee where user_id = $1 for no key update",
      [w.dev],
    );
    const running = sync(w);
    await backendBlockedBy(pid);
    await client.query(
      "update employee_cost_rate set voided_at = now(), void_reason = 'x', version = 2 where id = $1",
      [w.rate],
    );
    const { rows } = await client.query<{ id: string }>(
      `insert into employee_cost_rate (user_id, effective_from, monthly_salary, salary_currency, monthly_minutes, usd_rate)
       values ($1, '2026-01-01', 2000, 'USD', 9600, 1) returning id`,
      [w.dev],
    );
    await client.query("COMMIT");
    await running;
    expect(await costRows(id)).toMatchObject([
      { cost: 12.5, cost_rate_id: rows[0].id },
    ]);
  });

  it("waits for a time entry change and costs the new version", async () => {
    const w = await costWorld();
    const id = await timeOf(w, w.dev);
    const { client, pid } = await openConnection();
    await client.query("BEGIN");
    await client.query(
      `update time_entry set entered_minutes = 120, duration_minutes = 120, billable_minutes = 120,
         version = version + 1 where id = $1`,
      [id],
    );
    const running = sync(w);
    await backendBlockedBy(pid);
    await client.query("COMMIT");
    await running;
    expect(await costRows(id)).toMatchObject([
      { entry_version: 2, duration_minutes: 120, cost: 12.5 },
    ]);
  });
});
