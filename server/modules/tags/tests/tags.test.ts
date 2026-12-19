// Creating, editing and listing tags: duplicates, idempotency, dates,
// tasks, applications, developers, archived projects.
import { beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import { addDays, companyToday } from "@/lib/company-time";
import { errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { archiveClient } from "../../clients/client-service";
import { duplicateProject } from "../../projects/duplicate-service";
import {
  archiveProject,
  completeProject,
  deactivateRow,
  insertTask,
  person,
} from "../../tasks/tests/helpers";
import {
  ALREADY_PENDING_MESSAGE,
  ALREADY_TAGGED_MESSAGE,
  ARCHIVED_CLIENT_MESSAGE,
  ARCHIVED_PROJECT_MESSAGE,
  REVIEW_DEVELOPERS_MESSAGE,
  STALE_MESSAGE,
} from "../errors";
import { correctCommission } from "../status-service";
import {
  FROZEN_MESSAGE,
  REQUEST_REUSED_MESSAGE,
  createTag,
  getTag,
  listTags,
  updateTag,
} from "../tag-service";
import {
  type TagWorld,
  auditActions,
  countOf,
  developer,
  developersOnTag,
  ledger,
  makeProject,
  makeZohoApp,
  move,
  newTag,
  tagInput,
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

const update = async (tagId: string, changes: Record<string, unknown>) =>
  updateTag(w.boss.actor, {
    tagId,
    expectedVersion: (await tagRow(tagId)).version,
    ...changes,
  });

describe("create", () => {
  it("creates a pending tag with a normalised email, developers and one audit entry", async () => {
    const r = await createTag(
      w.boss.actor,
      tagInput(w, { customerEmail: "  Person@Example.TEST ", notes: " Hi " }),
    );
    expect(r).toMatchObject({ version: 1, replayed: false, warnings: [] });
    expect(await tagRow(r.tagId!)).toMatchObject({
      status: "pending",
      status_date: "2026-02-10",
      customer_email: "person@example.test",
      notes: "Hi",
    });
    expect(await developersOnTag(r.tagId!)).toEqual(w.devs);
    expect(await ledger(r.tagId!)).toEqual([]);
    expect(await auditActions(r.tagId!)).toEqual(["tag.created"]);
  });

  it("replays the same request, refuses a reused id, and writes nothing twice", async () => {
    const input = tagInput(w);
    const first = await createTag(w.boss.actor, input);
    const again = await createTag(w.boss.actor, input);
    expect(again).toMatchObject({ tagId: first.tagId, replayed: true });
    await expect(
      createTag(w.boss.actor, { ...input, requestedOn: "2026-02-11" }),
    ).rejects.toThrow(REQUEST_REUSED_MESSAGE);
    expect(await countOf("tag")).toBe(1);
    expect(await auditActions(first.tagId!)).toEqual(["tag.created"]);
  });

  it("replays identical parallel submissions", async () => {
    const input = tagInput(w);
    const results = await Promise.all([
      createTag(w.boss.actor, input),
      createTag(w.boss.actor, input),
      createTag(w.boss.actor, input),
    ]);
    expect(new Set(results.map((r) => r.tagId)).size).toBe(1);
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
    expect(await countOf("tag")).toBe(1);
  });

  it("refuses future dates, bad emails, other projects' tasks and unknown projects", async () => {
    const bad = (over: Record<string, unknown>) =>
      errorCode(createTag(w.boss.actor, tagInput(w, over)));
    expect(await bad({ requestedOn: addDays(companyToday(), 1) })).toBe(
      "VALIDATION",
    );
    expect(await bad({ customerEmail: "not an email" })).toBe("VALIDATION");
    const other = await makeProject(w.boss.actor);
    const task = await insertTask(pool, other.projectId, w.boss.user.id);
    expect(await bad({ taskId: task })).toBe("NOT_FOUND");
    expect(await bad({ projectId: crypto.randomUUID() })).toBe("NOT_FOUND");
    expect(await countOf("tag")).toBe(0);
  });

  it("selects only active applications and eligible developers", async () => {
    const stranger = await person();
    await expect(
      createTag(w.boss.actor, tagInput(w, { developerUserIds: [stranger] })),
    ).rejects.toThrow(REVIEW_DEVELOPERS_MESSAGE);
    // The project owner is eligible without a team row.
    await newTag(w, { developerUserIds: [w.boss.user.id] });
    await pool.query(
      "update reference_item set is_active = false, version = version + 1 where id = $1",
      [w.applicationId],
    );
    expect(await errorCode(newTag(w))).toBe("CONFLICT");
  });

  it("works on completed projects, never on archived ones", async () => {
    await completeProject(pool, w.projectId);
    const id = await newTag(w);
    await archiveProject(pool, w.projectId);
    const before = await tagSnapshot(id);
    await expect(createTag(w.boss.actor, tagInput(w))).rejects.toThrow(
      ARCHIVED_PROJECT_MESSAGE,
    );
    await expect(update(id, { notes: "x" })).rejects.toThrow(
      ARCHIVED_PROJECT_MESSAGE,
    );
    await expect(move(w.boss.actor, id, "tagged")).rejects.toThrow(
      ARCHIVED_PROJECT_MESSAGE,
    );
    expect(await countOf("tag")).toBe(1);
    expect(await tagSnapshot(id)).toEqual(before);
    // Still readable.
    expect(await getTag(w.boss.actor, { tagId: id })).toMatchObject({ id });
  });

  it("is read-only when only the client is archived", async () => {
    const tagged = await taggedTag(w);
    const pending = await newTag(w);
    await completeProject(pool, w.projectId);
    await archiveClient(w.boss.actor, {
      clientId: w.clientId,
      expectedVersion: 1,
    });
    const state = async () => ({
      tags: [await tagSnapshot(tagged), await tagSnapshot(pending)],
      rows: (
        await pool.query(
          `select (select archived_at from project where id = $1) as project_archived,
                  (select count(*)::int from tag) as tags,
                  (select count(*)::int from tag_status_change) as history,
                  (select count(*)::int from tag_developer) as developers,
                  (select count(*)::int from tag_commission) as commissions,
                  (select count(*)::int from tag_commission_share) as shares,
                  (select count(*)::int from audit_log) as audit`,
          [w.projectId],
        )
      ).rows[0],
    });
    const before = await state();
    expect(before.rows).toMatchObject({
      project_archived: null,
      tags: 2,
      commissions: 1,
      shares: 2,
    });

    const attempts: [string, () => Promise<unknown>][] = [
      ["create", () => createTag(w.boss.actor, tagInput(w))],
      ["edit pending", () => update(pending, { notes: "x" })],
      ["edit tagged", () => update(tagged, { notes: "x" })],
      ["tag", () => move(w.boss.actor, pending, "tagged")],
      ["disassociate", () => move(w.boss.actor, tagged, "disassociated")],
      [
        "correct",
        async () =>
          correctCommission(w.boss.actor, {
            tagId: tagged,
            expectedVersion: (await tagRow(tagged)).version,
            developerUserIds: [w.devs[0]],
            reason: "Synthetic correction",
          }),
      ],
    ];
    for (const [name, attempt] of attempts)
      await expect(attempt(), name).rejects.toThrow(ARCHIVED_CLIENT_MESSAGE);
    expect(await state()).toEqual(before);
    // Still readable.
    expect(await getTag(w.boss.actor, { tagId: tagged })).toMatchObject({
      id: tagged,
    });
  });

  it("is not copied when a project is duplicated", async () => {
    await newTag(w);
    await duplicateProject(w.boss.actor, {
      sourceProjectId: w.projectId,
      clientId: w.clientId,
      name: "Synthetic copy",
    });
    expect(await countOf("tag")).toBe(1);
  });
});

describe("duplicates", () => {
  it("refuses a second pending tag of the same project, customer and application", async () => {
    const first = tagInput(w);
    await createTag(w.boss.actor, first);
    const second = tagInput(w, { customerEmail: first.customerEmail });
    const ask = await createTag(w.boss.actor, second);
    expect(ask).toMatchObject({
      needsConfirmation: true,
      tagId: null,
      warnings: ["same_customer"],
    });
    await expect(
      createTag(w.boss.actor, {
        ...second,
        confirmationToken: ask.confirmationToken,
      }),
    ).rejects.toThrow(ALREADY_PENDING_MESSAGE);
  });

  it("asks once about a visible similar tag; the token fits only this request", async () => {
    const other = await makeProject(w.boss.actor);
    const first = tagInput(w);
    await createTag(w.boss.actor, first);
    const input = tagInput(w, {
      projectId: other.projectId,
      customerEmail: first.customerEmail,
      developerUserIds: [],
    });
    const ask = await createTag(w.boss.actor, input);
    expect(ask.warnings).toEqual(["same_customer"]);
    const changed = await createTag(w.boss.actor, {
      ...input,
      requestedOn: "2026-02-09",
      confirmationToken: ask.confirmationToken,
    });
    expect(changed.needsConfirmation).toBe(true);
    const done = await createTag(w.boss.actor, {
      ...input,
      confirmationToken: ask.confirmationToken,
    });
    expect(done.needsConfirmation).toBe(false);
    expect(await countOf("tag")).toBe(2);
  });

  it("warns about another customer of the same client", async () => {
    await newTag(w);
    const ask = await createTag(w.boss.actor, tagInput(w));
    expect(ask.warnings).toEqual(["same_client"]);
  });

  it("allows one Tagged record per customer and application in the company", async () => {
    const other = await makeProject(w.boss.actor);
    const dev = await developer(other.projectId);
    const customerEmail = "shared@example.test";
    await taggedTag(w, { customerEmail });
    const second = await newTag(w, {
      projectId: other.projectId,
      customerEmail,
      developerUserIds: [dev],
    });
    await expect(move(w.boss.actor, second, "tagged")).rejects.toThrow(
      ALREADY_TAGGED_MESSAGE,
    );
    expect(await ledger(second)).toEqual([]);
    expect((await tagRow(second)).status).toBe("pending");
    await move(w.boss.actor, second, "tagged_before");
    // Another application of the same customer is a separate commission.
    const app = await makeZohoApp(w.boss.actor, "Synthetic Desk");
    await taggedTag(w, { customerEmail, zohoApplicationId: app });
  });

  it("allows a new record after a disassociation", async () => {
    const customerEmail = "again@example.test";
    const first = await taggedTag(w, { customerEmail });
    await move(w.boss.actor, first, "disassociated", "2026-03-01");
    const second = await taggedTag(w, { customerEmail });
    expect((await tagRow(second)).status).toBe("tagged");
  });
});

describe("update", () => {
  it("changes pending details and developers with one version and audit entry", async () => {
    const id = await newTag(w);
    const task = await insertTask(pool, w.projectId, w.boss.user.id);
    const r = await update(id, {
      customerEmail: "new@example.test",
      requestedOn: "2026-02-01",
      taskId: task,
      developerUserIds: [w.devs[0]],
    });
    expect(r.version).toBe(2);
    expect(await tagRow(id)).toMatchObject({
      customer_email: "new@example.test",
      requested_on: "2026-02-01",
      task_id: task,
    });
    expect(await developersOnTag(id)).toEqual([w.devs[0]]);
    expect(await auditActions(id)).toEqual(["tag.created", "tag.updated"]);
  });

  it("writes nothing when nothing changes, and refuses a stale version", async () => {
    const id = await newTag(w);
    expect((await update(id, { notes: null })).version).toBe(1);
    expect(await auditActions(id)).toEqual(["tag.created"]);
    await update(id, { notes: "One" });
    await expect(
      updateTag(w.boss.actor, {
        tagId: id,
        expectedVersion: 1,
        notes: "Two",
      }),
    ).rejects.toThrow(STALE_MESSAGE);
  });

  it("never rewrites a tagged record: only task and notes change", async () => {
    const id = await taggedTag(w);
    const before = await ledger(id);
    for (const change of [
      { customerEmail: "other@example.test" },
      { requestedOn: "2026-02-01" },
      { developerUserIds: [w.devs[0]] },
    ]) {
      await expect(update(id, change)).rejects.toThrow(FROZEN_MESSAGE);
    }
    const task = await insertTask(pool, w.projectId, w.boss.user.id);
    await update(id, { taskId: task, notes: "Late note" });
    expect(await ledger(id)).toEqual(before);
    expect(await developersOnTag(id)).toEqual(w.devs);
  });

  it("keeps an already selected developer who left; a new one must be eligible", async () => {
    const id = await newTag(w);
    await deactivateRow(pool, w.devs[0]);
    await update(id, { notes: "Unrelated" });
    expect(await developersOnTag(id)).toEqual(w.devs);
    const stranger = await person();
    await expect(
      update(id, { developerUserIds: [...w.devs, stranger] }),
    ).rejects.toThrow(REVIEW_DEVELOPERS_MESSAGE);
  });
});

describe("list and details", () => {
  it("is the pending-age report with status pending, oldest first", async () => {
    const today = companyToday();
    const recent = await newTag(w, { requestedOn: addDays(today, -2) });
    const old = await newTag(w, { requestedOn: addDays(today, -20) });
    await taggedTag(w);
    const r = await listTags(w.boss.actor, {
      status: "pending",
      sort: "oldest",
    });
    expect(r.rows.map((x) => [x.id, x.ageDays])).toEqual([
      [old, 20],
      [recent, 2],
    ]);
    expect(r.hasMore).toBe(false);
  });

  it("filters by customer, developer, client, application, task and period", async () => {
    const task = await insertTask(pool, w.projectId, w.boss.user.id);
    const a = await newTag(w, {
      customerEmail: "alpha@example.test",
      taskId: task,
      developerUserIds: [w.devs[0]],
    });
    await newTag(w, {
      customerEmail: "beta@example.test",
      developerUserIds: [w.devs[1]],
      requestedOn: "2026-03-10",
    });
    const ids = async (f: Record<string, unknown>) =>
      (await listTags(w.boss.actor, f)).rows.map((r) => r.id);
    for (const f of [
      { customer: "ALPHA" },
      { developerUserId: w.devs[0] },
      { taskId: task },
      { to: "2026-02-28" },
    ]) {
      expect(await ids(f)).toEqual([a]);
    }
    expect(await ids({ clientId: w.clientId })).toHaveLength(2);
    expect(await ids({ zohoApplicationId: crypto.randomUUID() })).toEqual([]);
    // The search text is literal.
    expect(await ids({ customer: "%" })).toEqual([]);
  });

  it("shows history and ledger, and an inactive application's name", async () => {
    const id = await taggedTag(w);
    await move(w.boss.actor, id, "disassociated", "2026-03-05");
    await pool.query(
      "update reference_item set is_active = false, version = version + 1 where id = $1",
      [w.applicationId],
    );
    const t = await getTag(w.boss.actor, { tagId: id });
    expect(t.applicationLabel).toBe("Synthetic CRM");
    expect(t.history.map((h) => [h.toStatus, h.effectiveOn])).toEqual([
      ["pending", "2026-02-10"],
      ["tagged", "2026-02-12"],
      ["disassociated", "2026-03-05"],
    ]);
    expect(t.history[2].reason).toBe("Synthetic reason");
    expect(
      t.commissions?.map((c) => [c.kind, c.commissionAmount, c.entryDate]),
    ).toEqual([
      ["commission", "30.0000", "2026-02-12"],
      ["reversal", "-30.0000", "2026-03-05"],
    ]);
    expect(t.commissions?.[0].shares).toHaveLength(2);
  });
});
