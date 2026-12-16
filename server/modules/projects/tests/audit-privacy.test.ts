// Review findings L1 and L3 (approved fixes, 2026-12-16).
// L1: link titles and URLs are never written to new audit entries and are
//     removed on read from older entries (project activity, global audit
//     list, CSV). Stored entries are never changed (append-only).
// L3: the client id in project audit payloads is shown only to readers who
//     can see that client; others cannot learn which projects share a
//     client. Synthetic data.
import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/db";
import { auditLog } from "@/server/core/audit/schema";
import { writeAudit } from "@/server/core/audit/write";
import {
  exportAuditCsv,
  listAuditEntries,
} from "@/server/modules/audit/service";
import { listProjectActivity } from "@/server/modules/projects/activity-service";
import { addAssignment } from "@/server/modules/projects/assignment-service";
import { duplicateProject } from "@/server/modules/projects/duplicate-service";
import {
  addLink,
  removeLink,
  updateLink,
} from "@/server/modules/projects/link-service";
import { setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import {
  FULL,
  PROJECT_ACTIONS,
  blob,
  employeeWith,
  makeClient,
  makeProject,
  projectAudit,
} from "./helpers";

let boss: Awaited<ReturnType<typeof employeeWith>>;

beforeEach(async () => {
  await resetDatabase();
  await setupAccess();
  boss = await employeeWith(
    [...FULL, ["audit.view", "all"], ["audit.export", "all"]],
    "Audit Boss",
  );
});

const TOKEN = "SECRETTOKEN9f3a";
const TITLE = "Confidential Title 51c2";
const URL1 = `https://files.example.test/share?token=${TOKEN}#frag-${TOKEN}`;
const URL2 = `https://user-free.example.test/doc/${TOKEN}2`;

/** Everything a reader can get: activity, global list and CSV. */
async function everything(
  actor: Parameters<typeof listAuditEntries>[0],
  projectId: string,
) {
  const activity = await listProjectActivity(actor, { projectId });
  const list = await listAuditEntries(actor, {
    entityType: "project",
    entityId: projectId,
  });
  const csv = await exportAuditCsv(actor, {
    entityType: "project",
    entityId: projectId,
  });
  return { activity, list, csv, text: blob(activity) + blob(list) + csv.csv };
}

describe("L1: link titles and URLs are not in audit history", () => {
  it("new link events store only the link id, visibility and change markers", async () => {
    const { projectId } = await makeProject(boss.actor);
    const { linkId } = await addLink(boss.actor, {
      projectId,
      title: TITLE,
      url: URL1,
      visibility: "internal",
    });
    const { version } = await updateLink(boss.actor, {
      linkId,
      expectedVersion: 1,
      title: `${TITLE} v2`,
      url: URL2,
      visibility: "client_visible",
    });
    await removeLink(boss.actor, { linkId, expectedVersion: version });

    const stored = (await projectAudit(projectId)).filter((a) =>
      a.action.startsWith("project.link_"),
    );
    expect(stored.map((a) => a.action)).toEqual([
      "project.link_added",
      "project.link_updated",
      "project.link_removed",
    ]);
    expect(stored[0].after).toEqual({ linkId, visibility: "internal" });
    expect(stored[1].before).toEqual({ linkId, visibility: "internal" });
    expect(stored[1].after).toEqual({
      linkId,
      titleChanged: true,
      urlChanged: true,
      visibility: "client_visible",
    });
    expect(stored[2].before).toEqual({ linkId, visibility: "client_visible" });
    // Raw stored rows: no title, URL, token, fragment or path.
    const raw = blob(stored);
    for (const secret of [
      TOKEN,
      TITLE,
      "files.example.test",
      "user-free.example.test",
      "frag-",
    ]) {
      expect(raw).not.toContain(secret);
    }
    // Nor anything a reader receives.
    const seen = await everything(boss.actor, projectId);
    expect(seen.text).not.toContain(TOKEN);
    expect(seen.text).not.toContain(TITLE);
    expect(seen.text).toContain(linkId);
  });

  it("duplicating a project with links records only a count", async () => {
    const { projectId, clientId } = await makeProject(boss.actor);
    await addLink(boss.actor, {
      projectId,
      title: TITLE,
      url: URL1,
      visibility: "internal",
    });
    const r = await duplicateProject(boss.actor, {
      sourceProjectId: projectId,
      clientId,
      name: "Copy",
      copy: ["links"],
    });
    const created = await projectAudit(r.projectId);
    expect(created.at(-1)?.after).toMatchObject({ linkCount: 1 });
    expect(blob(created)).not.toContain(TOKEN);
    expect(blob(created)).not.toContain(TITLE);
    expect((await everything(boss.actor, r.projectId)).text).not.toContain(
      TOKEN,
    );
  });

  it("older entries that stored titles and URLs are redacted on read and left unchanged in storage", async () => {
    const { projectId } = await makeProject(boss.actor);
    const legacy = {
      linkId: "00000000-0000-4000-8000-0000000000aa",
      title: TITLE,
      url: URL1,
      visibility: "internal",
    };
    await writeAudit(db, {
      actorUserId: boss.user.id,
      actorType: "employee",
      action: "project.link_added",
      entityType: "project",
      entityId: projectId,
      after: legacy,
    });
    await writeAudit(db, {
      actorUserId: boss.user.id,
      actorType: "employee",
      action: "project.link_updated",
      entityType: "project",
      entityId: projectId,
      before: { linkId: legacy.linkId, title: "Old", url: URL1 },
      after: { linkId: legacy.linkId, title: TITLE, url: URL2 },
    });

    const seen = await everything(boss.actor, projectId);
    expect(seen.text).not.toContain(TOKEN);
    expect(seen.text).not.toContain(TITLE);
    const added = seen.activity.rows.find(
      (r) => r.action === "project.link_added",
    );
    expect(added?.after).toEqual({
      linkId: legacy.linkId,
      visibility: "internal",
    });
    const listed = seen.list.rows.find(
      (r) => r.action === "project.link_updated",
    );
    expect(listed?.before).toEqual({ linkId: legacy.linkId });
    expect(listed?.after).toEqual({ linkId: legacy.linkId });

    // Storage is append-only and untouched.
    const stored = await db
      .select({ after: auditLog.after })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityId, projectId),
          eq(auditLog.action, "project.link_added"),
        ),
      );
    expect(stored[0].after).toEqual(legacy);
  });
});

describe("L3: client ids in project audit payloads follow client access", () => {
  const readerGrants = [
    ...PROJECT_ACTIONS,
    ["audit.view", "all"],
    ["audit.export", "all"],
  ] as const;

  async function setup() {
    const owner = await employeeWith(
      [...readerGrants, ["clients.view", "own"]],
      "Client Owner Reader",
    );
    const { clientId } = await makeClient(boss.actor, {
      name: "Audited Client",
      ownerUserId: owner.user.id,
    });
    const { projectId } = await makeProject(boss.actor, { clientId });
    // Every stored creation entry carries the client id (unchanged rule).
    expect(blob(await projectAudit(projectId))).toContain(clientId);
    return { owner, clientId, projectId };
  }

  it("readers without access to the client never receive its id", async () => {
    const { clientId, projectId } = await setup();
    const noClients = await employeeWith([...readerGrants], "No Client Reader");
    const otherOwn = await employeeWith(
      [...readerGrants, ["clients.view", "own"]],
      "Other Own Reader",
    );
    const viaAssignedScope = await employeeWith(
      [...readerGrants, ["clients.view", "assigned"]],
      "Assigned Scope Reader",
    );
    for (const r of [noClients, otherOwn, viaAssignedScope]) {
      const seen = await everything(r.actor, projectId);
      expect(seen.activity.total).toBeGreaterThan(0);
      expect(seen.list.total).toBeGreaterThan(0);
      expect(seen.text, r.user.name).not.toContain(clientId);
      const created = seen.activity.rows.find(
        (e) => e.action === "project.created",
      );
      expect(created?.after).toBeTruthy();
      expect(created?.after).not.toHaveProperty("clientId");
    }
  });

  it("readers who can see the client keep the id (owner, All scope, assignment-derived access)", async () => {
    const { owner, clientId, projectId } = await setup();
    const all = await employeeWith(
      [...readerGrants, ["clients.view", "all"]],
      "All Client Reader",
    );
    // Project access at Assigned: view AND view_activity narrowed together
    // (an action may not be granted wider than its prerequisite, or
    // authorize() refuses it). Client access comes only from the assignment.
    const assigned = await employeeWith(
      [
        ...readerGrants.map(
          ([k, s]) =>
            [
              k,
              k === "projects.view" || k === "projects.view_activity"
                ? "assigned"
                : s,
            ] as const,
        ),
        ["clients.view", "assigned"],
      ],
      "Assigned Reader",
    );
    await addAssignment(boss.actor, { projectId, userId: assigned.user.id });
    for (const r of [owner, all, assigned]) {
      const seen = await everything(r.actor, projectId);
      const created = seen.activity.rows.find(
        (e) => e.action === "project.created",
      );
      expect(created?.after, r.user.name).toMatchObject({ clientId });
      expect(seen.csv.csv).toContain(clientId);
    }
  });
});
