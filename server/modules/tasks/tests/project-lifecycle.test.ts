// Project lifecycle and tasks (T8, D8, C5): completing a project is refused
// while open tasks or open milestones remain; cancelling needs a
// confirmation of the current unfinished work and then cancels it in the
// same transaction; closed projects keep tasks and milestones read-only and
// reopening makes them editable again (without reopening them).
// Privacy (2026-12-18): exact counts only for viewers who can see all the
// unfinished work; everyone else (no task permission, narrow task scope,
// Tasks disabled) gets generic messages and an opaque confirmation token
// bound to the actor, project, version, target status and affected records.
// Synthetic data only.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import { setModuleEnabled } from "@/server/modules/access/module-service";
import { changeMilestoneStatus } from "@/server/modules/tasks/milestone-service";
import {
  PROJECT_CANCEL_CONFIRM_MESSAGE,
  PROJECT_CANCEL_COUNT_CHANGED_MESSAGE,
  PROJECT_CANCEL_GENERIC_MESSAGE,
  PROJECT_CANCEL_STALE_MESSAGE,
  PROJECT_COMPLETE_GENERIC_MESSAGE,
  PROJECT_COMPLETE_OPEN_WORK_MESSAGE,
} from "@/server/modules/tasks/lifecycle-service";
import { updateTask } from "@/server/modules/tasks/task-service";
import { actorOf, errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { releaseConnections } from "@/test/locks";
import { FULL, moveTo, projectRow } from "../../projects/tests/helpers";
import {
  cancelTask,
  completeTask,
  insertMilestone,
  insertTask,
  setMilestoneStatus,
} from "./helpers";
import {
  auditOf,
  employeeWith,
  makeProject,
  milestoneOf,
  onTeam,
  serviceWorld,
  taskOf,
  tasksAt,
} from "./service-helpers";

let w: Awaited<ReturnType<typeof serviceWorld>>;
let ctx: Awaited<ReturnType<typeof setupAccess>>;

async function refusal(p: Promise<unknown>) {
  try {
    await p;
  } catch (e) {
    const err = e as {
      code: string;
      message: string;
      details?: Record<string, unknown>;
    };
    return { code: err.code, message: err.message, details: err.details };
  }
  throw new Error("Expected a refusal");
}

beforeEach(async () => {
  await resetDatabase();
  ctx = await setupAccess();
  w = await serviceWorld();
});

afterEach(async () => {
  await releaseConnections();
});

describe("completing a project", () => {
  it("is refused while an open or on-hold task or an open milestone remains", async () => {
    const t = await insertTask(pool, w.projectId, w.boss.user.id, {
      status: "Blocked",
    });
    const m = await insertMilestone(pool, w.projectId);
    const err = await refusal(
      moveTo(w.boss.actor, w.projectId, "Completed", {
        completionDate: "2026-12-01",
      }),
    );
    expect(err).toMatchObject({
      code: "CONFLICT",
      message: PROJECT_COMPLETE_OPEN_WORK_MESSAGE,
    });
    expect(err.details).toMatchObject({ openTasks: 1, openMilestones: 1 });
    expect((await projectRow(w.projectId)).statusCategory).toBe("open");

    await completeTask(pool, t);
    await setMilestoneStatus(pool, m, "completed");
    await moveTo(w.boss.actor, w.projectId, "Completed", {
      completionDate: "2026-12-01",
    });
    expect((await projectRow(w.projectId)).statusCategory).toBe("completed");
  });
});

describe("cancelling a project with open work", () => {
  it("without confirmation: refused, counts returned, nothing changed", async () => {
    const t = await insertTask(pool, w.projectId, w.boss.user.id);
    const m = await insertMilestone(pool, w.projectId);
    const before = await projectRow(w.projectId);
    const err = await refusal(moveTo(w.boss.actor, w.projectId, "Cancelled"));
    expect(err).toMatchObject({
      code: "CONFLICT",
      message: PROJECT_CANCEL_CONFIRM_MESSAGE,
    });
    expect(err.details).toMatchObject({
      openTasks: 1,
      openMilestones: 1,
      needsConfirmation: true,
    });
    expect(typeof err.details?.confirmationToken).toBe("string");
    expect((await projectRow(w.projectId)).version).toBe(before.version);
    expect((await taskOf(t)).statusCategory).toBe("open");
    expect((await milestoneOf(m)).status).toBe("open");
  });

  it("with stale counts: refused with the current counts", async () => {
    await insertTask(pool, w.projectId, w.boss.user.id);
    await insertTask(pool, w.projectId, w.boss.user.id);
    const err = await refusal(
      moveTo(w.boss.actor, w.projectId, "Cancelled", {
        confirmedOpenTasks: 1,
        confirmedOpenMilestones: 0,
      }),
    );
    expect(err).toMatchObject({
      code: "CONFLICT",
      message: PROJECT_CANCEL_COUNT_CHANGED_MESSAGE,
    });
    expect(err.details).toMatchObject({ openTasks: 2, openMilestones: 0 });
    expect((await projectRow(w.projectId)).statusCategory).toBe("open");
  });

  it("confirmed: cancels only open tasks and milestones, in one transaction, with audit", async () => {
    const open = await insertTask(pool, w.projectId, w.boss.user.id);
    const held = await insertTask(pool, w.projectId, w.boss.user.id, {
      status: "Blocked",
    });
    const done = await insertTask(pool, w.projectId, w.boss.user.id);
    await completeTask(pool, done);
    const gone = await insertTask(pool, w.projectId, w.boss.user.id);
    await cancelTask(pool, gone);
    const m1 = await insertMilestone(pool, w.projectId);
    const m2 = await insertMilestone(pool, w.projectId);
    await setMilestoneStatus(pool, m2, "completed");

    await moveTo(w.boss.actor, w.projectId, "Cancelled", {
      confirmedOpenTasks: 2,
      confirmedOpenMilestones: 1,
    });
    expect((await projectRow(w.projectId)).statusCategory).toBe("cancelled");
    for (const id of [open, held]) {
      expect((await taskOf(id)).statusCategory).toBe("cancelled");
      expect((await auditOf("task", id)).at(-1)?.after).toMatchObject({
        cause: "project_cancelled",
      });
    }
    expect((await taskOf(done)).statusCategory).toBe("completed");
    expect(await auditOf("task", done)).toEqual([]);
    expect((await milestoneOf(m1)).status).toBe("cancelled");
    expect((await milestoneOf(m2)).status).toBe("completed");
    const pa = (await auditOf("project", w.projectId)).at(-1);
    expect(pa?.action).toBe("project.cancelled");
    // A marker only: project activity readers may not see the tasks.
    expect(pa?.after).toMatchObject({ cancelledOpenWork: true });
    expect(pa?.after).not.toHaveProperty("cancelledTasks");
    expect(pa?.after).not.toHaveProperty("cancelledMilestones");
  });

  it("without open work needs no confirmation", async () => {
    const done = await insertTask(pool, w.projectId, w.boss.user.id);
    await completeTask(pool, done);
    await moveTo(w.boss.actor, w.projectId, "Cancelled");
    expect((await projectRow(w.projectId)).statusCategory).toBe("cancelled");
  });
});

// ------------------------------------------------ privacy of unfinished work

/** The details' keys of a generic answer: nothing countable. */
const GENERIC_KEYS = [
  "confirmationToken",
  "needsConfirmation",
  "unfinishedWork",
];

async function tokenFrom(p: Promise<unknown>): Promise<string> {
  const err = await refusal(p);
  const token = err.details?.confirmationToken;
  if (typeof token !== "string")
    throw new Error(`No confirmation token: ${err.message}`);
  return token;
}

async function makeSecondProject(): Promise<string> {
  return (await makeProject(w.boss.actor)).projectId;
}

/** A project manager with the Projects (and Clients) permissions only. */
async function projectManager(
  extra: ReadonlyArray<
    readonly [string, "own" | "assigned" | "all" | null]
  > = [],
) {
  return employeeWith([...FULL, ...extra], "Synthetic Project Manager");
}

describe("privacy of unfinished work", () => {
  it("a project manager without task permissions gets generic answers and can still cancel", async () => {
    const pm = await projectManager();
    const t = await insertTask(pool, w.projectId, w.boss.user.id);
    const m = await insertMilestone(pool, w.projectId);

    const done = await refusal(
      moveTo(pm.actor, w.projectId, "Completed", {
        completionDate: "2026-12-01",
      }),
    );
    expect(done).toMatchObject({
      code: "CONFLICT",
      message: PROJECT_COMPLETE_GENERIC_MESSAGE,
    });
    expect(done.details).toEqual({ unfinishedWork: true });

    const ask = await refusal(moveTo(pm.actor, w.projectId, "Cancelled"));
    expect(ask).toMatchObject({
      code: "CONFLICT",
      message: PROJECT_CANCEL_GENERIC_MESSAGE,
    });
    expect(Object.keys(ask.details ?? {}).sort()).toEqual(GENERIC_KEYS);
    expect(JSON.stringify(ask)).not.toContain(t);
    expect(JSON.stringify(ask)).not.toContain(m);

    // Guessing the counts is not a confirmation, even when right.
    const guess = await refusal(
      moveTo(pm.actor, w.projectId, "Cancelled", {
        confirmedOpenTasks: 1,
        confirmedOpenMilestones: 1,
      }),
    );
    expect(guess.message).toBe(PROJECT_CANCEL_STALE_MESSAGE);
    expect(Object.keys(guess.details ?? {}).sort()).toEqual(GENERIC_KEYS);
    expect((await projectRow(w.projectId)).statusCategory).toBe("open");

    await moveTo(pm.actor, w.projectId, "Cancelled", {
      cancellationConfirmation: ask.details?.confirmationToken,
    });
    expect((await projectRow(w.projectId)).statusCategory).toBe("cancelled");
    expect((await taskOf(t)).statusCategory).toBe("cancelled");
    expect((await milestoneOf(m)).status).toBe("cancelled");
    const pa = (await auditOf("project", w.projectId)).at(-1);
    expect(pa?.after).toMatchObject({ cancelledOpenWork: true });
    expect(JSON.stringify(pa)).not.toMatch(
      /cancelledTasks|cancelledMilestones/,
    );
  });

  it("a narrow task scope sees exact counts only when every open task is visible", async () => {
    const pm = await projectManager(tasksAt("own"));
    await onTeam(w.projectId, pm.user.id);
    const mine = await insertTask(pool, w.projectId, pm.user.id);
    await insertMilestone(pool, w.projectId);

    const exact = await refusal(moveTo(pm.actor, w.projectId, "Cancelled"));
    expect(exact.message).toBe(PROJECT_CANCEL_CONFIRM_MESSAGE);
    expect(exact.details).toMatchObject({ openTasks: 1, openMilestones: 1 });

    const hidden = await insertTask(pool, w.projectId, w.boss.user.id);
    const generic = await refusal(moveTo(pm.actor, w.projectId, "Cancelled"));
    expect(generic.message).toBe(PROJECT_CANCEL_GENERIC_MESSAGE);
    expect(Object.keys(generic.details ?? {}).sort()).toEqual(GENERIC_KEYS);
    expect(JSON.stringify(generic)).not.toContain(hidden);
    const done = await refusal(
      moveTo(pm.actor, w.projectId, "Completed", {
        completionDate: "2026-12-01",
      }),
    );
    expect(done.message).toBe(PROJECT_COMPLETE_GENERIC_MESSAGE);

    // The exact counts (1 task, 1 milestone) no longer confirm anything.
    expect(
      (
        await refusal(
          moveTo(pm.actor, w.projectId, "Cancelled", {
            confirmedOpenTasks: 1,
            confirmedOpenMilestones: 1,
          }),
        )
      ).message,
    ).toBe(PROJECT_CANCEL_STALE_MESSAGE);
    expect((await taskOf(mine)).statusCategory).toBe("open");

    await moveTo(pm.actor, w.projectId, "Cancelled", {
      cancellationConfirmation: generic.details?.confirmationToken,
    });
    for (const id of [mine, hidden])
      expect((await taskOf(id)).statusCategory).toBe("cancelled");
  });

  it("Super Admin sees exact counts", async () => {
    await insertTask(pool, w.projectId, w.boss.user.id);
    await insertTask(pool, w.projectId, w.boss.user.id);
    const err = await refusal(moveTo(ctx.superAdmin, w.projectId, "Cancelled"));
    expect(err.message).toBe(PROJECT_CANCEL_CONFIRM_MESSAGE);
    expect(err.details).toMatchObject({ openTasks: 2, openMilestones: 0 });
    await moveTo(ctx.superAdmin, w.projectId, "Cancelled", {
      confirmedOpenTasks: 2,
      confirmedOpenMilestones: 0,
    });
    expect((await projectRow(w.projectId)).statusCategory).toBe("cancelled");
  });

  it("with Tasks disabled, completion stays blocked and cancellation works with the generic confirmation", async () => {
    const t = await insertTask(pool, w.projectId, w.boss.user.id);
    await setModuleEnabled(ctx.superAdmin, {
      moduleKey: "tasks",
      enabled: false,
    });
    try {
      const sa = await actorOf(ctx.users.superAdmin.id);
      for (const who of [sa, w.boss.actor]) {
        const done = await refusal(
          moveTo(who, w.projectId, "Completed", {
            completionDate: "2026-12-01",
          }),
        );
        expect(done.message).toBe(PROJECT_COMPLETE_GENERIC_MESSAGE);
        expect(done.details).toEqual({ unfinishedWork: true });
      }
      const ask = await refusal(moveTo(w.boss.actor, w.projectId, "Cancelled"));
      expect(ask.message).toBe(PROJECT_CANCEL_GENERIC_MESSAGE);
      expect(Object.keys(ask.details ?? {}).sort()).toEqual(GENERIC_KEYS);
      await moveTo(w.boss.actor, w.projectId, "Cancelled", {
        cancellationConfirmation: ask.details?.confirmationToken,
      });
    } finally {
      await setModuleEnabled(ctx.superAdmin, {
        moduleKey: "tasks",
        enabled: true,
      });
    }
    expect((await projectRow(w.projectId)).statusCategory).toBe("cancelled");
    expect((await taskOf(t)).statusCategory).toBe("cancelled");
  });

  it("a stale confirmation is refused with a fresh one and changes nothing", async () => {
    const pm = await projectManager();
    const first = await insertTask(pool, w.projectId, w.boss.user.id);
    const token = await tokenFrom(moveTo(pm.actor, w.projectId, "Cancelled"));

    // The unfinished work changes: a new task, then one closed.
    const added = await insertTask(pool, w.projectId, w.boss.user.id);
    const stale = await refusal(
      moveTo(pm.actor, w.projectId, "Cancelled", {
        cancellationConfirmation: token,
      }),
    );
    expect(stale).toMatchObject({
      code: "CONFLICT",
      message: PROJECT_CANCEL_STALE_MESSAGE,
    });
    expect(Object.keys(stale.details ?? {}).sort()).toEqual(GENERIC_KEYS);
    expect(stale.details?.confirmationToken).not.toBe(token);
    for (const id of [first, added])
      expect((await taskOf(id)).statusCategory).toBe("open");
    expect((await projectRow(w.projectId)).statusCategory).toBe("open");

    const fresh = stale.details?.confirmationToken as string;
    await completeTask(pool, added);
    expect(
      (
        await refusal(
          moveTo(pm.actor, w.projectId, "Cancelled", {
            cancellationConfirmation: fresh,
          }),
        )
      ).message,
    ).toBe(PROJECT_CANCEL_STALE_MESSAGE);

    // A project change (new version) also invalidates it.
    const again = await tokenFrom(moveTo(pm.actor, w.projectId, "Cancelled"));
    await pool.query(
      "update project set name = name || ' (edited)', version = version + 1 where id = $1",
      [w.projectId],
    );
    expect(
      (
        await refusal(
          moveTo(pm.actor, w.projectId, "Cancelled", {
            cancellationConfirmation: again,
          }),
        )
      ).message,
    ).toBe(PROJECT_CANCEL_STALE_MESSAGE);
    expect((await taskOf(first)).statusCategory).toBe("open");
  });

  it("a tampered or borrowed confirmation is refused", async () => {
    const pm = await projectManager();
    const other = await projectManager();
    await insertTask(pool, w.projectId, w.boss.user.id);
    const token = await tokenFrom(moveTo(pm.actor, w.projectId, "Cancelled"));
    const [v, issued, nonce, mac] = token.split(".");
    const flip = (x: string) =>
      x.endsWith("A") ? `${x.slice(0, -1)}B` : `${x.slice(0, -1)}A`;
    for (const bad of [
      `${v}.${issued}.${nonce}.${flip(mac)}`,
      `${v}.${issued}.${flip(nonce)}.${mac}`,
      `${v}.${(Number.parseInt(issued, 36) + 1000).toString(36)}.${nonce}.${mac}`,
      `c0.${issued}.${nonce}.${mac}`,
      `${token}.extra`,
      "not-a-token",
    ]) {
      const err = await refusal(
        moveTo(pm.actor, w.projectId, "Cancelled", {
          cancellationConfirmation: bad,
        }),
      );
      expect(err.message, bad).toBe(PROJECT_CANCEL_STALE_MESSAGE);
    }
    // Bound to the actor: another manager cannot use it.
    expect(
      (
        await refusal(
          moveTo(other.actor, w.projectId, "Cancelled", {
            cancellationConfirmation: token,
          }),
        )
      ).message,
    ).toBe(PROJECT_CANCEL_STALE_MESSAGE);
    // Bound to the project.
    const second = await makeSecondProject();
    await insertTask(pool, second, w.boss.user.id);
    expect(
      (
        await refusal(
          moveTo(pm.actor, second, "Cancelled", {
            cancellationConfirmation: token,
          }),
        )
      ).message,
    ).toBe(PROJECT_CANCEL_STALE_MESSAGE);
    // Bound to the operation and target status: "On Hold" is not a cancellation.
    expect(
      await errorCode(
        moveTo(pm.actor, w.projectId, "On Hold", {
          cancellationConfirmation: token,
        }),
      ),
    ).toBe("OK");
    expect((await projectRow(w.projectId)).statusCategory).toBe("on_hold");
    expect(
      (
        await refusal(
          moveTo(pm.actor, w.projectId, "Cancelled", {
            cancellationConfirmation: token,
          }),
        )
      ).message,
    ).toBe(PROJECT_CANCEL_STALE_MESSAGE);
  });

  it("permissions are checked again on confirmation", async () => {
    const pm = await projectManager();
    const t = await insertTask(pool, w.projectId, w.boss.user.id);
    const token = await tokenFrom(moveTo(pm.actor, w.projectId, "Cancelled"));
    await pool.query(
      "delete from role_permission where role_id = $1 and permission_key = 'projects.cancel'",
      [pm.roleId],
    );
    // The actor object still carries the old grant; the service re-reads it.
    expect(
      await errorCode(
        moveTo(pm.actor, w.projectId, "Cancelled", {
          cancellationConfirmation: token,
        }),
      ),
    ).toBe("FORBIDDEN");
    expect((await taskOf(t)).statusCategory).toBe("open");
    expect((await projectRow(w.projectId)).statusCategory).toBe("open");

    // Losing tasks.view between the question and the answer: counts no
    // longer confirm, the token still does (it never depended on it).
    const boss2 = await projectManager(tasksAt("all"));
    const exact = await refusal(moveTo(boss2.actor, w.projectId, "Cancelled"));
    expect(exact.details).toMatchObject({ openTasks: 1 });
    await pool.query(
      "delete from role_permission where role_id = $1 and permission_key like 'tasks.%'",
      [boss2.roleId],
    );
    expect(
      (
        await refusal(
          moveTo(boss2.actor, w.projectId, "Cancelled", {
            confirmedOpenTasks: 1,
            confirmedOpenMilestones: 0,
          }),
        )
      ).message,
    ).toBe(PROJECT_CANCEL_STALE_MESSAGE);
    await moveTo(boss2.actor, w.projectId, "Cancelled", {
      cancellationConfirmation: exact.details?.confirmationToken,
    });
    expect((await taskOf(t)).statusCategory).toBe("cancelled");
  });

  it("is atomic: a failure after the confirmation changes nothing", async () => {
    const pm = await projectManager();
    const t = await insertTask(pool, w.projectId, w.boss.user.id);
    const m = await insertMilestone(pool, w.projectId);
    const token = await tokenFrom(moveTo(pm.actor, w.projectId, "Cancelled"));
    // The cascade cancels the task first, then fails on the milestone
    // (its version cannot be incremented past the integer maximum).
    await pool.query(
      "update milestone set version = 2147483647 where id = $1",
      [m],
    );
    await expect(
      moveTo(pm.actor, w.projectId, "Cancelled", {
        cancellationConfirmation: token,
      }),
    ).rejects.toBeDefined();
    expect((await taskOf(t)).statusCategory).toBe("open");
    expect((await milestoneOf(m)).status).toBe("open");
    expect((await projectRow(w.projectId)).statusCategory).toBe("open");
    expect(await auditOf("milestone", m)).toEqual([]);
    expect(await auditOf("task", t)).toEqual([]);
  });
});

describe("closed and reopened projects", () => {
  it("keeps tasks and milestones read-only while closed; reopening makes them editable", async () => {
    const t = await insertTask(pool, w.projectId, w.boss.user.id);
    const m = await insertMilestone(pool, w.projectId);
    await moveTo(w.boss.actor, w.projectId, "Cancelled", {
      confirmedOpenTasks: 1,
      confirmedOpenMilestones: 1,
    });

    const task = await taskOf(t);
    expect(
      await errorCode(
        updateTask(w.boss.actor, {
          taskId: t,
          expectedVersion: task.version,
          name: "Renamed",
        }),
      ),
    ).toBe("CONFLICT");
    const ms = await milestoneOf(m);
    expect(
      await errorCode(
        changeMilestoneStatus(w.boss.actor, {
          milestoneId: m,
          expectedVersion: ms.version,
          status: "open",
        }),
      ),
    ).toBe("CONFLICT");

    await moveTo(w.boss.actor, w.projectId, "In Progress");
    // Reopening the project does not reopen its tasks or milestones.
    expect((await taskOf(t)).statusCategory).toBe("cancelled");
    expect((await milestoneOf(m)).status).toBe("cancelled");
    const again = await taskOf(t);
    expect(
      await errorCode(
        updateTask(w.boss.actor, {
          taskId: t,
          expectedVersion: again.version,
          name: "Renamed",
        }),
      ),
    ).toBe("OK");
  });
});
