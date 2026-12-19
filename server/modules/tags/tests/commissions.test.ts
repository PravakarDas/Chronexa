// Status changes, the commissions they record and reverse, corrections,
// eligibility and rates.
import { beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import { addDays, companyToday } from "@/lib/company-time";
import { errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import {
  archiveProject,
  completeProject,
  deactivateRow,
  person,
  removeFromTeamSql,
} from "../../tasks/tests/helpers";
import {
  ARCHIVED_PROJECT_MESSAGE,
  REVIEW_DEVELOPERS_MESSAGE,
  STALE_MESSAGE,
} from "../errors";
import { addRate, correctRate, listRates } from "../rule-service";
import {
  NOTHING_TO_CORRECT_MESSAGE,
  NOT_TAGGED_MESSAGE,
  NO_RATE_MESSAGE,
  TRANSITION_MESSAGE,
  changeTagStatus,
  correctCommission,
} from "../status-service";
import {
  type TagWorld,
  auditActions,
  countOf,
  developer,
  developersOnTag,
  ledger,
  makeZohoApp,
  move,
  net,
  newTag,
  rateFrom,
  tagRow,
  tagSnapshot,
  tagWorld,
  taggedTag,
} from "./helpers";

let w: TagWorld;
beforeEach(async () => {
  await resetDatabase();
  await setupAccess();
  w = await tagWorld();
});

const correct = async (tagId: string, over: Record<string, unknown> = {}) =>
  correctCommission(w.boss.actor, {
    tagId,
    expectedVersion: (await tagRow(tagId)).version,
    developerUserIds: w.devs,
    reason: "Synthetic correction",
    ...over,
  });

describe("status changes", () => {
  it("tagging records one commission split exactly, with two audit entries", async () => {
    const third = await developer(w.projectId);
    await rateFrom(w.boss.actor, null, "10", "2026-02-01");
    const ids = [...w.devs, third].sort();
    const id = await newTag(w, { developerUserIds: ids });
    const r = await move(w.boss.actor, id, "tagged");
    expect(r).toEqual({ tagId: id, status: "tagged", version: 2 });
    const rows = await ledger(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "commission",
      cause: "tagged",
      amount: "10.00",
      entry_date: "2026-02-12",
      shares: { [ids[0]]: "3.34", [ids[1]]: "3.33", [ids[2]]: "3.33" },
    });
    expect((await auditActions(id)).sort()).toEqual([
      "tag.commission_recorded",
      "tag.created",
      "tag.status_changed",
    ]);
  });

  it("a repeated request changes nothing", async () => {
    const id = await newTag(w);
    const input = {
      tagId: id,
      expectedVersion: 1,
      status: "tagged",
      effectiveOn: "2026-02-12",
    };
    await changeTagStatus(w.boss.actor, input);
    const audits = (await auditActions(id)).length;
    await expect(changeTagStatus(w.boss.actor, input)).rejects.toThrow(
      STALE_MESSAGE,
    );
    expect(await ledger(id)).toHaveLength(1);
    expect(await auditActions(id)).toHaveLength(audits);
  });

  it("only Tagged earns a commission", async () => {
    for (const status of ["rejected", "tagged_before"] as const) {
      const id = await newTag(w);
      await move(w.boss.actor, id, status);
      expect(await ledger(id)).toEqual([]);
      await move(w.boss.actor, id, "pending");
      expect((await tagRow(id)).status_date).toBe(companyToday());
    }
  });

  it("refuses every change outside the matrix", async () => {
    const tagged = await taggedTag(w);
    const refused = async (id: string, to: Parameters<typeof move>[2]) =>
      expect(move(w.boss.actor, id, to, "2026-03-01")).rejects.toThrow(
        TRANSITION_MESSAGE,
      );
    await refused(tagged, "rejected");
    await refused(tagged, "tagged_before");
    await refused(tagged, "tagged");
    await move(w.boss.actor, tagged, "disassociated", "2026-03-01");
    await refused(tagged, "pending");
    await refused(tagged, "tagged");
    const pending = await newTag(w);
    await refused(pending, "pending");
    await refused(pending, "disassociated");
  });

  it("needs reasons and consistent dates", async () => {
    const id = await newTag(w);
    const code = (
      to: Parameters<typeof move>[2],
      on: string | null,
      over = {},
    ) => errorCode(move(w.boss.actor, id, to, on, over));
    expect(await code("rejected", "2026-02-12", { reason: " " })).toBe(
      "VALIDATION",
    );
    expect(await code("tagged", null)).toBe("VALIDATION");
    expect(await code("tagged", "2026-02-09")).toBe("VALIDATION");
    expect(await code("tagged", addDays(companyToday(), 1))).toBe("VALIDATION");
    await move(w.boss.actor, id, "tagged");
    expect(await code("disassociated", "2026-02-11")).toBe("VALIDATION");
    expect(await code("pending", null, { reason: null })).toBe("VALIDATION");
    expect(await countOf("tag_commission")).toBe(1);
  });

  it("disassociation reverses on its own date, with mirrored shares", async () => {
    const id = await taggedTag(w);
    await move(w.boss.actor, id, "disassociated", "2026-04-20");
    const [c, r] = await ledger(id);
    expect(r).toMatchObject({
      kind: "reversal",
      cause: "disassociated",
      amount: "-30.00",
      entry_date: "2026-04-20",
      reverses_id: c.id,
      shares: { [w.devs[0]]: "-15.00", [w.devs[1]]: "-15.00" },
    });
    expect(await net(id)).toBe(0);
  });

  it("undo reverses on the original date and the tag can be tagged again", async () => {
    const id = await taggedTag(w);
    await move(w.boss.actor, id, "pending");
    expect((await ledger(id))[1]).toMatchObject({
      cause: "undone",
      entry_date: "2026-02-12",
      amount: "-30.00",
    });
    expect(await net(id)).toBe(0);
    await move(w.boss.actor, id, "tagged", "2026-02-15");
    expect(await ledger(id)).toHaveLength(3);
    expect(await net(id)).toBe(30);
  });
});

describe("eligibility when tagging", () => {
  it("needs a developer even for a zero commission", async () => {
    await rateFrom(w.boss.actor, w.applicationId, "0", "2026-01-01");
    const id = await newTag(w, { developerUserIds: [] });
    await expect(move(w.boss.actor, id, "tagged")).rejects.toThrow(
      REVIEW_DEVELOPERS_MESSAGE,
    );
    const zero = await taggedTag(w);
    expect((await ledger(zero))[0].amount).toBe("0.00");
  });

  it("refuses when a selected developer left or became inactive, changing nothing", async () => {
    const id = await newTag(w);
    await removeFromTeamSql(pool, w.projectId, w.devs[0], w.boss.user.id);
    await expect(move(w.boss.actor, id, "tagged")).rejects.toThrow(
      REVIEW_DEVELOPERS_MESSAGE,
    );
    const other = await newTag(w, { developerUserIds: [w.devs[1]] });
    await deactivateRow(pool, w.devs[1]);
    await expect(move(w.boss.actor, other, "tagged")).rejects.toThrow(
      REVIEW_DEVELOPERS_MESSAGE,
    );
    expect(await developersOnTag(id)).toEqual(w.devs);
    expect(await countOf("tag_commission")).toBe(0);
  });

  it("earned commissions survive team changes and deactivation, and can be reversed", async () => {
    const id = await taggedTag(w);
    const before = await ledger(id);
    await removeFromTeamSql(pool, w.projectId, w.devs[0], w.boss.user.id);
    await deactivateRow(pool, w.devs[1]);
    expect(await ledger(id)).toEqual(before);
    await move(w.boss.actor, id, "disassociated", "2026-03-01");
    expect(await net(id)).toBe(0);
  });
});

describe("corrections", () => {
  it("reverses and replaces on the original date, linked, in one step", async () => {
    const id = await taggedTag(w);
    const third = await developer(w.projectId);
    await correct(id, { developerUserIds: [w.devs[0], third] });
    const [first, reversal, replacement] = await ledger(id);
    expect(reversal).toMatchObject({
      cause: "corrected",
      reverses_id: first.id,
      entry_date: "2026-02-12",
      amount: "-30.00",
    });
    expect(replacement).toMatchObject({
      kind: "commission",
      cause: "corrected",
      replaces_id: first.id,
      entry_date: "2026-02-12",
      rule_id: first.rule_id,
      shares: { [w.devs[0]]: "15.00", [third]: "15.00" },
    });
    expect(await net(id)).toBe(30);
    expect(await developersOnTag(id)).toEqual([w.devs[0], third].sort());
    expect((await auditActions(id)).at(-1)).toBe("tag.commission_corrected");
    // Disassociation reverses the active replacement only.
    await move(w.boss.actor, id, "disassociated", "2026-03-01");
    const rows = await ledger(id);
    expect(rows).toHaveLength(4);
    expect(rows[3].reverses_id).toBe(replacement.id);
    expect(await net(id)).toBe(0);
  });

  it("original participants may stay after leaving; new ones must be eligible", async () => {
    const id = await taggedTag(w);
    await deactivateRow(pool, w.devs[0]);
    await removeFromTeamSql(pool, w.projectId, w.devs[1], w.boss.user.id);
    await correct(id, { developerUserIds: [w.devs[0]] });
    expect((await ledger(id))[2].shares).toEqual({ [w.devs[0]]: "30.00" });
    const stranger = await person();
    await expect(
      correct(id, { developerUserIds: [w.devs[0], stranger] }),
    ).rejects.toThrow(REVIEW_DEVELOPERS_MESSAGE);
    // Left out by the first correction: no longer a participant.
    await expect(correct(id)).rejects.toThrow(REVIEW_DEVELOPERS_MESSAGE);
    expect(await ledger(id)).toHaveLength(3);
  });

  it("uses the corrected rate only on request", async () => {
    const id = await taggedTag(w);
    await rateFrom(w.boss.actor, w.applicationId, "40", "2026-02-01");
    await expect(correct(id)).rejects.toThrow(NOTHING_TO_CORRECT_MESSAGE);
    await correct(id, { recalculateRate: true });
    expect(await net(id)).toBe(40);
  });

  it("is refused for other statuses, archived projects, empty selections and repeats", async () => {
    const pending = await newTag(w);
    await expect(correct(pending)).rejects.toThrow(NOT_TAGGED_MESSAGE);
    const id = await taggedTag(w);
    expect(await errorCode(correct(id, { developerUserIds: [] }))).toBe(
      "VALIDATION",
    );
    expect(await errorCode(correct(id, { reason: "" }))).toBe("VALIDATION");
    const input = { expectedVersion: 2, developerUserIds: [w.devs[0]] };
    await correct(id, input);
    await expect(correct(id, input)).rejects.toThrow(STALE_MESSAGE);
    expect(await ledger(id)).toHaveLength(3);
    await completeProject(pool, w.projectId);
    await archiveProject(pool, w.projectId);
    const before = await tagSnapshot(id);
    expect(await errorCode(correct(id))).toBe("CONFLICT");
    await expect(correct(id)).rejects.toThrow(ARCHIVED_PROJECT_MESSAGE);
    expect(await tagSnapshot(id)).toEqual(before);
  });
});

describe("rates", () => {
  const amountOn = async (
    date: string,
    zohoApplicationId = w.applicationId,
  ) => {
    const id = await newTag(w, {
      requestedOn: "2025-01-01",
      zohoApplicationId,
    });
    await move(w.boss.actor, id, "tagged", date);
    return (await ledger(id))[0].amount;
  };
  /** Voids the global default of the test setup. */
  const voidGlobal = async () => {
    const [g] = (await listRates(w.boss.actor)).rows;
    await correctRate(w.boss.actor, {
      ruleId: g.id,
      expectedVersion: 1,
      reason: "Synthetic",
      replacement: null,
    });
  };

  it("a late recording uses the rate of the tagged date", async () => {
    await rateFrom(w.boss.actor, w.applicationId, "30", "2026-01-01");
    await rateFrom(w.boss.actor, w.applicationId, "50", "2026-03-01");
    expect(await amountOn("2026-02-28")).toBe("30.00");
    expect(await amountOn("2026-03-01")).toBe("50.00");
  });

  it("an application's rate, zero included, beats the global default", async () => {
    await rateFrom(w.boss.actor, w.applicationId, "0", "2026-01-15");
    expect(await amountOn("2026-01-14")).toBe("30.00");
    expect(await amountOn("2026-01-15")).toBe("0.00");
  });

  it("a retired rate falls back to the global default; none at all refuses", async () => {
    await rateFrom(w.boss.actor, w.applicationId, "50", "2026-01-01");
    await rateFrom(w.boss.actor, w.applicationId, null, "2026-03-01");
    expect(await amountOn("2026-02-28")).toBe("50.00");
    expect(await amountOn("2026-03-01")).toBe("30.00");
    await rateFrom(w.boss.actor, null, null, "2026-04-01");
    await expect(amountOn("2026-04-01")).rejects.toThrow(NO_RATE_MESSAGE);
    await expect(amountOn("2025-12-31")).rejects.toThrow(NO_RATE_MESSAGE);
  });

  it("refuses a second rate from the same date, for the global default too", async () => {
    expect(
      await errorCode(rateFrom(w.boss.actor, null, "31", "2026-01-01")),
    ).toBe("CONFLICT");
    await rateFrom(w.boss.actor, w.applicationId, "31", "2026-01-01");
    expect(
      await errorCode(
        rateFrom(w.boss.actor, w.applicationId, "32", "2026-01-01"),
      ),
    ).toBe("CONFLICT");
  });

  it("correcting a rate replaces it but never changes a recorded commission", async () => {
    const id = await taggedTag(w);
    const before = await ledger(id);
    const [g] = (await listRates(w.boss.actor)).rows;
    const input = {
      ruleId: g.id,
      expectedVersion: 1,
      reason: "Synthetic typo",
      replacement: { amount: "35", effectiveFrom: "2026-01-01" },
    };
    await correctRate(w.boss.actor, input);
    expect(await errorCode(correctRate(w.boss.actor, input))).toBe("CONFLICT");
    expect(await ledger(id)).toEqual(before);
    expect(await amountOn("2026-02-12")).toBe("35.00");
    // Keeping the old rate in a developer correction stays possible.
    await correct(id, { developerUserIds: [w.devs[0]] });
    expect(await net(id)).toBe(30);
    expect((await listRates(w.boss.actor)).rows).toHaveLength(1);
    expect(
      (await listRates(w.boss.actor, { includeVoided: true })).rows,
    ).toHaveLength(2);
  });

  it("voiding without a replacement makes the rate missing", async () => {
    await voidGlobal();
    await expect(amountOn("2026-02-12")).rejects.toThrow(NO_RATE_MESSAGE);
  });

  it("accepts exact cents only, and active applications only", async () => {
    const code = (amount: string | null, app: string | null = null) =>
      errorCode(
        addRate(w.boss.actor, {
          zohoApplicationId: app,
          amount,
          effectiveFrom: "2026-05-01",
        }),
      );
    for (const bad of ["-1", "1.005", "abc", "", "1e3"]) {
      expect(await code(bad), bad).toBe("VALIDATION");
    }
    const app = await makeZohoApp(w.boss.actor, "Synthetic Books");
    await pool.query(
      "update reference_item set is_active = false, version = version + 1 where id = $1",
      [app],
    );
    expect(await code("10", app)).toBe("CONFLICT");
    // Retiring stays possible.
    expect(await code(null, app)).toBe("OK");
  });

  it("lists when each rate ends", async () => {
    await rateFrom(w.boss.actor, null, "45.50", "2026-06-01");
    const { rows } = await listRates(w.boss.actor);
    expect(
      rows.map((r) => [r.rateAmount, r.effectiveFrom, r.nextFrom]),
    ).toEqual([
      ["45.5000", "2026-06-01", null],
      ["30.0000", "2026-01-01", "2026-06-01"],
    ]);
  });
});
