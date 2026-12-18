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
import { BILLING_DURATION_LOCKED_MESSAGE } from "@/server/modules/timesheets/session-math";
import { errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { releaseConnections } from "@/test/locks";
import { auditOf } from "../../tasks/tests/service-helpers";
import {
  BILLING_EDIT,
  BILLING_READ,
  SELF_SERVICE,
  daysAgo,
  entryRow,
  makeProject,
  recordSessions,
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

describe("changing the duration (final policy: billing Edit only)", () => {
  type Who = Awaited<ReturnType<typeof teamMember>>;
  const CLASSES = [
    ["all billable", 60],
    ["non-billable", 0],
    ["split", 20],
  ] as const;

  /** A 60-minute entry of `who` with `billable` minutes (set by the boss). */
  async function entryOf(who: Who, billable: number, workDate: string) {
    const r = await recordTime(who.actor, w.projectId, {
      minutes: 60,
      workDate,
    });
    if (billable === 60) return { id: r.entryId, version: 1 };
    await updateEntry(w.boss.actor, {
      entryId: r.entryId,
      expectedVersion: 1,
      billableMinutes: billable,
    });
    return { id: r.entryId, version: 2 };
  }

  it("None and Read: no duration change for any classification, same refusal, nothing changed", async () => {
    let day = 2;
    for (const who of [none, reader]) {
      for (const [, billable] of CLASSES) {
        const e = await entryOf(who, billable, daysAgo((day += 1)));
        for (const duration of [90, 15]) {
          const attempt = updateEntry(who.actor, {
            entryId: e.id,
            expectedVersion: e.version,
            duration,
          });
          await expect(attempt).rejects.toMatchObject({
            code: "FIELD_FORBIDDEN",
            message: BILLING_DURATION_LOCKED_MESSAGE,
            details: { field: "timesheets.billing" },
          });
        }
        expect(await entryRow(e.id)).toMatchObject({
          durationMinutes: 60,
          billableMinutes: billable,
          version: e.version,
        });
        // Permitted non-billing fields can still change; the split is kept.
        await updateEntry(who.actor, {
          entryId: e.id,
          expectedVersion: e.version,
          description: "Synthetic fix",
        });
        expect(await entryRow(e.id)).toMatchObject({
          durationMinutes: 60,
          billableMinutes: billable,
        });
      }
    }
  });

  it("None and Read: session replacements and overrides follow the same rule", async () => {
    let day = 2;
    for (const who of [none, reader]) {
      const workDate = daysAgo((day += 1));
      const r = await recordSessions(
        who.actor,
        w.projectId,
        [{ start: "09:00", end: "10:00" }],
        { workDate },
      );
      // A correction that keeps the 60 minutes is allowed.
      await updateEntry(who.actor, {
        entryId: r.entryId,
        expectedVersion: 1,
        sessions: [{ start: "13:00", end: "14:00" }],
      });
      for (const change of [
        { sessions: [{ start: "13:00", end: "15:00" }] },
        { overrideMinutes: 30, overrideReason: "Synthetic override" },
        { mode: "duration", duration: 45 },
      ]) {
        expect(
          await errorCode(
            updateEntry(who.actor, {
              entryId: r.entryId,
              expectedVersion: 2,
              ...change,
            }),
          ),
        ).toBe("FIELD_FORBIDDEN");
      }
      // Switching to duration mode with the same 60 minutes is allowed.
      await updateEntry(who.actor, {
        entryId: r.entryId,
        expectedVersion: 2,
        mode: "duration",
        duration: 60,
      });
      expect(await entryRow(r.entryId)).toMatchObject({
        mode: "duration",
        durationMinutes: 60,
        billableMinutes: 60,
        version: 3,
      });
    }
  });

  it("Edit: all billable stays all billable, none stays none, a split needs a value", async () => {
    const all = await entryOf(editor, 60, daysAgo(3));
    const zero = await entryOf(editor, 0, daysAgo(4));
    const split = await entryOf(editor, 20, daysAgo(5));
    await updateEntry(editor.actor, {
      entryId: all.id,
      expectedVersion: all.version,
      duration: 90,
    });
    await updateEntry(editor.actor, {
      entryId: zero.id,
      expectedVersion: zero.version,
      duration: 30,
    });
    expect(await entryRow(all.id)).toMatchObject({
      durationMinutes: 90,
      billableMinutes: 90,
    });
    expect(await entryRow(zero.id)).toMatchObject({
      durationMinutes: 30,
      billableMinutes: 0,
    });
    expect(
      await errorCode(
        updateEntry(editor.actor, {
          entryId: split.id,
          expectedVersion: split.version,
          duration: 90,
        }),
      ),
    ).toBe("VALIDATION");
    expect(await entryRow(split.id)).toMatchObject({
      durationMinutes: 60,
      billableMinutes: 20,
    });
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
