// Activity and audit privacy of timesheets (TS5): notes and reasons are
// never written to the audit log, billing and planned values are masked by
// field permissions, references to hidden records are removed, and
// activity needs the entry inside both view and view_activity scopes.
// Synthetic data only.
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import { listAuditEntries } from "@/server/modules/audit/service";
import {
  listBillingDefaultActivity,
  listEntryActivity,
  listPlannedActivity,
} from "@/server/modules/timesheets/activity-service";
import {
  setBillingDefault,
  setPlannedHours,
} from "@/server/modules/timesheets/budget-service";
import {
  createEntry,
  moveEntry,
  updateEntry,
  voidEntry,
} from "@/server/modules/timesheets/entry-service";
import { errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { releaseConnections } from "@/test/locks";
import { blob } from "../../tasks/tests/service-helpers";
import {
  BILLING_EDIT,
  BILLING_READ,
  SELF_SERVICE,
  daysAgo,
  employeeWith,
  makeProject,
  recordTime,
  teamMember,
  timeAt,
  timeWorld,
} from "./helpers";

let ctx: Awaited<ReturnType<typeof setupAccess>>;
let w: Awaited<ReturnType<typeof timeWorld>>;
let worker: Awaited<ReturnType<typeof teamMember>>;

beforeEach(async () => {
  await resetDatabase();
  ctx = await setupAccess();
  w = await timeWorld();
  worker = await teamMember(
    w.projectId,
    [...SELF_SERVICE, ["timesheets.view_activity", "own"]],
    "Worker",
  );
});

afterEach(async () => {
  await releaseConnections();
});

const NOTE = "Synthetic private note";
const OVERRIDE = "Synthetic override reason";
const VOID = "Synthetic void reason";

describe("audit payloads", () => {
  it("never contain notes, override reasons or void reasons", async () => {
    const r = await createEntry(worker.actor, {
      requestId: randomUUID(),
      projectId: w.projectId,
      workDate: daysAgo(1),
      mode: "sessions",
      sessions: [{ start: "09:00", end: "11:00" }],
      overrideMinutes: 90,
      overrideReason: OVERRIDE,
      description: NOTE,
    });
    await updateEntry(worker.actor, {
      entryId: r.entryId,
      expectedVersion: 1,
      description: `${NOTE} 2`,
    });
    await voidEntry(worker.actor, {
      entryId: r.entryId,
      expectedVersion: 2,
      reason: VOID,
    });
    const { rows } = await pool.query(
      "select before, after from audit_log where entity_type = 'time_entry'",
    );
    const text = blob(rows);
    for (const s of [NOTE, OVERRIDE, VOID]) expect(text).not.toContain(s);
  });
});

describe("entry activity", () => {
  it("masks billing values without billing Read", async () => {
    const r = await recordTime(worker.actor, w.projectId, { minutes: 60 });
    // The boss (billing Edit) changes the duration; the worker reads.
    await updateEntry(w.boss.actor, {
      entryId: r.entryId,
      expectedVersion: 1,
      duration: 90,
    });
    const page = await listEntryActivity(worker.actor, { entryId: r.entryId });
    expect(page.rows.map((x) => x.action)).toEqual([
      "time_entry.updated",
      "time_entry.created",
    ]);
    const text = blob(page.rows);
    expect(text).not.toContain("billableMinutes");
    expect(text).not.toContain("nonBillableMinutes");
    expect(text).toContain("durationMinutes");
  });

  it("needs the entry in both view and view_activity scopes; hidden is not-found", async () => {
    const other = await teamMember(w.projectId, SELF_SERVICE, "Other");
    const r = await recordTime(other.actor, w.projectId);
    expect(
      await errorCode(listEntryActivity(worker.actor, { entryId: r.entryId })),
    ).toBe("NOT_FOUND");
    expect(
      await errorCode(listEntryActivity(other.actor, { entryId: r.entryId })),
    ).toBe("FORBIDDEN");
    expect(
      await errorCode(
        listEntryActivity(worker.actor, { entryId: randomUUID() }),
      ),
    ).toBe("NOT_FOUND");
  });

  it("drops references to a moved entry's project the reader cannot see", async () => {
    const { projectId: p2 } = await makeProject(w.boss.actor);
    await pool.query(
      "insert into project_assignment (project_id, user_id) values ($1, $2)",
      [p2, worker.user.id],
    );
    const r = await recordTime(worker.actor, p2);
    const moved = await moveEntry(w.boss.actor, {
      entryId: r.entryId,
      expectedVersion: 1,
      requestId: randomUUID(),
      targetProjectId: w.projectId,
    });
    // The worker leaves p2: the voided original stays theirs (own entry).
    await pool.query(
      "update project_assignment set removed_at = now(), removed_by = $3 where project_id = $1 and user_id = $2",
      [p2, worker.user.id, w.boss.user.id],
    );
    const page = await listEntryActivity(worker.actor, { entryId: r.entryId });
    const text = blob(page.rows);
    expect(text).not.toContain(p2);
    // The replacement is in a visible project, so its id may appear.
    expect(text).toContain(moved.entryId);
  });
});

describe("planned activity and the global audit log", () => {
  it("masks planned values by field group and hides other projects", async () => {
    await setPlannedHours(w.boss.actor, {
      projectId: w.projectId,
      expectedVersion: null,
      proposedMinutes: 600,
      estimatedMinutes: 300,
    });
    const estimator = await teamMember(
      w.projectId,
      [
        ["projects.view", "assigned"],
        ...timeAt("assigned"),
        ["timesheets.fields.estimates.read", null],
      ],
      "Estimator",
    );
    const page = await listPlannedActivity(estimator.actor, {
      projectId: w.projectId,
    });
    expect(page.rows).toHaveLength(1);
    expect(page.rows[0].after).toMatchObject({ estimatedMinutes: 300 });
    expect(page.rows[0].after).not.toHaveProperty("proposedMinutes");

    const { projectId: p2 } = await makeProject(w.boss.actor);
    expect(
      await errorCode(listPlannedActivity(estimator.actor, { projectId: p2 })),
    ).toBe("NOT_FOUND");
  });

  it("billing default history needs billing Read, and the project visible", async () => {
    await setBillingDefault(w.boss.actor, {
      projectId: w.projectId,
      expectedVersion: null,
      billableByDefault: false,
    });
    const ref = { projectId: w.projectId };
    // The worker has view_activity and the project, but no billing field.
    expect(await errorCode(listBillingDefaultActivity(worker.actor, ref))).toBe(
      "FIELD_FORBIDDEN",
    );
    expect((await listPlannedActivity(worker.actor, ref)).rows).toEqual([]);
    const { projectId: hidden } = await makeProject(w.boss.actor);
    for (const billing of [BILLING_READ, BILLING_EDIT]) {
      const reader = await teamMember(w.projectId, [
        ...SELF_SERVICE,
        ["timesheets.view_activity", "own"],
        ...billing,
      ]);
      const page = await listBillingDefaultActivity(reader.actor, ref);
      expect(page.rows.map((r) => r.after)).toEqual([
        expect.objectContaining({ billableByDefault: false }),
      ]);
      expect(
        await errorCode(
          listBillingDefaultActivity(reader.actor, { projectId: hidden }),
        ),
      ).toBe("NOT_FOUND");
    }
  });

  it("the global audit log shows time events only for visible entries", async () => {
    const r = await recordTime(worker.actor, w.projectId);
    const auditor = await employeeWith(
      [
        ["audit.view", "all"],
        ["projects.view", "own"],
        ["timesheets.view", "all"],
      ],
      "Auditor",
    );
    const log = await listAuditEntries(auditor.actor, {
      entityType: "time_entry",
    });
    expect(log.rows.map((x) => x.entityId)).not.toContain(r.entryId);
    const full = await listAuditEntries(ctx.superAdmin, {
      entityType: "time_entry",
    });
    expect(full.rows.map((x) => x.entityId)).toContain(r.entryId);
  });
});
