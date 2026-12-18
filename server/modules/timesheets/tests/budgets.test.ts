// Planned hours and the project billing default (TS5): permissions per
// field group, optimistic versions, unset vs 0, visibility of projects and
// tasks, archived projects, audit. Synthetic data only.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import {
  getBillingDefault,
  getPlannedHours,
  setBillingDefault,
  setPlannedHours,
} from "@/server/modules/timesheets/budget-service";
import { errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { releaseConnections } from "@/test/locks";
import {
  archiveProject,
  completeProject,
  insertTask,
} from "../../tasks/tests/helpers";
import { auditWithAction } from "../../tasks/tests/service-helpers";
import {
  BILLING_READ,
  CLIENT_HOURS_EDIT,
  ESTIMATES_EDIT,
  ESTIMATES_READ,
  makeProject,
  teamMember,
  timeWorld,
} from "./helpers";

let w: Awaited<ReturnType<typeof timeWorld>>;

beforeEach(async () => {
  await resetDatabase();
  await setupAccess();
  w = await timeWorld();
});

afterEach(async () => {
  await releaseConnections();
});

const PLANNER_BASE = [
  ["projects.view", "assigned"],
  ["tasks.view", "assigned"],
  ["timesheets.view", "own"],
  ["timesheets.plan_hours", null],
] as const;

describe("planned hours", () => {
  it("creates, updates and clears values with versions; 0 is a value, null is unset", async () => {
    const first = await setPlannedHours(w.boss.actor, {
      projectId: w.projectId,
      expectedVersion: null,
      proposedMinutes: "10:00",
      estimatedMinutes: 0,
    });
    expect(first.version).toBe(1);
    expect(
      await getPlannedHours(w.boss.actor, { projectId: w.projectId }),
    ).toMatchObject({
      version: 1,
      proposedMinutes: 600,
      approvedMinutes: null,
      estimatedMinutes: 0,
    });
    expect(
      await errorCode(
        setPlannedHours(w.boss.actor, {
          projectId: w.projectId,
          expectedVersion: null,
          approvedMinutes: 60,
        }),
      ),
    ).toBe("CONFLICT");
    await setPlannedHours(w.boss.actor, {
      projectId: w.projectId,
      expectedVersion: 1,
      proposedMinutes: null,
      approvedMinutes: "1.5",
    });
    expect(
      await getPlannedHours(w.boss.actor, { projectId: w.projectId }),
    ).toMatchObject({
      version: 2,
      proposedMinutes: null,
      approvedMinutes: 90,
      estimatedMinutes: 0,
    });
    const audit = await auditWithAction("time_budget.updated");
    expect(audit[0].before).toEqual({
      projectId: w.projectId,
      taskId: null,
      proposedMinutes: 600,
      approvedMinutes: null,
    });
    expect(audit[0].after).toEqual({
      projectId: w.projectId,
      taskId: null,
      proposedMinutes: null,
      approvedMinutes: 90,
    });
  });

  it("each value needs Edit on its own field group", async () => {
    const estimator = await teamMember(
      w.projectId,
      [...PLANNER_BASE, ...ESTIMATES_EDIT],
      "Estimator",
    );
    expect(
      await errorCode(
        setPlannedHours(estimator.actor, {
          projectId: w.projectId,
          expectedVersion: null,
          proposedMinutes: 60,
        }),
      ),
    ).toBe("FIELD_FORBIDDEN");
    await setPlannedHours(estimator.actor, {
      projectId: w.projectId,
      expectedVersion: null,
      estimatedMinutes: 120,
    });
    const seen = await getPlannedHours(estimator.actor, {
      projectId: w.projectId,
    });
    expect(seen).toMatchObject({ estimatedMinutes: 120 });
    expect(seen).not.toHaveProperty("proposedMinutes");
    expect(seen).not.toHaveProperty("approvedMinutes");
    expect(seen.allowed.edit).toEqual(["estimatedMinutes"]);

    const noPlan = await teamMember(
      w.projectId,
      [
        ["projects.view", "assigned"],
        ["timesheets.view", "own"],
        ...CLIENT_HOURS_EDIT,
      ],
      "No Plan",
    );
    expect(
      await errorCode(
        setPlannedHours(noPlan.actor, {
          projectId: w.projectId,
          expectedVersion: 1,
          proposedMinutes: 60,
        }),
      ),
    ).not.toBe("OK");
  });

  it("task values need the task visible and in the project", async () => {
    const t = await insertTask(pool, w.projectId, w.boss.user.id);
    await setPlannedHours(w.boss.actor, {
      projectId: w.projectId,
      taskId: t,
      expectedVersion: null,
      estimatedMinutes: 30,
    });
    const { projectId: p2 } = await makeProject(w.boss.actor);
    expect(
      await errorCode(
        setPlannedHours(w.boss.actor, {
          projectId: p2,
          taskId: t,
          expectedVersion: null,
          estimatedMinutes: 30,
        }),
      ),
    ).toBe("NOT_FOUND");
    // A reader without tasks.view cannot read task values.
    const reader = await teamMember(
      w.projectId,
      [
        ["projects.view", "assigned"],
        ["timesheets.view", "own"],
        ...ESTIMATES_READ,
      ],
      "Reader",
    );
    expect(
      await errorCode(
        getPlannedHours(reader.actor, { projectId: w.projectId, taskId: t }),
      ),
    ).toBe("NOT_FOUND");
  });

  it("refuses values out of range and inexact decimals", async () => {
    for (const v of [-1, 6_000_001, "0.01", "abc"]) {
      expect(
        await errorCode(
          setPlannedHours(w.boss.actor, {
            projectId: w.projectId,
            expectedVersion: null,
            estimatedMinutes: v,
          }),
        ),
      ).toBe("VALIDATION");
    }
  });

  it("archived projects are read-only", async () => {
    // Only a completed or cancelled project can be archived (Projects rule).
    await completeProject(pool, w.projectId);
    await archiveProject(pool, w.projectId);
    expect(
      await errorCode(
        setPlannedHours(w.boss.actor, {
          projectId: w.projectId,
          expectedVersion: null,
          estimatedMinutes: 60,
        }),
      ),
    ).toBe("CONFLICT");
    expect(
      (await getPlannedHours(w.boss.actor, { projectId: w.projectId })).allowed
        .edit,
    ).toEqual([]);
  });
});

describe("billing default", () => {
  it("needs plan_hours and billing Edit to change, billing Read to see", async () => {
    expect(await getBillingDefault(w.boss.actor, w.projectId)).toMatchObject({
      version: null,
      billableByDefault: true,
      allowed: { edit: true },
    });
    await setBillingDefault(w.boss.actor, {
      projectId: w.projectId,
      expectedVersion: null,
      billableByDefault: false,
    });
    expect(
      await errorCode(
        setBillingDefault(w.boss.actor, {
          projectId: w.projectId,
          expectedVersion: null,
          billableByDefault: true,
        }),
      ),
    ).toBe("CONFLICT");

    const reader = await teamMember(
      w.projectId,
      [...PLANNER_BASE, ...BILLING_READ],
      "Billing Reader",
    );
    expect(await getBillingDefault(reader.actor, w.projectId)).toMatchObject({
      billableByDefault: false,
      allowed: { edit: false },
    });
    expect(
      await errorCode(
        setBillingDefault(reader.actor, {
          projectId: w.projectId,
          expectedVersion: 1,
          billableByDefault: true,
        }),
      ),
    ).toBe("FIELD_FORBIDDEN");
    const blind = await teamMember(
      w.projectId,
      [...PLANNER_BASE],
      "Billing Blind",
    );
    expect(
      await getBillingDefault(blind.actor, w.projectId),
    ).not.toHaveProperty("billableByDefault");
  });
});
