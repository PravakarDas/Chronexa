// Tag and commission reports: grouping, dates, totals, restricted viewers.
import { beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import { setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { removeFromTeamSql } from "../../tasks/tests/helpers";
import { commissionReport, tagReport } from "../report-service";
import { correctCommission } from "../status-service";
import {
  type TagWorld,
  TAG_FIELDS,
  developer,
  employeeWith,
  makeProject,
  move,
  newTag,
  onTeam,
  tagWorld,
  taggedTag,
  tagsAt,
} from "./helpers";

let w: TagWorld;
beforeEach(async () => {
  await resetDatabase();
  await setupAccess();
  w = await tagWorld();
});

const byKey = <T extends { key: string | null }>(rows: T[]) =>
  Object.fromEntries(rows.map((r) => [String(r.key), r]));

describe("tagReport", () => {
  it("counts current statuses by request date; developer rows overlap", async () => {
    await taggedTag(w);
    await newTag(w, { requestedOn: "2026-03-03", developerUserIds: [] });
    const rejected = await newTag(w, { developerUserIds: [w.devs[0]] });
    await move(w.boss.actor, rejected, "rejected");

    const months = await tagReport(w.boss.actor, { groupBy: "month" });
    expect(months).toMatchObject({
      complete: true,
      additive: true,
      totals: { total: 3, tagged: 1, pending: 1, rejected: 1 },
    });
    expect(months.rows.map((r) => [r.key, r.total])).toEqual([
      ["2026-02", 2],
      ["2026-03", 1],
    ]);

    const devs = await tagReport(w.boss.actor, { groupBy: "developer" });
    expect(devs.additive).toBe(false);
    const rows = byKey(devs.rows);
    expect(rows[w.devs[0]].total).toBe(2);
    expect(rows[w.devs[1]].total).toBe(1);
    expect(rows["null"].total).toBe(1);
    expect(devs.totals?.total).toBe(3);

    const one = await tagReport(w.boss.actor, {
      groupBy: "developer",
      developerUserId: w.devs[1],
    });
    expect(one.rows.map((r) => r.key)).toEqual([w.devs[1]]);
    for (const [groupBy, key] of [
      ["application", w.applicationId],
      ["client", w.clientId],
      ["project", w.projectId],
    ]) {
      const r = await tagReport(w.boss.actor, { groupBy });
      expect(r.rows.map((x) => [x.key, x.total])).toEqual([[key, 3]]);
    }
  });

  it("gives a restricted viewer their own rows and no totals", async () => {
    const other = await makeProject(w.boss.actor);
    await newTag(w);
    await newTag(w, { projectId: other.projectId, developerUserIds: [] });
    const e = await employeeWith([
      ...tagsAt("all"),
      ...TAG_FIELDS,
      ["projects.view", "assigned"],
      ["tasks.view", "all"],
    ]);
    await onTeam(w.projectId, e.user.id);
    const r = await tagReport(e.actor, { groupBy: "project" });
    expect(r.rows.map((x) => x.key)).toEqual([w.projectId]);
    expect(r).toMatchObject({ complete: false, totals: null });
    const c = await commissionReport(e.actor, { groupBy: "project" });
    expect(c).toMatchObject({ complete: false, totals: null });
  });
});

describe("commissionReport", () => {
  it("puts corrections in the original month and disassociations in their own", async () => {
    const third = await developer(w.projectId);
    const a = await taggedTag(w);
    await correctCommission(w.boss.actor, {
      tagId: a,
      expectedVersion: 2,
      developerUserIds: [w.devs[0], third],
      reason: "Synthetic",
    });
    const b = await taggedTag(w, { developerUserIds: [w.devs[1]] });
    await move(w.boss.actor, b, "disassociated", "2026-04-10");

    const months = await commissionReport(w.boss.actor, { groupBy: "month" });
    expect(months.rows).toEqual([
      {
        key: "2026-02",
        label: "2026-02",
        grossAmount: "60.00",
        correctionAmount: "0.00",
        disassociationAmount: "0.00",
        netAmount: "60.00",
      },
      {
        key: "2026-04",
        label: "2026-04",
        grossAmount: "0.00",
        correctionAmount: "0.00",
        disassociationAmount: "-30.00",
        netAmount: "-30.00",
      },
    ]);
    expect(months.totals?.netAmount).toBe("30.00");

    // A developer removed by the correction keeps both ledger rows.
    const devs = byKey(
      (await commissionReport(w.boss.actor, { groupBy: "developer" })).rows,
    );
    expect(devs[w.devs[0]].netAmount).toBe("15.00");
    expect(devs[third]).toMatchObject({
      grossAmount: "0.00",
      correctionAmount: "15.00",
      netAmount: "15.00",
    });
    expect(devs[w.devs[1]]).toMatchObject({
      grossAmount: "45.00",
      correctionAmount: "-15.00",
      disassociationAmount: "-30.00",
      netAmount: "0.00",
    });
  });

  it("keeps the history of developers who left, filtered by developer and period", async () => {
    await taggedTag(w);
    await removeFromTeamSql(pool, w.projectId, w.devs[0], w.boss.user.id);
    const r = await commissionReport(w.boss.actor, {
      groupBy: "project",
      developerUserId: w.devs[0],
      from: "2026-02-01",
      to: "2026-02-28",
    });
    expect(r.rows.map((x) => [x.key, x.netAmount])).toEqual([
      [w.projectId, "15.00"],
    ]);
    const empty = await commissionReport(w.boss.actor, {
      groupBy: "project",
      from: "2026-03-01",
    });
    expect(empty.rows).toEqual([]);
    expect(empty.totals?.netAmount).toBe("0.00");
  });
});
