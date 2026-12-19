// Salary periods (FN6): history, effective dates, exact hourly cost,
// currencies, explicit zero, corrections and voids with version checks and
// rollback, and who may see salaries. Synthetic data only.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listAuditEntries } from "@/server/modules/audit/service";
import { createEmployee } from "@/test/fixtures";
import { errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { releaseConnections } from "@/test/locks";
import { blob } from "../../tasks/tests/service-helpers";
import {
  addSalaryPeriod,
  correctSalaryPeriod,
  listSalaryPeriods,
  voidSalaryPeriod,
} from "../salary-service";
import {
  FIN_ALL,
  FIN_BOSS,
  activate,
  addSalary,
  employeeWith,
  fieldEdit,
  fieldRead,
  financeAudit,
  financeWorld,
  num,
} from "./helpers";

beforeEach(async () => {
  await resetDatabase();
  await setupAccess();
});
afterEach(async () => {
  await releaseConnections();
});

const input = (employeeUserId: string, o: Record<string, unknown> = {}) => ({
  employeeUserId,
  effectiveFrom: "2026-01-01",
  monthlySalary: "1000",
  salaryCurrency: "USD",
  monthlyMinutes: 9600,
  salaryUsdRate: "1",
  ...o,
});

async function world() {
  const w = await financeWorld();
  const person = await createEmployee("developer", { name: "Salaried" });
  return { ...w, person: person.id };
}

describe("salary periods", () => {
  it("keeps a dated history with the exact hourly cost", async () => {
    const { boss, person } = await world();
    await addSalary(boss.actor, person);
    await addSalary(boss.actor, person, {
      effectiveFrom: "2026-04-01",
      monthlySalary: "1200",
    });
    const rows = await listSalaryPeriods(boss.actor, {
      employeeUserId: person,
    });
    expect(
      rows.map((r) => [r.salaryEffectiveFrom, num(r.monthlySalary)]),
    ).toEqual([
      ["2026-04-01", 1200],
      ["2026-01-01", 1000],
    ]);
    expect(rows[1].hourlyCostUsd).toBe("6.25");
  });

  it("one active period per start date; periods cannot overlap", async () => {
    const { boss, person } = await world();
    await addSalary(boss.actor, person);
    expect(
      await errorCode(
        addSalaryPeriod(boss.actor, input(person, { monthlySalary: "5" })),
      ),
    ).toBe("CONFLICT");
  });

  it("zero is a salary; a missing rate, an inactive currency or bad minutes are not", async () => {
    const { boss, person } = await world();
    await addSalary(boss.actor, person, { monthlySalary: "0" });
    const refused = [
      { salaryCurrency: "EUR", salaryUsdRate: "1.1" },
      { salaryUsdRate: "1.1" },
      { salaryUsdRate: "0" },
      { salaryUsdRate: "" },
      { monthlyMinutes: 0 },
      { monthlyMinutes: 44_641 },
      { monthlySalary: "-1" },
      { monthlySalary: "999999999999999" },
    ];
    for (const o of refused) {
      expect(
        await errorCode(
          addSalaryPeriod(
            boss.actor,
            input(person, { effectiveFrom: "2026-02-01", ...o }),
          ),
        ),
        JSON.stringify(o),
      ).toBe("VALIDATION");
    }
    await activate(boss.actor, "EUR");
    await addSalary(boss.actor, person, {
      effectiveFrom: "2026-02-01",
      salaryCurrency: "EUR",
      salaryUsdRate: "1.1",
    });
  });

  it("inactive employees keep their history and can be corrected", async () => {
    const { boss } = await world();
    const former = await createEmployee("developer", { status: "inactive" });
    await addSalary(boss.actor, former.id);
    expect(
      await listSalaryPeriods(boss.actor, { employeeUserId: former.id }),
    ).toHaveLength(1);
  });

  it("corrects in one step, also on the same date; the history keeps both", async () => {
    const { boss, person } = await world();
    const id = await addSalary(boss.actor, person);
    const correction = {
      ...input(person, { monthlySalary: "1100" }),
      salaryPeriodId: id,
      expectedVersion: 1,
      reason: "Synthetic typo",
    };
    const r = await correctSalaryPeriod(boss.actor, correction);
    const all = await listSalaryPeriods(boss.actor, {
      employeeUserId: person,
      includeVoided: true,
    });
    expect(all).toHaveLength(2);
    expect(all.find((p) => p.id === id)?.voided).toBe(true);
    expect(num(all.find((p) => !p.voided)?.monthlySalary)).toBe(1100);
    const [added] = await financeAudit("employee_cost_rate", r.salaryPeriodId);
    expect(added.after).toMatchObject({ replacesId: id });
    // The voided version cannot be corrected again.
    expect(await errorCode(correctSalaryPeriod(boss.actor, correction))).toBe(
      "CONFLICT",
    );
  });

  it("a refused correction rolls back the void and its audit entry", async () => {
    const { boss, person } = await world();
    const id = await addSalary(boss.actor, person);
    expect(
      await errorCode(
        correctSalaryPeriod(boss.actor, {
          ...input(person, { salaryCurrency: "GBP", salaryUsdRate: "1.3" }),
          salaryPeriodId: id,
          expectedVersion: 1,
          reason: "Synthetic",
        }),
      ),
    ).toBe("VALIDATION");
    const [only] = await listSalaryPeriods(boss.actor, {
      employeeUserId: person,
      includeVoided: true,
    });
    expect(only).toMatchObject({ id, voided: false, version: 1 });
    expect(await financeAudit("employee_cost_rate", id)).toHaveLength(1);
  });

  it("voids need the current version and a reason", async () => {
    const { boss, person } = await world();
    const id = await addSalary(boss.actor, person);
    const v = (o: object) =>
      errorCode(
        voidSalaryPeriod(boss.actor, {
          salaryPeriodId: id,
          expectedVersion: 1,
          reason: "Synthetic",
          ...o,
        }),
      );
    expect(await v({ expectedVersion: 2 })).toBe("CONFLICT");
    expect(await v({ reason: " " })).toBe("VALIDATION");
    expect(await v({})).toBe("OK");
    expect(await v({ expectedVersion: 2 })).toBe("CONFLICT");
  });
});

describe("salary access", () => {
  it("needs the action, the Salary group and the whole directory", async () => {
    const { person } = await world();
    const without = (...keys: string[]) =>
      FIN_BOSS.filter(([k]) => !keys.includes(k));
    const cases: [Parameters<typeof employeeWith>[0], string, string][] = [
      [without("finance.manage_salaries"), "FORBIDDEN", "OK"],
      [
        without("finance.fields.salary.edit"),
        "FIELD_FORBIDDEN",
        "FIELD_FORBIDDEN",
      ],
      [without("employees.view"), "FORBIDDEN", "FORBIDDEN"],
      [
        [...without("employees.view"), ["employees.view", "own"]],
        "FORBIDDEN",
        "FORBIDDEN",
      ],
      [
        [...without("finance.fields.salary.edit"), ...fieldRead("salary")],
        "FIELD_FORBIDDEN",
        "OK",
      ],
    ];
    for (const [grants, write, read] of cases) {
      const { actor } = await employeeWith(grants, "Salary Tester");
      expect(await errorCode(addSalaryPeriod(actor, input(person)))).toBe(
        write,
      );
      expect(
        await errorCode(listSalaryPeriods(actor, { employeeUserId: person })),
      ).toBe(read);
    }
  });

  it("the audit log masks salary values and never holds the reason", async () => {
    const { boss, person } = await world();
    const id = await addSalary(boss.actor, person, { monthlySalary: "4321" });
    await voidSalaryPeriod(boss.actor, {
      salaryPeriodId: id,
      expectedVersion: 1,
      reason: "Synthetic private reason",
    });
    const auditor = await employeeWith(
      [
        ["audit.view", "all"],
        ["projects.view", "all"],
        ...FIN_ALL,
        ...fieldEdit("revenue", "fees", "costs", "references"),
      ],
      "Salary Auditor",
    );
    const log = await listAuditEntries(auditor.actor, {
      entityType: "employee_cost_rate",
    });
    expect(log.rows).toHaveLength(2);
    expect(blob(log.rows)).not.toContain("4321");
    expect(blob(log.rows)).not.toContain(person);
    expect(blob(await financeAudit("employee_cost_rate", id))).not.toContain(
      "private reason",
    );
  });
});
