// Access and privacy: module switch, record scopes inside Projects and
// Tasks, field groups, own commissions, duplicate and audit disclosure.
import { beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import { appRegistry } from "@/server/core/registry";
import { actorOf, errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { DEFAULT_ROLES } from "../../access/defaults";
import { listAuditEntries } from "../../audit/service";
import { blob } from "../../projects/tests/helpers";
import { insertTask, removeFromTeamSql } from "../../tasks/tests/helpers";
import { listTagActivity } from "../activity-service";
import { ALREADY_TAGGED_MESSAGE } from "../errors";
import {
  eligibleDevelopers,
  searchTagProjects,
  searchTagTasks,
} from "../options-service";
import { commissionReport, myCommissions, tagReport } from "../report-service";
import { addRate, listRates } from "../rule-service";
import { changeTagStatus, correctCommission } from "../status-service";
import { createTag, getTag, listTags, updateTag } from "../tag-service";
import {
  type Grants,
  TAG_FIELDS,
  type TagWorld,
  developer,
  employeeWith,
  fieldEdit,
  fieldRead,
  makeProject,
  move,
  newTag,
  onTeam,
  setModule,
  tagInput,
  tagRow,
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

const PROJECTS_ALL: Grants = [["projects.view", "all"]];
const user = async (...grants: Grants[]) =>
  (await employeeWith(grants.flat(), "Synthetic Viewer")).actor;

/** Every call is refused with this code. */
const allRefused = async (code: string, calls: Promise<unknown>[]) => {
  const codes = await Promise.all(calls.map((c) => errorCode(c)));
  expect(codes).toEqual(calls.map(() => code));
};

describe("module", () => {
  it("is optional, off by default, and no default role holds its permissions", () => {
    const m = appRegistry.getModule("tags");
    expect(m).toMatchObject({
      core: false,
      defaultEnabled: false,
      dependsOn: ["projects"],
    });
    for (const r of DEFAULT_ROLES) {
      expect(r.grants.filter(([k]) => k.startsWith("tags."))).toEqual([]);
    }
  });

  it("disabled: every service refuses and the data is kept", async () => {
    const id = await taggedTag(w);
    await setModule("tags", false);
    const boss = await actorOf(w.boss.user.id);
    await allRefused("MODULE_DISABLED", [
      listTags(boss, {}),
      getTag(boss, { tagId: id }),
      createTag(boss, tagInput(w)),
      tagReport(boss, { groupBy: "status" }),
      commissionReport(boss, { groupBy: "month" }),
      myCommissions(boss),
      listRates(boss),
      listTagActivity(boss, { tagId: id }),
      searchTagProjects(boss, {}),
    ]);
    // A change prepared before the switch is refused under the lock.
    expect(
      await errorCode(move(w.boss.actor, id, "disassociated", "2026-03-01")),
    ).toBe("MODULE_DISABLED");
    await setModule("tags", true);
    expect((await tagRow(id)).status).toBe("tagged");
  });

  it("works with Finance and Tasks disabled", async () => {
    await setModule("finance", false);
    await setModule("tasks", false);
    const boss = await actorOf(w.boss.user.id);
    const r = await createTag(boss, tagInput(w));
    await move(boss, r.tagId!, "tagged");
    expect((await listTags(boss, {})).rows).toHaveLength(1);
  });
});

describe("record scope", () => {
  it("own, assigned and all, always inside projects.view", async () => {
    const other = await makeProject(w.boss.actor);
    const mine = await newTag(w);
    await newTag(w, { projectId: other.projectId, developerUserIds: [] });
    const ids = async (tags: "own" | "assigned" | "all", projects: Grants) => {
      const e = await employeeWith([["tags.view", tags], ...projects]);
      await onTeam(w.projectId, e.user.id);
      const list = await listTags(e.actor, {});
      return list.rows.map((r) => r.id);
    };
    expect(await ids("own", PROJECTS_ALL)).toEqual([]);
    expect(await ids("assigned", PROJECTS_ALL)).toEqual([mine]);
    expect(await ids("all", PROJECTS_ALL)).toHaveLength(2);
    expect(await ids("all", [["projects.view", "assigned"]])).toEqual([mine]);
    expect(await ids("all", [])).toEqual([]);
  });

  it("own is the selected developers' scope", async () => {
    const e = await employeeWith([
      ["tags.view", "own"],
      ["projects.view", "assigned"],
    ]);
    await onTeam(w.projectId, e.user.id);
    const id = await newTag(w, { developerUserIds: [e.user.id] });
    await newTag(w);
    const { rows } = await listTags(e.actor, {});
    expect(rows.map((r) => r.id)).toEqual([id]);
    expect(await errorCode(getTag(e.actor, { tagId: id }))).toBe("OK");
  });

  it("hides task-linked tags whole without access to the task", async () => {
    const task = await insertTask(pool, w.projectId, w.boss.user.id);
    const linked = await newTag(w, { taskId: task });
    const plain = await newTag(w);
    const noTasks = await user(tagsAt("all"), TAG_FIELDS, PROJECTS_ALL);
    const withTasks = await user(tagsAt("all"), PROJECTS_ALL, [
      ["tasks.view", "all"],
    ]);
    expect((await listTags(withTasks, {})).rows).toHaveLength(2);
    expect((await listTags(noTasks, {})).rows.map((r) => r.id)).toEqual([
      plain,
    ]);
    expect(await errorCode(getTag(noTasks, { tagId: linked }))).toBe(
      "NOT_FOUND",
    );
    expect(
      await errorCode(
        updateTag(noTasks, { tagId: linked, expectedVersion: 1, notes: "x" }),
      ),
    ).toBe("NOT_FOUND");
    expect(
      (await searchTagTasks(noTasks, { projectId: w.projectId })).rows,
    ).toEqual([]);
    const report = await tagReport(noTasks, { groupBy: "status" });
    expect(report.rows.map((r) => r.total)).toEqual([1]);
    expect(report).toMatchObject({ complete: false, totals: null });
    // The same with the Tasks module disabled, for everyone.
    await setModule("tasks", false);
    const boss = await actorOf(w.boss.user.id);
    expect((await listTags(boss, {})).rows.map((r) => r.id)).toEqual([plain]);
  });

  it("assigned writers act only in their projects", async () => {
    const other = await makeProject(w.boss.actor);
    const hidden = await newTag(w, {
      projectId: other.projectId,
      developerUserIds: [],
    });
    const e = await employeeWith([
      ...tagsAt("assigned"),
      ...TAG_FIELDS,
      ...PROJECTS_ALL,
    ]);
    await onTeam(w.projectId, e.user.id);
    expect(
      (await searchTagProjects(e.actor, {})).rows.map((r) => r.id),
    ).toEqual([w.projectId]);
    expect(await errorCode(createTag(e.actor, tagInput(w)))).toBe("OK");
    expect(
      await errorCode(
        createTag(
          e.actor,
          tagInput(w, { projectId: other.projectId, developerUserIds: [] }),
        ),
      ),
    ).toBe("NOT_FOUND");
    expect(await errorCode(move(e.actor, hidden, "rejected"))).toBe(
      "NOT_FOUND",
    );
  });

  it("needs each action's permission", async () => {
    const id = await taggedTag(w);
    const viewer = await user([["tags.view", "all"]], TAG_FIELDS, PROJECTS_ALL);
    await allRefused("FORBIDDEN", [
      createTag(viewer, tagInput(w)),
      updateTag(viewer, { tagId: id, expectedVersion: 2, notes: "x" }),
      move(viewer, id, "disassociated", "2026-03-01"),
      correctCommission(viewer, {
        tagId: id,
        expectedVersion: 2,
        developerUserIds: [w.devs[0]],
        reason: "x",
      }),
      addRate(viewer, {
        zohoApplicationId: null,
        amount: "1",
        effectiveFrom: "2026-08-01",
      }),
      tagReport(viewer, { groupBy: "status" }),
      commissionReport(viewer, { groupBy: "month" }),
      myCommissions(viewer),
      listTagActivity(viewer, { tagId: id }),
    ]);
  });

  it("undoing a tagging also needs the correction permission and Commissions Edit", async () => {
    const id = await taggedTag(w);
    const base = tagsAt("all");
    const noCorrect = await user(
      base.filter(([k]) => k !== "tags.correct_commissions"),
      TAG_FIELDS,
      PROJECTS_ALL,
    );
    const noEdit = await user(base, PROJECTS_ALL, fieldRead("commissions"));
    expect(await errorCode(move(noCorrect, id, "pending"))).toBe("FORBIDDEN");
    expect(await errorCode(move(noEdit, id, "pending"))).toBe(
      "FIELD_FORBIDDEN",
    );
    expect((await tagRow(id)).status).toBe("tagged");
    // A disassociation is an ordinary status change.
    await move(noCorrect, id, "disassociated", "2026-03-01");
  });
});

describe("fields", () => {
  it("hides every group without Read, in lists, details and activity", async () => {
    const customerEmail = "secret.person@example.test";
    const id = await taggedTag(w, { customerEmail, notes: "Secret note" });
    await move(w.boss.actor, id, "disassociated", "2026-03-01", {
      reason: "Secret reason",
    });
    const viewer = await user(tagsAt("all"), PROJECTS_ALL);
    const seen = blob([
      await listTags(viewer, {}),
      await getTag(viewer, { tagId: id }),
      await listTagActivity(viewer, { tagId: id }),
    ]);
    for (const secret of [
      customerEmail,
      "Secret",
      ...w.devs,
      "30.0000",
      "15.0000",
      w.clientId,
    ]) {
      expect(seen).not.toContain(secret);
    }
    // Reasons and notes never reach the audit log at all.
    const activity = await listTagActivity(w.boss.actor, { tagId: id });
    expect(blob(activity)).not.toContain("Secret");
    expect(blob(activity)).toContain(customerEmail);
  });

  it("shares need both Commissions and Developers Read", async () => {
    const id = await taggedTag(w);
    const viewer = await user(
      [["tags.view", "all"]],
      PROJECTS_ALL,
      fieldRead("commissions"),
    );
    const t = await getTag(viewer, { tagId: id });
    expect(t.commissions?.[0]).toMatchObject({
      commissionAmount: "30.0000",
      shares: null,
    });
    expect(t).not.toHaveProperty("developers");
    expect(blob(t)).not.toContain(w.devs[0]);
  });

  it("refuses filters and groups on hidden fields", async () => {
    const viewer = await user(tagsAt("all"), PROJECTS_ALL);
    await allRefused("FIELD_FORBIDDEN", [
      listTags(viewer, { customer: "a" }),
      listTags(viewer, { developerUserId: w.devs[0] }),
      tagReport(viewer, { groupBy: "developer" }),
      tagReport(viewer, { groupBy: "status", developerUserId: w.devs[0] }),
      commissionReport(viewer, { groupBy: "month" }),
      listRates(viewer),
      eligibleDevelopers(viewer, { projectId: w.projectId }),
    ]);
    await allRefused("FORBIDDEN", [
      listTags(viewer, { clientId: w.clientId }),
      tagReport(viewer, { groupBy: "client" }),
    ]);
  });

  it("writes need Edit of every field given, even with an unchanged value", async () => {
    const customerEmail = "guess@example.test";
    const id = await newTag(w, { customerEmail });
    const editor = await user(tagsAt("all"), PROJECTS_ALL, fieldEdit("notes"));
    const code = (change: Record<string, unknown>) =>
      errorCode(
        updateTag(editor, { tagId: id, expectedVersion: 1, ...change }),
      );
    expect(await code({ customerEmail })).toBe("FIELD_FORBIDDEN");
    expect(await code({ zohoApplicationId: w.applicationId })).toBe(
      "FIELD_FORBIDDEN",
    );
    expect(await code({ developerUserIds: w.devs })).toBe("FIELD_FORBIDDEN");
    expect(await code({ notes: "Allowed" })).toBe("OK");
    expect(await errorCode(createTag(editor, tagInput(w)))).toBe(
      "FIELD_FORBIDDEN",
    );
  });

  it("tagging works without reading amounts, and returns none", async () => {
    const id = await newTag(w);
    const manager = await user(
      [
        ["tags.view", "all"],
        ["tags.change_status", "all"],
      ],
      PROJECTS_ALL,
    );
    expect(
      await changeTagStatus(manager, {
        tagId: id,
        expectedVersion: 1,
        status: "tagged",
        effectiveOn: "2026-02-12",
      }),
    ).toEqual({ tagId: id, status: "tagged", version: 2 });
  });
});

describe("own commissions", () => {
  const own: Grants = [["tags.view_own_commissions", null]];

  it("is a separate permission: tags.view alone never opens it", async () => {
    const viewer = await user([["tags.view", "all"]], PROJECTS_ALL);
    expect(await errorCode(myCommissions(viewer))).toBe("FORBIDDEN");
  });

  it("shows only the actor's shares, and nothing about a hidden project", async () => {
    const e = await employeeWith([...own, ["projects.view", "assigned"]]);
    await onTeam(w.projectId, e.user.id);
    const customerEmail = "hidden.person@example.test";
    const id = await taggedTag(w, {
      customerEmail,
      developerUserIds: [e.user.id, w.devs[0]],
    });
    await taggedTag(w);
    const visible = await myCommissions(e.actor);
    expect(visible.total).toBe(1);
    expect(visible.rows[0]).toMatchObject({
      ownAmount: "15.0000",
      restricted: false,
      applicationLabel: "Synthetic CRM",
      project: { id: w.projectId },
    });

    await removeFromTeamSql(pool, w.projectId, e.user.id, w.boss.user.id);
    const r = await myCommissions(e.actor);
    expect(r.rows).toHaveLength(1);
    expect(Object.keys(r.rows[0]).sort()).toEqual([
      "applicationLabel",
      "cause",
      "entryDate",
      "kind",
      "ownAmount",
      "project",
      "recordedAt",
      "restricted",
    ]);
    expect(r.rows[0]).toMatchObject({
      restricted: true,
      project: null,
      applicationLabel: null,
      ownAmount: "15.0000",
    });
    const text = blob(r);
    for (const secret of [
      id,
      w.projectId,
      w.clientId,
      w.applicationId,
      customerEmail,
      w.devs[0],
      "30.0000",
    ]) {
      expect(text).not.toContain(secret);
    }
    // It opens no tag record.
    expect(await errorCode(listTags(e.actor, {}))).toBe("FORBIDDEN");
  });

  it("totals the actor's own ledger rows over the period", async () => {
    const e = await employeeWith([...own]);
    await onTeam(w.projectId, e.user.id);
    const id = await taggedTag(w, { developerUserIds: [e.user.id] });
    await move(w.boss.actor, id, "disassociated", "2026-04-01");
    expect((await myCommissions(e.actor)).totals).toEqual({
      grossAmount: "30.00",
      correctionAmount: "0.00",
      disassociationAmount: "-30.00",
      netAmount: "0.00",
    });
    expect(
      (await myCommissions(e.actor, { to: "2026-03-31" })).totals.netAmount,
    ).toBe("30.00");
  });
});

describe("duplicate disclosure", () => {
  it("a hidden duplicate gives no warning, and the refusal names nothing", async () => {
    const customerEmail = "shared@example.test";
    const id = await taggedTag(w, { customerEmail });
    const other = await makeProject(w.boss.actor);
    const e = await employeeWith([
      ...tagsAt("assigned"),
      ...TAG_FIELDS,
      ["projects.view", "assigned"],
    ]);
    await onTeam(other.projectId, e.user.id);
    const dev = await developer(other.projectId);
    const r = await createTag(
      e.actor,
      tagInput(w, {
        projectId: other.projectId,
        customerEmail,
        developerUserIds: [dev],
      }),
    );
    expect(r).toMatchObject({ needsConfirmation: false, warnings: [] });
    const error = await move(e.actor, r.tagId!, "tagged").catch((x) => x);
    expect(error.message).toBe(ALREADY_TAGGED_MESSAGE);
    const text = blob([error.message, error.details ?? null]);
    for (const hidden of [id, w.projectId, w.clientId, ...w.devs]) {
      expect(text).not.toContain(hidden);
    }
  });

  it("a shared client is mentioned only to who can see the client", async () => {
    const noClients = await user(tagsAt("all"), TAG_FIELDS, PROJECTS_ALL);
    await newTag(w);
    const r = await createTag(noClients, tagInput(w));
    expect(r.warnings).toEqual([]);
  });
});

describe("audit log", () => {
  it("shows tag entries only inside the reader's tag scope, masked", async () => {
    const id = await taggedTag(w, { customerEmail: "audit@example.test" });
    const entries = async (...g: Grants[]) => {
      const a = await user([["audit.view", "all"]], ...g);
      const { rows } = await listAuditEntries(a, {});
      return rows.filter((r) => r.entityId === id);
    };
    expect(await entries()).toEqual([]);
    const masked = await entries([["tags.view", "all"]], PROJECTS_ALL);
    expect(masked.length).toBeGreaterThan(0);
    for (const secret of ["audit@example.test", "30.0000", ...w.devs]) {
      expect(blob(masked)).not.toContain(secret);
    }
  });
});
