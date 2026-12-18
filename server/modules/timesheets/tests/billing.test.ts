// Billable time (TS4, approved billing rules) for every combination of the
// billing field group: None, Read, Edit. Splits are never changed silently,
// people without billing Edit cannot bypass the protection, and refusals
// never disclose values. Synthetic data only.
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import { setBillingDefault } from "@/server/modules/timesheets/budget-service";
import {
  createEntry,
  getEntry,
  listEntries,
  moveEntry,
  updateEntry,
} from "@/server/modules/timesheets/entry-service";
import { BILLING_SPLIT_LOCKED_MESSAGE } from "@/server/modules/timesheets/session-math";
import { errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { releaseConnections } from "@/test/locks";
import { auditOf, blob } from "../../tasks/tests/service-helpers";
import {
  BILLING_EDIT,
  BILLING_READ,
  SELF_SERVICE,
  daysAgo,
  entryRow,
  makeProject,
  recordTime,
  teamMember,
  timeWorld,
} from "./helpers";

let w: Awaited<ReturnType<typeof timeWorld>>;
let none: Awaited<ReturnType<typeof teamMember>>;
let reader: Awaited<ReturnType<typeof teamMember>>;
let editor: Awaited<ReturnType<typeof teamMember>>;

beforeEach(async () => {
  await resetDatabase();
  await setupAccess();
  w = await timeWorld();
  none = await teamMember(w.projectId, SELF_SERVICE, "No Billing");
  reader = await teamMember(
    w.projectId,
    [...SELF_SERVICE, ...BILLING_READ],
    "Billing Reader",
  );
  editor = await teamMember(
    w.projectId,
    [...SELF_SERVICE, ...BILLING_EDIT],
    "Billing Editor",
  );
});

afterEach(async () => {
  await releaseConnections();
});

/** An entry of `who` with a partial split, set by the boss (billing Edit). */
async function splitEntry(who: Awaited<ReturnType<typeof teamMember>>) {
  const r = await recordTime(who.actor, w.projectId, {
    minutes: 60,
    workDate: daysAgo(2),
  });
  await updateEntry(w.boss.actor, {
    entryId: r.entryId,
    expectedVersion: 1,
    billableMinutes: 20,
  });
  return r.entryId;
}

describe("reading billing values", () => {
  it("None: no billable or non-billable values anywhere", async () => {
    const r = await recordTime(none.actor, w.projectId, { minutes: 45 });
    const list = await listEntries(none.actor, {});
    expect(list.rows[0]).not.toHaveProperty("billableMinutes");
    expect(list.rows[0]).not.toHaveProperty("nonBillableMinutes");
    expect(list.totals).not.toHaveProperty("billableMinutes");
    expect(await getEntry(none.actor, r.entryId)).not.toHaveProperty(
      "billableMinutes",
    );
    expect(
      await errorCode(listEntries(none.actor, { billing: "billable" })),
    ).toBe("FIELD_FORBIDDEN");
  });

  it("Read: values and filters, no writes", async () => {
    const r = await recordTime(reader.actor, w.projectId, { minutes: 45 });
    const list = await listEntries(reader.actor, { billing: "billable" });
    expect(list.rows[0]).toMatchObject({
      billableMinutes: 45,
      nonBillableMinutes: 0,
    });
    expect(list.totals).toMatchObject({
      billableMinutes: 45,
      nonBillableMinutes: 0,
    });
    expect(
      await errorCode(
        updateEntry(reader.actor, {
          entryId: r.entryId,
          expectedVersion: 1,
          billableMinutes: 10,
        }),
      ),
    ).toBe("FIELD_FORBIDDEN");
    expect(
      await errorCode(
        createEntry(reader.actor, {
          requestId: randomUUID(),
          projectId: w.projectId,
          workDate: daysAgo(3),
          mode: "duration",
          duration: 30,
          billableMinutes: 0,
        }),
      ),
    ).toBe("FIELD_FORBIDDEN");
  });
});

describe("new entries", () => {
  it("take the project default unless someone with billing Edit sets a value", async () => {
    await setBillingDefault(w.boss.actor, {
      projectId: w.projectId,
      expectedVersion: null,
      billableByDefault: false,
    });
    const a = await recordTime(none.actor, w.projectId, { minutes: 60 });
    expect((await entryRow(a.entryId)).billableMinutes).toBe(0);
    const b = await recordTime(editor.actor, w.projectId, {
      minutes: 60,
      billable: 40,
      workDate: daysAgo(3),
    });
    expect((await entryRow(b.entryId)).billableMinutes).toBe(40);
    expect(
      await errorCode(
        recordTime(editor.actor, w.projectId, {
          minutes: 60,
          billable: 61,
          workDate: daysAgo(4),
        }),
      ),
    ).toBe("VALIDATION");
  });
});

describe("changing the duration", () => {
  it("all billable stays all billable; none stays none (any permission)", async () => {
    const all = await recordTime(none.actor, w.projectId, { minutes: 60 });
    await updateEntry(none.actor, {
      entryId: all.entryId,
      expectedVersion: 1,
      duration: 90,
    });
    expect(await entryRow(all.entryId)).toMatchObject({
      durationMinutes: 90,
      billableMinutes: 90,
    });

    const zero = await recordTime(none.actor, w.projectId, {
      minutes: 60,
      workDate: daysAgo(3),
    });
    await updateEntry(w.boss.actor, {
      entryId: zero.entryId,
      expectedVersion: 1,
      billableMinutes: 0,
    });
    await updateEntry(none.actor, {
      entryId: zero.entryId,
      expectedVersion: 2,
      duration: 30,
    });
    expect(await entryRow(zero.entryId)).toMatchObject({
      durationMinutes: 30,
      billableMinutes: 0,
    });
  });

  it("billing Read without Edit: a split's duration cannot change, and the refusal shows no values", async () => {
    const id = await splitEntry(reader);
    const attempt = updateEntry(reader.actor, {
      entryId: id,
      expectedVersion: 2,
      duration: 90,
    });
    await expect(attempt).rejects.toMatchObject({
      code: "CONFLICT",
      message: BILLING_SPLIT_LOCKED_MESSAGE,
    });
    await attempt.catch((e: Error & { details?: unknown }) => {
      expect(
        JSON.stringify({ m: e.message, d: e.details ?? null }),
      ).not.toMatch(/\b(20|40|60|90)\b/);
    });
    // Other fields can still change; the split is kept exactly.
    await updateEntry(reader.actor, {
      entryId: id,
      expectedVersion: 2,
      description: "Synthetic fix",
    });
    expect(await entryRow(id)).toMatchObject({
      durationMinutes: 60,
      billableMinutes: 20,
    });
  });

  it("without billing Read, a duration change succeeds whatever the hidden classification (no inference)", async () => {
    const split = await splitEntry(none);
    const all = (
      await recordTime(none.actor, w.projectId, {
        minutes: 60,
        workDate: daysAgo(3),
      })
    ).entryId;
    // Same request, same visible outcome for a split and an all-billable entry.
    for (const [id, version] of [
      [split, 2],
      [all, 1],
    ] as const) {
      const r = await updateEntry(none.actor, {
        entryId: id,
        expectedVersion: version,
        duration: 90,
      });
      expect(r.version).toBe(version + 1);
      expect(blob(r)).not.toMatch(/billable/i);
    }
    // The split keeps its billable minutes; all-billable stays all billable.
    expect(await entryRow(split)).toMatchObject({
      durationMinutes: 90,
      billableMinutes: 20,
    });
    expect(await entryRow(all)).toMatchObject({
      durationMinutes: 90,
      billableMinutes: 90,
    });
    // Shortened below the billable minutes: capped at the new duration.
    await updateEntry(none.actor, {
      entryId: split,
      expectedVersion: 3,
      duration: 15,
    });
    expect(await entryRow(split)).toMatchObject({
      durationMinutes: 15,
      billableMinutes: 15,
    });
    // Writing billable minutes still needs billing Edit.
    expect(
      await errorCode(
        updateEntry(none.actor, {
          entryId: split,
          expectedVersion: 4,
          duration: 30,
          billableMinutes: null,
        }),
      ),
    ).toBe("FIELD_FORBIDDEN");
  });

  it("billing Edit must give the new billable minutes together with the new duration", async () => {
    const id = await splitEntry(editor);
    expect(
      await errorCode(
        updateEntry(editor.actor, {
          entryId: id,
          expectedVersion: 2,
          duration: 90,
        }),
      ),
    ).toBe("VALIDATION");
    await updateEntry(editor.actor, {
      entryId: id,
      expectedVersion: 2,
      duration: 90,
      billableMinutes: 30,
    });
    expect(await entryRow(id)).toMatchObject({
      durationMinutes: 90,
      billableMinutes: 30,
    });
    const audit = await auditOf("time_entry", id);
    expect(audit.at(-1)?.after).toMatchObject({
      billableMinutes: 30,
      durationMinutes: 90,
    });
  });

  it("a move keeps the billable minutes exactly", async () => {
    const id = await splitEntry(none);
    const { projectId: p2 } = await makeProject(w.boss.actor);
    await pool.query(
      "insert into project_assignment (project_id, user_id) values ($1, $2)",
      [p2, none.user.id],
    );
    const moved = await moveEntry(w.boss.actor, {
      entryId: id,
      expectedVersion: 2,
      requestId: randomUUID(),
      targetProjectId: p2,
    });
    expect(await entryRow(moved.entryId)).toMatchObject({
      durationMinutes: 60,
      billableMinutes: 20,
    });
  });
});
