// Services behind the Tags pages: offered sections and operations, form
// context, filter pickers and names, dashboard figures; each limited to
// what the viewer may see.
import { beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import { addDays, companyToday } from "@/lib/company-time";
import { actorOf, errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import {
  archiveProject,
  completeProject,
  insertTask,
} from "../../tasks/tests/helpers";
import {
  searchTagClients,
  searchTagDevelopers,
  searchTagProjects,
  tagAccess,
  tagFilterLabels,
  tagFormContext,
  tagSections,
} from "../options-service";
import { pendingTags } from "../report-service";
import { correctCommission } from "../status-service";
import { listTags } from "../tag-service";
import {
  type Grants,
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

async function archive(projectId: string) {
  await completeProject(pool, projectId);
  await archiveProject(pool, projectId);
}

describe("sections", () => {
  it("each needs its own permission; a developer may have only their commissions", async () => {
    const all = { tags: true, commissions: true, reports: true, rules: true };
    expect(tagSections(w.boss.actor)).toEqual(all);
    expect(
      tagSections(await user([["tags.view", "all"]], PROJECTS_ALL)),
    ).toEqual({ tags: true, commissions: false, reports: false, rules: false });
    expect(
      tagSections(await user([["tags.view_own_commissions", null]])),
    ).toEqual({ tags: false, commissions: true, reports: false, rules: false });
    await setModule("tags", false);
    expect(
      Object.values(tagSections(await actorOf(w.boss.user.id))),
    ).not.toContain(true);
  });
});

describe("operations on a tag", () => {
  it("follow the status and the permissions", async () => {
    const id = await newTag(w);
    const offered = (a = w.boss.actor) => tagAccess(a, { tagId: id });
    expect(await offered()).toEqual({
      readOnlyReason: null,
      update: true,
      transitions: ["tagged", "tagged_before", "rejected"],
      correct: false,
    });
    await move(w.boss.actor, id, "tagged");
    expect(await offered()).toMatchObject({
      transitions: ["disassociated", "pending"],
      correct: true,
    });
    // Undoing needs the correction permission and Commissions Edit.
    const changer = await user(
      [
        ["tags.view", "all"],
        ["tags.change_status", "all"],
      ],
      PROJECTS_ALL,
      fieldEdit("commissions", "developers"),
    );
    expect(await offered(changer)).toEqual({
      readOnlyReason: null,
      update: false,
      transitions: ["disassociated"],
      correct: false,
    });
    await move(w.boss.actor, id, "disassociated", "2026-03-01");
    expect(await offered()).toMatchObject({ transitions: [], correct: false });
  });

  it("a completed project allows them, an archived one none", async () => {
    const id = await newTag(w);
    await completeProject(pool, w.projectId);
    expect(await tagAccess(w.boss.actor, { tagId: id })).toMatchObject({
      update: true,
    });
    await archiveProject(pool, w.projectId);
    expect(await tagAccess(w.boss.actor, { tagId: id })).toEqual({
      readOnlyReason: expect.stringContaining("archived"),
      update: false,
      transitions: [],
      correct: false,
    });
  });

  it("a narrower scope of one action offers nothing outside it", async () => {
    const id = await newTag(w);
    const a = await user(
      [
        ["tags.view", "all"],
        ["tags.update", "assigned"],
        ["tags.change_status", "assigned"],
      ],
      PROJECTS_ALL,
    );
    expect(await tagAccess(a, { tagId: id })).toMatchObject({
      update: false,
      transitions: [],
    });
    const none = await user(tagsAt("assigned"), [
      ["projects.view", "assigned"],
    ]);
    expect(await errorCode(tagAccess(none, { tagId: id }))).toBe("NOT_FOUND");
  });
});

describe("creating", () => {
  it("is offered only where a tag can be created", async () => {
    expect(await tagFormContext(w.boss.actor, w.projectId)).toMatchObject({
      customer: true,
      notes: true,
      developers: true,
      tasks: true,
    });
    const noCustomer = await user(tagsAt("all"), PROJECTS_ALL);
    expect(await tagFormContext(noCustomer)).toBeNull();
    const creator = await employeeWith(
      [...tagsAt("assigned"), ...PROJECTS_ALL, ...fieldEdit("customer")],
      "Synthetic Creator",
    );
    expect(await tagFormContext(creator.actor)).toMatchObject({
      notes: false,
      developers: false,
      tasks: false,
    });
    // Visible, but not on the team.
    expect(await tagFormContext(creator.actor, w.projectId)).toBeNull();
    await onTeam(w.projectId, creator.user.id);
    expect(await tagFormContext(creator.actor, w.projectId)).not.toBeNull();
    await archive(w.projectId);
    expect(await tagFormContext(w.boss.actor, w.projectId)).toBeNull();
  });
});

describe("filters", () => {
  it("projects: every visible one to filter, only open ones to create in", async () => {
    const other = await makeProject(w.boss.actor);
    await archive(other.projectId);
    const ids = async (a: typeof w.boss.actor, purpose: string) =>
      (await searchTagProjects(a, { purpose })).rows.map((r) => r.id).sort();
    expect(await ids(w.boss.actor, "entry")).toEqual([w.projectId]);
    expect(await ids(w.boss.actor, "filter")).toEqual(
      [w.projectId, other.projectId].sort(),
    );
    const member = await employeeWith(
      [
        ["projects.view", "assigned"],
        ["tags.view", "assigned"],
      ],
      "Synthetic Member",
    );
    expect(await ids(member.actor, "filter")).toEqual([]);
    expect(
      await errorCode(searchTagProjects(member.actor, { purpose: "entry" })),
    ).toBe("FORBIDDEN");
  });

  it("developers: only those of visible tags, removed participants with Commissions Read", async () => {
    const other = await makeProject(w.boss.actor);
    const hidden = await developer(other.projectId, "Synthetic Hidden Dev");
    await newTag(w, {
      projectId: other.projectId,
      developerUserIds: [hidden],
    });
    const idle = await developer(w.projectId, "Synthetic Idle Dev");
    const id = await taggedTag(w);
    await correctCommission(w.boss.actor, {
      tagId: id,
      expectedVersion: 2,
      developerUserIds: [w.devs[0]],
      reason: "Synthetic",
    });
    const viewer = async (...fields: Grants[]) => {
      const e = await employeeWith(
        [
          ["projects.view", "assigned"],
          ["tags.view", "assigned"],
          ...fields.flat(),
        ],
        "Synthetic Lead",
      );
      await onTeam(w.projectId, e.user.id);
      return e.actor;
    };
    const found = async (a: typeof w.boss.actor) =>
      (await searchTagDevelopers(a, {})).rows.map((r) => r.userId).sort();
    const reader = await viewer(fieldRead("developers"));
    expect(await found(reader)).toEqual([w.devs[0]]);
    expect(
      await found(await viewer(fieldRead("developers", "commissions"))),
    ).toEqual(w.devs);
    expect(await found(w.boss.actor)).toEqual([...w.devs, hidden].sort());
    expect(await found(w.boss.actor)).not.toContain(idle);
    expect(await errorCode(searchTagDevelopers(await viewer(), {}))).toBe(
      "FIELD_FORBIDDEN",
    );
    // A typed-in id of someone or something hidden has no name.
    expect(
      await tagFilterLabels(reader, {
        projectId: other.projectId,
        clientId: other.clientId,
        developerUserId: hidden,
      }),
    ).toEqual({ project: null, client: null, task: null, developer: null });
    expect(
      await tagFilterLabels(reader, { developerUserId: w.devs[0] }),
    ).toMatchObject({ developer: { id: w.devs[0] } });
  });

  it("clients need clients.view", async () => {
    const viewer = await user([["tags.view", "all"]], PROJECTS_ALL);
    expect(await errorCode(searchTagClients(viewer, {}))).toBe("FORBIDDEN");
    expect(
      (await searchTagClients(w.boss.actor, {})).rows.map((r) => r.id),
    ).toContain(w.clientId);
  });
});

describe("dashboard", () => {
  it("counts the pending tags in scope only, with the longest wait", async () => {
    expect(await pendingTags(w.boss.actor)).toEqual({
      count: 0,
      oldestDays: null,
    });
    const today = companyToday();
    await newTag(w, { requestedOn: addDays(today, -3) });
    await newTag(w, { requestedOn: today });
    await taggedTag(w);
    const other = await makeProject(w.boss.actor);
    await newTag(w, {
      projectId: other.projectId,
      requestedOn: addDays(today, -40),
      developerUserIds: [],
    });
    expect(await pendingTags(w.boss.actor)).toEqual({
      count: 3,
      oldestDays: 40,
    });
    const member = await employeeWith(
      [
        ["projects.view", "assigned"],
        ["tags.view", "assigned"],
      ],
      "Synthetic Member",
    );
    await onTeam(w.projectId, member.user.id);
    expect(await pendingTags(member.actor)).toEqual({
      count: 2,
      oldestDays: 3,
    });
    expect(await errorCode(pendingTags(await user(PROJECTS_ALL)))).toBe(
      "FORBIDDEN",
    );
  });
});

describe("project and task lists", () => {
  it("a task's tab lists only its tags; without the task they are hidden whole", async () => {
    const taskId = await insertTask(pool, w.projectId, w.boss.user.id);
    const linked = await newTag(w, { taskId });
    const plain = await newTag(w);
    const ids = async (a: typeof w.boss.actor, input: object) =>
      (await listTags(a, input)).rows.map((r) => r.id).sort();
    const { projectId } = w;
    expect(await ids(w.boss.actor, { projectId, taskId })).toEqual([linked]);
    expect(await ids(w.boss.actor, { projectId })).toEqual(
      [linked, plain].sort(),
    );
    const noTasks = await user([["tags.view", "all"]], PROJECTS_ALL);
    expect(await ids(noTasks, { projectId })).toEqual([plain]);
    expect(await ids(noTasks, { projectId, taskId })).toEqual([]);
    expect(await pendingTags(noTasks)).toMatchObject({ count: 1 });
  });
});
