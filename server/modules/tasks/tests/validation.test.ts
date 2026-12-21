// Input validation for tasks, milestones and task assignments (pure).
import { describe, expect, it } from "vitest";
import {
  assignTaskSchema,
  changeMilestoneStatusSchema,
  createMilestoneSchema,
  createTaskSchema,
  listTasksSchema,
  setTaskClientNotesSchema,
  updateMilestoneSchema,
  updateTaskSchema,
} from "@/server/modules/tasks/validation";

const ID = "11111111-1111-4111-8111-111111111111";

describe("createTaskSchema", () => {
  it("applies defaults and turns empty optional values into null", () => {
    const r = createTaskSchema.parse({
      projectId: ID,
      name: "  Write the brief  ",
      description: "  ",
      parentTaskId: "",
      milestoneId: null,
      ownerUserId: "",
      startDate: "",
    });
    expect(r).toEqual({
      projectId: ID,
      name: "Write the brief",
      description: null,
      clientNotes: null,
      parentTaskId: null,
      milestoneId: null,
      ownerUserId: null,
      priority: "medium",
      startDate: null,
      dueDate: null,
      visibility: "internal",
    });
  });

  it("refuses bad names, long descriptions, bad dates and unknown values", () => {
    const bad = [
      { name: "" },
      { name: "a".repeat(201) },
      { name: "<b>x</b>" },
      { name: "Tab\u0007bell" },
      { name: "Ok", description: "x".repeat(20_001) },
      { name: "Ok", description: "bad \u0000 char" },
      { name: "Ok", dueDate: "2027-02-30" },
      { name: "Ok", dueDate: "1949-12-31" },
      { name: "Ok", startDate: "2027-03-02", dueDate: "2027-03-01" },
      { name: "Ok", priority: "critical" },
      { name: "Ok", visibility: "public" },
      { name: "Ok", parentTaskId: "not-a-uuid" },
    ];
    for (const b of bad) {
      expect(
        createTaskSchema.safeParse({ projectId: ID, ...b }).success,
        JSON.stringify(b).slice(0, 80),
      ).toBe(false);
    }
  });

  it("accepts the limits", () => {
    expect(
      createTaskSchema.safeParse({
        projectId: ID,
        name: "a".repeat(200),
        description: "# Heading\n\n- item\n\tindented",
        startDate: "2027-03-01",
        dueDate: "2027-03-01",
        priority: "urgent",
        visibility: "client_visible",
      }).success,
    ).toBe(true);
    expect(
      createTaskSchema.safeParse({
        projectId: ID,
        name: "Ok",
        description: "x".repeat(20_000),
      }).success,
    ).toBe(true);
  });
});

describe("updateTaskSchema", () => {
  it("is partial and needs the version", () => {
    expect(updateTaskSchema.safeParse({ taskId: ID }).success).toBe(false);
    const r = updateTaskSchema.parse({ taskId: ID, expectedVersion: 3 });
    expect(r.name).toBeUndefined();
    expect(r.priority).toBeUndefined();
    // Optional ids and texts become null when absent; presentKeys() tells
    // the service which ones were really sent.
    expect(r.ownerUserId).toBeNull();
    expect(
      updateTaskSchema.safeParse({ taskId: ID, expectedVersion: 0 }).success,
    ).toBe(false);
  });
});

describe("listTasksSchema", () => {
  it("has safe defaults and bounds", () => {
    expect(listTasksSchema.parse({})).toMatchObject({
      archive: "current",
      level: "all",
      sort: "updatedAt",
      dir: "desc",
      page: 1,
    });
    expect(listTasksSchema.safeParse({ search: "x".repeat(101) }).success).toBe(
      false,
    );
    expect(listTasksSchema.safeParse({ page: 10_001 }).success).toBe(false);
    expect(listTasksSchema.safeParse({ sort: "description" }).success).toBe(
      false,
    );
    expect(listTasksSchema.safeParse({ due: "yesterday" }).success).toBe(false);
    expect(listTasksSchema.safeParse({ category: "done" }).success).toBe(false);
  });
});

describe("client notes", () => {
  const create = { projectId: ID, name: "Ok" };
  const update = { taskId: ID, expectedVersion: 1 };
  const schemas = [
    ["create", createTaskSchema, create],
    ["update", updateTaskSchema, update],
    ["notes only", setTaskClientNotesSchema, update],
  ] as const;

  it.each(schemas)("follow one rule: %s", (_name, schema, base) => {
    const parse = (clientNotes: unknown) =>
      schema.safeParse({ ...base, clientNotes });
    for (const [sent, stored] of [
      [" a\r\nb\t**c** ", "a\nb\t**c**"],
      ["x".repeat(10_000), "x".repeat(10_000)],
      ["", null],
      [" \n ", null],
      [null, null],
    ])
      expect(parse(sent).data?.clientNotes).toBe(stored);
    for (const bad of ["x".repeat(10_001), "a\u0000b", 5, {}])
      expect(parse(bad).success).toBe(false);
  });

  it("may be left out of the forms, but not of the notes-only change", () => {
    expect(createTaskSchema.parse(create).clientNotes).toBeNull();
    // updateTask ignores fields that were not sent (presentKeys).
    expect(updateTaskSchema.safeParse(update).success).toBe(true);
    for (const input of [update, { ...update, clientNotes: undefined }])
      expect(setTaskClientNotesSchema.safeParse(input).success).toBe(false);
  });
});

describe("milestone schemas", () => {
  it("validate name, description (10,000), due date and visibility", () => {
    expect(
      createMilestoneSchema.parse({ projectId: ID, name: " Launch " }),
    ).toEqual({
      projectId: ID,
      name: "Launch",
      description: null,
      dueDate: null,
      visibility: "internal",
    });
    expect(
      createMilestoneSchema.safeParse({
        projectId: ID,
        name: "Launch",
        description: "x".repeat(10_001),
      }).success,
    ).toBe(false);
    expect(
      updateMilestoneSchema.safeParse({
        milestoneId: ID,
        expectedVersion: 1,
        visibility: "secret",
      }).success,
    ).toBe(false);
  });

  it("status changes take a status and an optional confirmed count", () => {
    expect(
      changeMilestoneStatusSchema.safeParse({
        milestoneId: ID,
        expectedVersion: 1,
        status: "done",
      }).success,
    ).toBe(false);
    expect(
      changeMilestoneStatusSchema.safeParse({
        milestoneId: ID,
        expectedVersion: 1,
        status: "completed",
        confirmedOpenTasks: -1,
      }).success,
    ).toBe(false);
    expect(
      changeMilestoneStatusSchema.parse({
        milestoneId: ID,
        expectedVersion: 1,
        status: "completed",
        confirmedOpenTasks: 2,
      }).confirmedOpenTasks,
    ).toBe(2);
  });
});

describe("assignTaskSchema", () => {
  it("does not add to the team unless asked", () => {
    expect(assignTaskSchema.parse({ taskId: ID, userId: ID }).addToTeam).toBe(
      false,
    );
    expect(
      assignTaskSchema.safeParse({ taskId: ID, userId: "x" }).success,
    ).toBe(false);
  });
});
