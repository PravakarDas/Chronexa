// Server Actions of Tags: the same checks as the services, structured
// results, no database details; duplicate confirmation, repeated
// submissions, status changes, rates and corrections through the actions.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/server/core/authz/current-actor", () => ({ getActor: vi.fn() }));

import { pool } from "@/db";
import type { Actor } from "@/server/core/authz/actor";
import { getActor } from "@/server/core/authz/current-actor";
import { actorOf, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { blob } from "../../projects/tests/helpers";
import { archiveProject, completeProject } from "../../tasks/tests/helpers";
import * as actions from "../actions";
import {
  ALREADY_TAGGED_MESSAGE,
  ARCHIVED_PROJECT_MESSAGE,
  STALE_MESSAGE,
} from "../errors";
import { listRates } from "../rule-service";
import { NO_RATE_MESSAGE } from "../status-service";
import {
  type TagWorld,
  countOf,
  employeeWith,
  ledger,
  makeProject,
  net,
  newTag,
  setModule,
  tagInput,
  tagRow,
  tagSnapshot,
  tagWorld,
  taggedTag,
  tagsAt,
} from "./helpers";

const {
  addRateAction,
  changeTagStatusAction,
  correctCommissionAction,
  correctRateAction,
  createTagAction,
  rateOnDateAction,
  updateTagAction,
} = actions;

const as = (a: Actor | null) => vi.mocked(getActor).mockResolvedValue(a);

let w: TagWorld;
beforeEach(async () => {
  await resetDatabase();
  await setupAccess();
  w = await tagWorld();
  as(w.boss.actor);
});

const status = (
  tagId: string,
  expectedVersion: number,
  to: string,
  effectiveOn: string | null,
  reason: string | null = null,
) =>
  changeTagStatusAction({
    tagId,
    expectedVersion,
    status: to,
    effectiveOn,
    reason,
  });

/** Every action, each with input that is valid for the boss. */
async function everyAction() {
  const tagId = await newTag(w);
  const [rate] = (await listRates(w.boss.actor)).rows;
  const projectId = w.projectId;
  const inputs: Record<keyof typeof actions, unknown> = {
    createTagAction: tagInput(w),
    updateTagAction: { tagId, expectedVersion: 1, notes: "x" },
    changeTagStatusAction: {
      tagId,
      expectedVersion: 1,
      status: "tagged",
      effectiveOn: "2026-02-12",
    },
    correctCommissionAction: {
      tagId,
      expectedVersion: 1,
      developerUserIds: w.devs,
      reason: "x",
    },
    addRateAction: {
      zohoApplicationId: null,
      amount: "1",
      effectiveFrom: "2026-05-01",
    },
    correctRateAction: {
      ruleId: rate.id,
      expectedVersion: 1,
      reason: "x",
      replacement: null,
    },
    rateOnDateAction: {
      zohoApplicationId: w.applicationId,
      date: "2026-02-12",
    },
    searchTagProjectsAction: {},
    searchTagTasksAction: { projectId },
    searchTagClientsAction: {},
    searchTagDevelopersAction: {},
    eligibleDevelopersAction: { projectId },
  };
  return {
    tagId,
    codes: async () => {
      const out: string[] = [];
      for (const [name, input] of Object.entries(inputs)) {
        const r = await actions[name as keyof typeof actions](input);
        out.push(r.ok ? `${name} OK` : r.code);
      }
      return [...new Set(out)];
    },
  };
}

describe("access", () => {
  it("every action is refused without a session, permission or the module", async () => {
    const { tagId, codes } = await everyAction();
    const before = await tagSnapshot(tagId);
    as(null);
    expect(await codes()).toEqual(["UNAUTHENTICATED"]);
    // Sees every project, but has no Tags permission.
    as(
      (await employeeWith([["projects.view", "all"]], "Synthetic Outsider"))
        .actor,
    );
    expect(await codes()).toEqual(["FORBIDDEN"]);
    await setModule("tags", false);
    as(await actorOf(w.boss.user.id));
    expect(await codes()).toEqual(["MODULE_DISABLED"]);
    expect(await tagSnapshot(tagId)).toEqual(before);
    expect(await countOf("tag")).toBe(1);
  });

  it("a record out of scope is not found; a field without Edit is refused", async () => {
    const id = await newTag(w);
    const assigned = await employeeWith(
      [["projects.view", "assigned"], ...tagsAt("assigned")],
      "Synthetic Assigned",
    );
    as(assigned.actor);
    expect(await status(id, 1, "tagged", "2026-02-12")).toMatchObject({
      ok: false,
      code: "NOT_FOUND",
    });
    const viewer = await employeeWith(
      [["projects.view", "all"], ...tagsAt("all")],
      "Synthetic No Fields",
    );
    as(viewer.actor);
    expect(
      await updateTagAction({
        tagId: id,
        expectedVersion: 1,
        customerEmail: "other@example.test",
      }),
    ).toMatchObject({ ok: false, code: "FIELD_FORBIDDEN" });
    expect(
      await rateOnDateAction({
        zohoApplicationId: w.applicationId,
        date: "2026-02-12",
      }),
    ).toMatchObject({ ok: false, code: "FIELD_FORBIDDEN" });
    expect((await tagRow(id)).version).toBe(1);
  });
});

describe("input and errors", () => {
  it("anything malformed is a validation error and writes nothing", async () => {
    for (const input of [
      undefined,
      null,
      "text",
      {},
      tagInput(w, { customerEmail: "not an email" }),
      tagInput(w, { projectId: "1 or 1=1" }),
      tagInput(w, { requestedOn: "2026-02-30" }),
    ]) {
      expect(await createTagAction(input), blob(input)).toMatchObject({
        ok: false,
        code: "VALIDATION",
      });
    }
    expect(await countOf("tag")).toBe(0);
  });

  it("a hard duplicate says nothing about the other record or the database", async () => {
    const other = await makeProject(w.boss.actor, {
      name: "Synthetic Secret Project",
    });
    const customerEmail = "same@example.test";
    const taken = await newTag(w, {
      customerEmail,
      projectId: other.projectId,
      developerUserIds: [w.boss.user.id],
    });
    const id = await newTag(w, { customerEmail });
    expect(await status(taken, 1, "tagged", "2026-02-12")).toMatchObject({
      ok: true,
    });
    const refused = await status(id, 1, "tagged", "2026-02-12");
    expect(refused).toMatchObject({
      ok: false,
      code: "CONFLICT",
      message: ALREADY_TAGGED_MESSAGE,
    });
    for (const secret of [
      taken,
      other.projectId,
      "Synthetic Secret Project",
      customerEmail,
      "tag_customer_tagged_uq",
    ]) {
      expect(blob(refused)).not.toContain(secret);
    }
    expect(await ledger(id)).toEqual([]);
  });
});

describe("create and edit", () => {
  it("a repeated submission records one tag", async () => {
    const input = tagInput(w);
    const runs = await Promise.all([
      createTagAction(input),
      createTagAction(input),
    ]);
    const again = await createTagAction(input);
    const ids = [...runs, again].map((r) => (r.ok ? r.data.tagId : r.code));
    expect(new Set(ids).size).toBe(1);
    expect(await countOf("tag")).toBe(1);
  });

  it("a warning writes nothing until exactly that request is confirmed", async () => {
    const customerEmail = "twice@example.test";
    await newTag(w, { customerEmail });
    const other = await makeProject(w.boss.actor);
    const input = tagInput(w, {
      customerEmail,
      projectId: other.projectId,
      developerUserIds: [],
    });
    const ask = await createTagAction(input);
    expect(ask).toMatchObject({
      ok: true,
      data: { needsConfirmation: true, tagId: null },
    });
    const confirmationToken = ask.ok ? ask.data.confirmationToken : null;
    expect(await countOf("tag")).toBe(1);
    // The token of one request does not confirm another.
    expect(
      await createTagAction({
        ...input,
        requestedOn: "2026-02-11",
        confirmationToken,
      }),
    ).toMatchObject({ ok: true, data: { needsConfirmation: true } });
    expect(await countOf("tag")).toBe(1);
    expect(
      await createTagAction({ ...input, confirmationToken }),
    ).toMatchObject({ ok: true, data: { needsConfirmation: false } });
    expect(await countOf("tag")).toBe(2);
  });

  it("an edit of an old version is refused; the form's request id is ignored", async () => {
    const id = await newTag(w);
    const edit = {
      tagId: id,
      expectedVersion: 1,
      notes: "Synthetic",
      requestId: crypto.randomUUID(),
    };
    expect(await updateTagAction(edit)).toMatchObject({
      ok: true,
      data: { version: 2 },
    });
    expect(await updateTagAction(edit)).toMatchObject({
      ok: false,
      message: STALE_MESSAGE,
    });
  });
});

describe("status changes", () => {
  it("runs every approved change, each reversal keeping the ledger balanced", async () => {
    const id = await newTag(w);
    const day = "2026-02-12";
    const steps = [
      ["tagged_before", day, null, 0],
      ["pending", null, "x", 0],
      ["rejected", day, "x", 0],
      ["pending", null, "x", 0],
      ["tagged", day, null, 30],
      ["pending", null, "Undo", 0],
      ["tagged", day, null, 30],
      ["disassociated", "2026-03-01", "x", 0],
    ] as const;
    for (const [i, [to, date, reason, total]] of steps.entries()) {
      expect(await status(id, i + 1, to, date, reason), to).toMatchObject({
        ok: true,
        data: { status: to, version: i + 2 },
      });
      expect(await net(id), to).toBe(total);
    }
    expect(await status(id, 9, "pending", null, "x")).toMatchObject({
      ok: false,
      code: "CONFLICT",
    });
    expect(await ledger(id)).toHaveLength(4);
  });

  it("a double click changes the status once", async () => {
    const id = await newTag(w);
    const runs = await Promise.all([
      status(id, 1, "tagged", "2026-02-12"),
      status(id, 1, "tagged", "2026-02-12"),
    ]);
    expect(runs.map((r) => r.ok).sort()).toEqual([false, true]);
    expect(await ledger(id)).toHaveLength(1);
  });

  it("a reason, a valid date and a rate are required", async () => {
    const id = await newTag(w);
    for (const r of [
      await status(id, 1, "rejected", "2026-02-12"),
      await status(id, 1, "tagged", null),
      await status(id, 1, "tagged", "2026-02-09"),
      await status(id, 1, "tagged", "2999-01-01"),
    ]) {
      expect(r).toMatchObject({ ok: false, code: "VALIDATION" });
    }
    const early = await newTag(w, { requestedOn: "2025-01-01" });
    expect(await status(early, 1, "tagged", "2025-12-31")).toMatchObject({
      ok: false,
      message: NO_RATE_MESSAGE,
    });
  });

  it("an archived project refuses every change and keeps every record", async () => {
    const id = await taggedTag(w);
    await completeProject(pool, w.projectId);
    await archiveProject(pool, w.projectId);
    const before = await tagSnapshot(id);
    for (const r of [
      await status(id, 2, "disassociated", "2026-03-01", "x"),
      await updateTagAction({ tagId: id, expectedVersion: 2, notes: "x" }),
      await correctCommissionAction({
        tagId: id,
        expectedVersion: 2,
        developerUserIds: [w.devs[0]],
        reason: "x",
      }),
      await createTagAction(tagInput(w)),
    ]) {
      expect(r).toMatchObject({
        ok: false,
        message: ARCHIVED_PROJECT_MESSAGE,
      });
    }
    expect(await tagSnapshot(id)).toEqual(before);
    expect(await countOf("tag")).toBe(1);
  });
});

describe("rates and corrections", () => {
  const rateOn = async (date: string) => {
    const r = await rateOnDateAction({
      zohoApplicationId: w.applicationId,
      date,
    });
    return r.ok ? r.data.rateAmount : r.code;
  };

  it("the preview tells a missing rate from a zero rate", async () => {
    expect(await rateOn("2025-12-31")).toBeNull();
    expect(await rateOn("2026-01-01")).toBe("30.0000");
    expect(
      await addRateAction({
        zohoApplicationId: w.applicationId,
        amount: "0",
        effectiveFrom: "2026-02-01",
      }),
    ).toMatchObject({ ok: true });
    expect(await rateOn("2026-02-12")).toBe("0.0000");
    // Retired: the global default again.
    await addRateAction({
      zohoApplicationId: w.applicationId,
      amount: null,
      effectiveFrom: "2026-03-01",
    });
    expect(await rateOn("2026-03-01")).toBe("30.0000");
  });

  it("a corrected rate changes a recorded commission only by its own correction", async () => {
    const id = await taggedTag(w);
    const [rate] = (await listRates(w.boss.actor)).rows;
    const fix = {
      ruleId: rate.id,
      expectedVersion: 1,
      reason: "Synthetic",
      replacement: { amount: "40", effectiveFrom: "2026-01-01" },
    };
    expect(await correctRateAction(fix)).toMatchObject({ ok: true });
    // Sent twice: refused, nothing added.
    expect(await correctRateAction(fix)).toMatchObject({ ok: false });
    expect((await listRates(w.boss.actor)).rows).toHaveLength(1);
    expect(await net(id)).toBe(30);

    const correction = {
      tagId: id,
      expectedVersion: 2,
      developerUserIds: w.devs,
      recalculateRate: true,
      reason: "Synthetic",
    };
    expect(await correctCommissionAction(correction)).toMatchObject({
      ok: true,
      data: { version: 3 },
    });
    expect(await correctCommissionAction(correction)).toMatchObject({
      ok: false,
      message: STALE_MESSAGE,
    });
    expect((await ledger(id)).map((r) => r.amount)).toEqual([
      "30.00",
      "-30.00",
      "40.00",
    ]);
  });

  it("an amount cannot be sent with a correction", async () => {
    const id = await taggedTag(w);
    expect(
      await correctCommissionAction({
        tagId: id,
        expectedVersion: 2,
        developerUserIds: [w.devs[0]],
        amount: "999",
        reason: "Synthetic",
      }),
    ).toMatchObject({ ok: true });
    expect(await net(id)).toBe(30);
  });
});
