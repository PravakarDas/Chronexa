// Pricing (models, currency-exact amounts, field permissions) and the
// internal-notes field group, including audit masking. Synthetic data.
import { beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import {
  exportAuditCsv,
  listAuditEntries,
} from "@/server/modules/audit/service";
import { listProjectActivity } from "@/server/modules/projects/activity-service";
import {
  setProjectPricing,
  validatePricing,
} from "@/server/modules/projects/pricing-service";
import {
  createProject,
  getProject,
  listProjects,
  updateProject,
} from "@/server/modules/projects/project-service";
import { errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import {
  CLIENTS_ALL,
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
  boss = await employeeWith(FULL, "Pricing Boss");
});

const price = (
  projectId: string,
  over: Record<string, unknown> = {},
  expectedPricingVersion: number | null = null,
) =>
  setProjectPricing(boss.actor, {
    projectId,
    expectedPricingVersion,
    pricingModel: "fixed",
    currencyCode: "USD",
    agreedAmount: "1500.50",
    ...over,
  });

describe("pricing models and amounts", () => {
  it("a project may exist without pricing; missing amounts are not zero", async () => {
    const { projectId } = await makeProject(boss.actor);
    expect((await getProject(boss.actor, projectId)).pricing).toBeNull();
    await price(projectId, { agreedAmount: null });
    const p = (await getProject(boss.actor, projectId)).pricing;
    expect(p).toMatchObject({
      pricingModel: "fixed",
      currencyCode: "USD",
      agreedAmount: null,
      hourlyRate: null,
    });
  });

  it("each model takes only its own amount", () => {
    const ok = (model: string, a: string | null, h: string | null) =>
      validatePricing({
        pricingModel: model as never,
        currencyCode: "USD",
        agreedAmount: a,
        hourlyRate: h,
      });
    expect(ok("fixed", "10", null)).toEqual({
      agreedAmount: "10",
      hourlyRate: null,
    });
    expect(ok("monthly", "99.99", null)).toEqual({
      agreedAmount: "99.99",
      hourlyRate: null,
    });
    expect(ok("hourly", null, "45.5")).toEqual({
      agreedAmount: null,
      hourlyRate: "45.5",
    });
    for (const [m, a, h] of [
      ["fixed", null, "10"],
      ["hourly", "10", null],
      ["free", "1", null],
      ["internal", null, "1"],
      ["non_billable", "1", null],
      ["task_based", "1", null],
    ] as const) {
      expect(() => ok(m, a, h), m).toThrow();
    }
    for (const m of ["free", "internal", "non_billable", "task_based"]) {
      expect(ok(m, null, null)).toEqual({
        agreedAmount: null,
        hourlyRate: null,
      });
    }
  });

  it("amounts use the currency's decimals exactly and are never rounded", async () => {
    const { projectId } = await makeProject(boss.actor);
    expect(await errorCode(price(projectId, { agreedAmount: "10.001" }))).toBe(
      "VALIDATION",
    ); // USD: 2
    expect(
      await errorCode(
        price(projectId, { currencyCode: "JPY", agreedAmount: "10.5" }),
      ),
    ).toBe("VALIDATION"); // 0
    expect(await errorCode(price(projectId, { agreedAmount: "0" }))).toBe(
      "VALIDATION",
    );
    expect(await errorCode(price(projectId, { agreedAmount: "-5" }))).toBe(
      "VALIDATION",
    );
    expect(await errorCode(price(projectId, { agreedAmount: "1e3" }))).toBe(
      "VALIDATION",
    );
    expect(await errorCode(price(projectId, { currencyCode: "XXX" }))).toBe(
      "VALIDATION",
    );
    await price(projectId, { currencyCode: "KWD", agreedAmount: "12.345" }); // 3 decimals
    expect(
      (await getProject(boss.actor, projectId)).pricing?.agreedAmount,
    ).toBe("12.3450");
    // Large exact values survive (no floating point).
    await price(projectId, { agreedAmount: "999999999999999.99" }, 1);
    expect(
      (await getProject(boss.actor, projectId)).pricing?.agreedAmount,
    ).toBe("999999999999999.9900");
  });

  it("optimistic concurrency on pricing", async () => {
    const { projectId } = await makeProject(boss.actor);
    await price(projectId);
    expect(await errorCode(price(projectId, { agreedAmount: "1" }, null))).toBe(
      "CONFLICT",
    );
    expect(await errorCode(price(projectId, { agreedAmount: "1" }, 5))).toBe(
      "CONFLICT",
    );
    expect((await price(projectId, { agreedAmount: "1" }, 1)).version).toBe(2);
  });

  it("the database refuses amounts that do not fit the model", async () => {
    const { projectId } = await makeProject(boss.actor);
    const err = await pool
      .query(
        "insert into project_pricing (project_id, pricing_model, currency_code, hourly_rate) values ($1, 'free', 'USD', 10)",
        [projectId],
      )
      .catch((e) => e);
    expect(err.code).toBe("23514");
  });
});

describe("pricing field permissions", () => {
  it("no Read: pricing is absent everywhere, including audit and CSV", async () => {
    const { projectId } = await makeProject(boss.actor);
    await price(projectId, { agreedAmount: "4321.09" });
    const viewer = await employeeWith(
      [
        ["projects.view", "all"],
        ["projects.view_activity", "all"],
        ["audit.view", "all"],
        ["audit.export", "all"],
      ],
      "No Pricing",
    );
    const d = await getProject(viewer.actor, projectId);
    expect("pricing" in d).toBe(false);
    expect(d.fields.pricingRead).toBe(false);
    expect(blob(await listProjects(viewer.actor))).not.toContain("4321");
    expect(
      blob(await listProjectActivity(viewer.actor, { projectId })),
    ).not.toContain("4321");
    expect(
      blob(await listAuditEntries(viewer.actor, { entityType: "project" })),
    ).not.toContain("4321");
    expect(
      (await exportAuditCsv(viewer.actor, { entityType: "project" })).csv,
    ).not.toContain("4321");

    const reader = await employeeWith(
      [
        ["projects.view", "all"],
        ["projects.view_activity", "all"],
        ["projects.fields.pricing.read", null],
      ],
      "Pricing Reader",
    );
    expect(
      (await getProject(reader.actor, projectId)).pricing?.agreedAmount,
    ).toBe("4321.0900");
    expect(
      blob(await listProjectActivity(reader.actor, { projectId })),
    ).toContain("4321");
  });

  // Field groups are field-level permissions: a missing Edit refuses with
  // FIELD_FORBIDDEN (the same contract as the clients' field groups).
  it("writing pricing needs Edit (Read is not enough); refused writes change nothing", async () => {
    const pricingOf = async (projectId: string) =>
      (
        await pool.query(
          "select * from project_pricing where project_id = $1",
          [projectId],
        )
      ).rows;
    const { projectId } = await makeProject(boss.actor);
    const none = await employeeWith(
      [...PROJECT_ACTIONS, ...CLIENTS_ALL],
      "No Pricing",
    );
    const reader = await employeeWith(
      [
        ...PROJECT_ACTIONS,
        ["projects.fields.pricing.read", null],
        ...CLIENTS_ALL,
      ],
      "Reader Only",
    );
    for (const actor of [none.actor, reader.actor]) {
      // First pricing (none yet).
      expect(
        await errorCode(
          setProjectPricing(actor, {
            projectId,
            expectedPricingVersion: null,
            pricingModel: "free",
            currencyCode: "USD",
          }),
        ),
      ).toBe("FIELD_FORBIDDEN");
    }
    expect(await pricingOf(projectId)).toEqual([]);

    // Existing pricing cannot be changed either.
    await price(projectId);
    const before = await pricingOf(projectId);
    for (const actor of [none.actor, reader.actor]) {
      expect(
        await errorCode(
          setProjectPricing(actor, {
            projectId,
            expectedPricingVersion: 1,
            pricingModel: "fixed",
            currencyCode: "USD",
            agreedAmount: "1",
          }),
        ),
      ).toBe("FIELD_FORBIDDEN");
    }
    expect(await pricingOf(projectId)).toEqual(before);
    expect(
      (await getProject(reader.actor, projectId)).allowed.editPricing,
    ).toBe(false);
    expect((await getProject(reader.actor, projectId)).pricing).toMatchObject({
      pricingModel: "fixed",
      currencyCode: "USD",
    });
  });
});

describe("internal notes field", () => {
  it("without Read the notes are absent; without Edit they cannot be written (nothing changes)", async () => {
    const notesOf = async (projectId: string) =>
      (
        await pool.query(
          "select internal_notes, version from project where id = $1",
          [projectId],
        )
      ).rows[0];
    const projectsNamed = async (name: string) =>
      Number(
        (
          await pool.query("select count(*) from project where name = $1", [
            name,
          ])
        ).rows[0].count,
      );

    const { clientId } = await makeClient(boss.actor);
    const { projectId } = await createProject(boss.actor, {
      clientId,
      name: "Notes",
      internalNotes: "SECRET-INTERNAL",
    });
    const noNotes = await employeeWith(
      [...PROJECT_ACTIONS, ...CLIENTS_ALL],
      "No Notes",
    );
    const reader = await employeeWith(
      [
        ...PROJECT_ACTIONS,
        ["projects.fields.internal_notes.read", null],
        ...CLIENTS_ALL,
      ],
      "Notes Reader",
    );
    const d = await getProject(noNotes.actor, projectId);
    expect(d.internalNotes).toBeUndefined();
    expect(blob(d)).not.toContain("SECRET-INTERNAL");
    expect((await getProject(reader.actor, projectId)).internalNotes).toBe(
      "SECRET-INTERNAL",
    );

    const before = await notesOf(projectId);
    for (const actor of [noNotes.actor, reader.actor]) {
      expect(
        await errorCode(
          updateProject(actor, {
            projectId,
            expectedVersion: 1,
            internalNotes: "x",
          }),
        ),
      ).toBe("FIELD_FORBIDDEN");
      // Clearing is a write too.
      expect(
        await errorCode(
          updateProject(actor, {
            projectId,
            expectedVersion: 1,
            internalNotes: null,
          }),
        ),
      ).toBe("FIELD_FORBIDDEN");
      expect(
        await errorCode(
          createProject(actor, {
            clientId,
            name: "Sneaky",
            internalNotes: "x",
            confirmDuplicate: true,
          }),
        ),
      ).toBe("FIELD_FORBIDDEN");
    }
    expect(await notesOf(projectId)).toEqual(before);
    expect(await projectsNamed("Sneaky")).toBe(0);

    // Client-visible notes and descriptions need no field permission.
    await updateProject(noNotes.actor, {
      projectId,
      expectedVersion: 1,
      clientNotes: "For the client",
    });
    expect((await notesOf(projectId)).internal_notes).toBe("SECRET-INTERNAL");
    // The audit log holds markers only, never text.
    expect(blob(await projectAudit(projectId))).not.toContain("For the client");
    expect(blob(await projectAudit(projectId))).not.toContain(
      "SECRET-INTERNAL",
    );
  });
});
