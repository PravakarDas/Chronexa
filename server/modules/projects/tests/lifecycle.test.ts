// Project lifecycle: status changes, completion, cancellation, reopening,
// archive / restore, status history and read-only rules. Synthetic data.
import { asc, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db, pool } from "@/db";
import { companyToday, addDays } from "@/lib/company-time";
import {
  activateClient,
  archiveClient,
  deactivateClient,
  restoreClient,
} from "@/server/modules/clients/client-service";
import { addAssignment } from "@/server/modules/projects/assignment-service";
import {
  archiveProject,
  changeProjectStatus,
  restoreProject,
  setCompletionDate,
} from "@/server/modules/projects/lifecycle-service";
import { addLink } from "@/server/modules/projects/link-service";
import { setProjectPricing } from "@/server/modules/projects/pricing-service";
import {
  getProject,
  updateProject,
} from "@/server/modules/projects/project-service";
import { projectStatusChange } from "@/server/modules/projects/schema";
import { errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import {
  FULL,
  PROJECT_ACTIONS,
  PROJECT_FIELDS_EDIT,
  CLIENTS_ALL,
  employeeWith,
  makeProject,
  moveTo,
  projectAudit,
  projectRow,
  statusByLabel,
} from "./helpers";

let ctx: Awaited<ReturnType<typeof setupAccess>>;

beforeEach(async () => {
  await resetDatabase();
  ctx = await setupAccess();
});

async function history(projectId: string) {
  return db
    .select()
    .from(projectStatusChange)
    .where(eq(projectStatusChange.projectId, projectId))
    .orderBy(asc(projectStatusChange.changedAt), asc(projectStatusChange.id));
}

describe("status changes", () => {
  it("open → open → on hold, versioned, audited with labels and recorded in history", async () => {
    const me = await employeeWith(FULL);
    const { projectId } = await makeProject(me.actor);
    await moveTo(me.actor, projectId, "In Progress");
    await moveTo(me.actor, projectId, "On Hold");
    const r = await projectRow(projectId);
    expect(r.statusCategory).toBe("on_hold");
    expect(r.version).toBe(3);
    const audit = await projectAudit(projectId);
    expect(audit.map((a) => a.action)).toEqual([
      "project.created",
      "project.status_changed",
      "project.status_changed",
    ]);
    expect(audit[2].before).toMatchObject({ statusLabel: "In Progress" });
    expect(audit[2].after).toMatchObject({
      statusLabel: "On Hold",
      statusCategory: "on_hold",
    });
    // Creation and both changes are in the append-only history.
    expect((await history(projectId)).length).toBe(3);
  });

  it("refuses the current status, unknown and inactive statuses, and stale versions", async () => {
    const me = await employeeWith(FULL);
    const { projectId } = await makeProject(me.actor);
    const def = await statusByLabel("Not Started");
    expect(
      await errorCode(
        changeProjectStatus(me.actor, {
          projectId,
          expectedVersion: 1,
          statusId: def.id,
        }),
      ),
    ).toBe("CONFLICT");
    expect(
      await errorCode(
        changeProjectStatus(me.actor, {
          projectId,
          expectedVersion: 1,
          statusId: "00000000-0000-4000-8000-000000000000",
        }),
      ),
    ).toBe("CONFLICT");
    await moveTo(me.actor, projectId, "In Progress");
    const review = await statusByLabel("Under Review");
    expect(
      await errorCode(
        changeProjectStatus(me.actor, {
          projectId,
          expectedVersion: 1,
          statusId: review.id,
        }),
      ),
    ).toBe("CONFLICT");
  });

  it("completion: today by default (company time), earlier dates allowed, future refused", async () => {
    const me = await employeeWith(FULL);
    const a = await makeProject(me.actor);
    await moveTo(me.actor, a.projectId, "Completed");
    let r = await projectRow(a.projectId);
    expect(r.actualCompletionDate).toBe(companyToday());
    expect(r.completedAt).not.toBeNull();
    expect(r.completedBy).toBe(me.user.id);

    const b = await makeProject(me.actor);
    await moveTo(me.actor, b.projectId, "Completed", {
      completionDate: "2024-02-29",
    });
    expect((await projectRow(b.projectId)).actualCompletionDate).toBe(
      "2024-02-29",
    );

    const c = await makeProject(me.actor);
    const done = await statusByLabel("Completed");
    expect(
      await errorCode(
        changeProjectStatus(me.actor, {
          projectId: c.projectId,
          expectedVersion: 1,
          statusId: done.id,
          completionDate: addDays(companyToday(), 2),
        }),
      ),
    ).toBe("VALIDATION");
    // A completion date is only for completing.
    const prog = await statusByLabel("In Progress");
    expect(
      await errorCode(
        changeProjectStatus(me.actor, {
          projectId: c.projectId,
          expectedVersion: 1,
          statusId: prog.id,
          completionDate: "2024-01-01",
        }),
      ),
    ).toBe("VALIDATION");

    // Correcting the completion date.
    r = await projectRow(b.projectId);
    await setCompletionDate(me.actor, {
      projectId: b.projectId,
      expectedVersion: r.version,
      completionDate: "2024-03-01",
    });
    expect((await projectRow(b.projectId)).actualCompletionDate).toBe(
      "2024-03-01",
    );
    expect((await projectAudit(b.projectId)).at(-1)?.action).toBe(
      "project.completion_date_changed",
    );

    // Regression (completionDateSchema): the corrected date is required,
    // must be a real calendar date and cannot be in the future (Asia/Dhaka).
    r = await projectRow(b.projectId);
    for (const bad of [
      undefined,
      null,
      "",
      "   ",
      "2024-02-30",
      "01/03/2024",
      addDays(companyToday(), 1),
    ]) {
      expect(
        await errorCode(
          setCompletionDate(me.actor, {
            projectId: b.projectId,
            expectedVersion: r.version,
            completionDate: bad,
          }),
        ),
      ).toBe("VALIDATION");
    }
    expect(await projectRow(b.projectId)).toEqual(r);
    await setCompletionDate(me.actor, {
      projectId: b.projectId,
      expectedVersion: r.version,
      completionDate: ` ${companyToday()} `,
    });
    expect((await projectRow(b.projectId)).actualCompletionDate).toBe(
      companyToday(),
    );
  });

  it("no direct moves between completed and cancelled", async () => {
    const me = await employeeWith(FULL);
    const { projectId } = await makeProject(me.actor);
    const v = await moveTo(me.actor, projectId, "Completed");
    const cancelled = await statusByLabel("Cancelled");
    expect(
      await errorCode(
        changeProjectStatus(me.actor, {
          projectId,
          expectedVersion: v,
          statusId: cancelled.id,
        }),
      ),
    ).toBe("CONFLICT");
    // Also refused by the database for direct SQL.
    const err = await pool
      .query(
        `update project set status_id = $1, status_category = 'cancelled',
           actual_completion_date = null, completed_at = null, completed_by = null,
           cancelled_at = now()
         where id = $2`,
        [cancelled.id, projectId],
      )
      .catch((e: { code?: string; message: string }) => e);
    expect(err).toMatchObject({
      code: "23514",
      message: expect.stringMatching(/reopened before/),
    });
  });

  it("cancelling needs projects.cancel, with or without a reason (FORBIDDEN, nothing written)", async () => {
    // Holds the internal-notes field, so only the missing action can refuse.
    const noCancel = await employeeWith(
      [
        ...PROJECT_ACTIONS.filter(([k]) => k !== "projects.cancel"),
        ...PROJECT_FIELDS_EDIT,
        ...CLIENTS_ALL,
      ],
      "No Cancel",
    );
    const { projectId } = await makeProject(noCancel.actor);
    const cancelled = await statusByLabel("Cancelled");
    const before = await projectRow(projectId);
    for (const extra of [{}, { cancellationReason: "Budget" }]) {
      expect(
        await errorCode(
          changeProjectStatus(noCancel.actor, {
            projectId,
            expectedVersion: 1,
            statusId: cancelled.id,
            ...extra,
          }),
        ),
      ).toBe("FORBIDDEN");
    }
    expect(await projectRow(projectId)).toEqual(before);
    expect((await projectAudit(projectId)).map((a) => a.action)).not.toContain(
      "project.cancelled",
    );
  });

  it("a cancellation reason needs the internal-notes Edit field (FIELD_FORBIDDEN); without a reason the action is enough", async () => {
    const noNotes = await employeeWith(
      [...PROJECT_ACTIONS, ...CLIENTS_ALL],
      "No Notes",
    );
    const { projectId } = await makeProject(noNotes.actor);
    const cancelled = await statusByLabel("Cancelled");
    const before = await projectRow(projectId);
    expect(
      await errorCode(
        changeProjectStatus(noNotes.actor, {
          projectId,
          expectedVersion: 1,
          statusId: cancelled.id,
          cancellationReason: "Budget",
        }),
      ),
    ).toBe("FIELD_FORBIDDEN");
    expect(await projectRow(projectId)).toEqual(before);

    await changeProjectStatus(noNotes.actor, {
      projectId,
      expectedVersion: 1,
      statusId: cancelled.id,
    });
    const r = await projectRow(projectId);
    expect(r.statusCategory).toBe("cancelled");
    expect(r.cancellationReason).toBeNull();
  });

  it("cancels with every permission; the reason is stored but never audited or shown without Read", async () => {
    const full = await employeeWith(FULL);
    const noNotes = await employeeWith(
      [...PROJECT_ACTIONS, ...CLIENTS_ALL],
      "No Notes Reader",
    );
    const { projectId } = await makeProject(full.actor);
    const cancelled = await statusByLabel("Cancelled");
    await changeProjectStatus(full.actor, {
      projectId,
      expectedVersion: 1,
      statusId: cancelled.id,
      cancellationReason: "SECRET-REASON",
    });
    const r = await projectRow(projectId);
    expect(r.statusCategory).toBe("cancelled");
    expect(r.cancellationReason).toBe("SECRET-REASON");
    expect(r.cancelledBy).toBe(full.user.id);
    const audits = await projectAudit(projectId);
    expect(audits.at(-1)?.action).toBe("project.cancelled");
    expect(audits.at(-1)?.after).toMatchObject({
      cancellationReasonChanged: true,
    });
    expect(JSON.stringify(audits)).not.toContain("SECRET-REASON");
    // Readers without the field do not get the reason.
    expect(
      (await getProject(noNotes.actor, projectId)).cancellationReason,
    ).toBeUndefined();
  });
});

describe("reopening", () => {
  it("needs projects.reopen, clears the closing fields and keeps the history", async () => {
    const noReopen = await employeeWith(
      [
        ...PROJECT_ACTIONS.filter(([k]) => k !== "projects.reopen"),
        ...CLIENTS_ALL,
      ],
      "No Reopen",
    );
    const { projectId } = await makeProject(noReopen.actor);
    const v = await moveTo(noReopen.actor, projectId, "Completed", {
      completionDate: "2024-01-10",
    });
    const prog = await statusByLabel("In Progress");
    expect(
      await errorCode(
        changeProjectStatus(noReopen.actor, {
          projectId,
          expectedVersion: v,
          statusId: prog.id,
        }),
      ),
    ).toBe("FORBIDDEN");

    const me = await employeeWith(FULL);
    await changeProjectStatus(me.actor, {
      projectId,
      expectedVersion: v,
      statusId: prog.id,
    });
    const r = await projectRow(projectId);
    expect(r.statusCategory).toBe("open");
    expect(r.actualCompletionDate).toBeNull();
    expect(r.completedAt).toBeNull();
    expect(r.completedBy).toBeNull();
    const last = (await projectAudit(projectId)).at(-1);
    expect(last?.action).toBe("project.reopened");
    expect(last?.before).toMatchObject({ actualCompletionDate: "2024-01-10" });

    const h = await history(projectId);
    const completion = h.find((x) => x.toCategory === "completed");
    expect(completion?.actualCompletionDate).toBe("2024-01-10");
    expect(h.at(-1)?.toCategory).toBe("open");
  });

  it("an inactive client must be activated first; an archived client blocks everything", async () => {
    const me = await employeeWith(FULL);
    const { projectId, clientId } = await makeProject(me.actor);
    const v = await moveTo(me.actor, projectId, "Cancelled");
    await deactivateClient(me.actor, { clientId, expectedVersion: 1 });
    const prog = await statusByLabel("In Progress");
    expect(
      await errorCode(
        changeProjectStatus(me.actor, {
          projectId,
          expectedVersion: v,
          statusId: prog.id,
        }),
      ),
    ).toBe("CONFLICT");
    expect((await getProject(me.actor, projectId)).allowed.reopen).toBe(false);

    await activateClient(me.actor, { clientId, expectedVersion: 2 });
    await changeProjectStatus(me.actor, {
      projectId,
      expectedVersion: v,
      statusId: prog.id,
    });
  });
});

describe("archive and restore", () => {
  it("only closed projects can be archived; archived projects and children are read-only until restored", async () => {
    const me = await employeeWith(FULL);
    const other = await employeeWith([["projects.view", "own"]], "Team Member");
    const { projectId } = await makeProject(me.actor);
    expect(
      await errorCode(
        archiveProject(me.actor, { projectId, expectedVersion: 1 }),
      ),
    ).toBe("CONFLICT");
    await moveTo(me.actor, projectId, "On Hold");
    expect(
      await errorCode(
        archiveProject(me.actor, { projectId, expectedVersion: 2 }),
      ),
    ).toBe("CONFLICT");

    const v = await moveTo(me.actor, projectId, "Completed");
    const archived = await archiveProject(me.actor, {
      projectId,
      expectedVersion: v,
    });
    const av = archived.version;

    expect(
      await errorCode(
        updateProject(me.actor, {
          projectId,
          expectedVersion: av,
          name: "Nope",
        }),
      ),
    ).toBe("CONFLICT");
    expect(
      await errorCode(
        addAssignment(me.actor, { projectId, userId: other.user.id }),
      ),
    ).toBe("CONFLICT");
    expect(
      await errorCode(
        addLink(me.actor, {
          projectId,
          title: "Doc",
          url: "https://example.test",
          visibility: "internal",
        }),
      ),
    ).toBe("CONFLICT");
    expect(
      await errorCode(
        setProjectPricing(me.actor, {
          projectId,
          expectedPricingVersion: null,
          pricingModel: "fixed",
          currencyCode: "USD",
          agreedAmount: "10",
        }),
      ),
    ).toBe("CONFLICT");
    const prog = await statusByLabel("In Progress");
    expect(
      await errorCode(
        changeProjectStatus(me.actor, {
          projectId,
          expectedVersion: av,
          statusId: prog.id,
        }),
      ),
    ).toBe("CONFLICT");
    const detail = await getProject(me.actor, projectId);
    expect(detail.allowed).toMatchObject({
      update: false,
      manageLinks: false,
      manageAssignments: false,
      restore: true,
    });

    const restored = await restoreProject(me.actor, {
      projectId,
      expectedVersion: av,
    });
    expect((await projectRow(projectId)).statusCategory).toBe("completed");
    await addLink(me.actor, {
      projectId,
      title: "Doc",
      url: "https://example.test",
      visibility: "internal",
    });
    expect(restored.version).toBe(av + 1);
  });

  it("all projects of an archived client are read-only, including restore, until the client is restored", async () => {
    const me = await employeeWith(FULL);
    const { projectId, clientId } = await makeProject(me.actor);
    const v = await moveTo(me.actor, projectId, "Completed");
    await archiveClient(me.actor, { clientId, expectedVersion: 1 });
    expect(
      await errorCode(
        updateProject(me.actor, {
          projectId,
          expectedVersion: v,
          name: "Nope",
        }),
      ),
    ).toBe("CONFLICT");
    expect(
      await errorCode(
        archiveProject(me.actor, { projectId, expectedVersion: v }),
      ),
    ).toBe("CONFLICT");
    const d = await getProject(me.actor, projectId);
    expect(d.clientArchived).toBe(true);
    expect(d.allowed).toMatchObject({
      update: false,
      archive: false,
      restore: false,
      reopen: false,
    });

    await restoreClient(me.actor, { clientId, expectedVersion: 2 });
    await updateProject(me.actor, {
      projectId,
      expectedVersion: v,
      name: "Allowed again",
    });
  });

  it("a client with open or on-hold projects cannot be archived (generic message)", async () => {
    const me = await employeeWith(FULL);
    const { projectId, clientId } = await makeProject(me.actor, {
      name: "Hidden Name",
    });
    await moveTo(me.actor, projectId, "On Hold");
    try {
      await archiveClient(ctx.superAdmin, { clientId, expectedVersion: 1 });
      expect.unreachable();
    } catch (e) {
      const msg = (e as Error).message;
      expect(msg).toMatch(/open projects/);
      expect(msg).not.toContain("Hidden Name");
    }
    await moveTo(me.actor, projectId, "Cancelled");
    await archiveClient(ctx.superAdmin, { clientId, expectedVersion: 1 });
  });
});
