// Reference items (marketplaces, contact channels; later categories use the
// same table): permissions, duplicates, deactivate / archive / restore,
// selection options, and category integrity of the client foreign keys.
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db, pool } from "@/db";
import { auditLog } from "@/server/core/audit/schema";
import {
  createClient,
  getClient,
  updateClient,
} from "@/server/modules/clients/client-service";
import { referenceOptions } from "@/server/modules/reference-data/options";
import {
  archiveReferenceItem,
  createReferenceItem,
  listReferenceItems,
  restoreReferenceItem,
  setReferenceItemActive,
  updateReferenceItem,
} from "@/server/modules/reference-data/service";
import { errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { employeeWith } from "@/server/modules/clients/tests/helpers";

let ctx: Awaited<ReturnType<typeof setupAccess>>;

beforeEach(async () => {
  await resetDatabase();
  ctx = await setupAccess();
});

const item = (label: string, category = "marketplace") =>
  createReferenceItem(ctx.superAdmin, { category, label });

describe("permissions", () => {
  it("settings.view lists, settings.manage changes, others get nothing", async () => {
    const { id } = await item("Synthetic Market");
    const viewer = await employeeWith([["settings.view", null]]);
    expect(
      await listReferenceItems(viewer.actor, { category: "marketplace" }),
    ).toHaveLength(1);
    expect(
      await errorCode(
        createReferenceItem(viewer.actor, {
          category: "marketplace",
          label: "X",
        }),
      ),
    ).toBe("FORBIDDEN");
    expect(
      await errorCode(
        archiveReferenceItem(viewer.actor, { id, expectedVersion: 1 }),
      ),
    ).toBe("FORBIDDEN");
    const clientsOnly = await employeeWith([["clients.view", "all"]]);
    expect(
      await errorCode(
        listReferenceItems(clientsOnly.actor, { category: "marketplace" }),
      ),
    ).toBe("FORBIDDEN");
    const manager = await employeeWith([
      ["settings.view", null],
      ["settings.manage", null],
    ]);
    await createReferenceItem(manager.actor, {
      category: "contact_channel",
      label: "Email",
    });
  });

  it("client form options need no settings permission", async () => {
    await item("Synthetic Market");
    // Options are read inside client services with clients.* permissions only.
    const opts = await referenceOptions(db, "marketplace");
    expect(opts.map((o) => o.label)).toEqual(["Synthetic Market"]);
  });
});

describe("items", () => {
  it("rejects unknown categories and invalid labels", async () => {
    expect(await errorCode(item("Something", "unsupported_category"))).toBe(
      "VALIDATION",
    );
    expect(await errorCode(item("   "))).toBe("VALIDATION");
    expect(await errorCode(item("<script>"))).toBe("VALIDATION");
  });

  it("labels are unique per category ignoring case, including archived items", async () => {
    const { id } = await item("Fiverr Like");
    expect(await errorCode(item("fiverr like"))).toBe("CONFLICT");
    await item("Fiverr Like", "contact_channel");
    await archiveReferenceItem(ctx.superAdmin, { id, expectedVersion: 1 });
    expect(await errorCode(item("FIVERR LIKE"))).toBe("CONFLICT");
    const other = await item("Other Market");
    expect(
      await errorCode(
        updateReferenceItem(ctx.superAdmin, {
          id: other.id,
          expectedVersion: 1,
          label: "Fiverr like",
        }),
      ),
    ).toBe("CONFLICT");
  });

  it("deactivate, archive and restore; restore leaves the item inactive", async () => {
    const { id } = await item("Lifecycle Market");
    await setReferenceItemActive(ctx.superAdmin, {
      id,
      expectedVersion: 1,
      active: false,
    });
    expect(
      await errorCode(
        setReferenceItemActive(ctx.superAdmin, {
          id,
          expectedVersion: 2,
          active: false,
        }),
      ),
    ).toBe("CONFLICT");
    expect(
      (await referenceOptions(db, "marketplace")).map((o) => o.value),
    ).not.toContain(id);
    expect(
      (
        await referenceOptions(db, "marketplace", { includeInactive: true })
      ).map((o) => o.value),
    ).toContain(id);

    await archiveReferenceItem(ctx.superAdmin, { id, expectedVersion: 2 });
    expect(
      await listReferenceItems(ctx.superAdmin, { category: "marketplace" }),
    ).toEqual([]);
    expect(
      await listReferenceItems(ctx.superAdmin, {
        category: "marketplace",
        includeArchived: true,
      }),
    ).toHaveLength(1);
    expect(
      (
        await referenceOptions(db, "marketplace", { includeInactive: true })
      ).map((o) => o.value),
    ).not.toContain(id);
    expect(
      await errorCode(
        setReferenceItemActive(ctx.superAdmin, {
          id,
          expectedVersion: 3,
          active: true,
        }),
      ),
    ).toBe("CONFLICT");
    expect(
      await errorCode(
        updateReferenceItem(ctx.superAdmin, {
          id,
          expectedVersion: 3,
          label: "Renamed",
        }),
      ),
    ).toBe("CONFLICT");

    await restoreReferenceItem(ctx.superAdmin, { id, expectedVersion: 3 });
    const [row] = await listReferenceItems(ctx.superAdmin, {
      category: "marketplace",
    });
    expect(row).toMatchObject({
      id,
      isActive: false,
      archivedAt: null,
      version: 4,
    });
    expect(
      await errorCode(
        restoreReferenceItem(ctx.superAdmin, { id, expectedVersion: 4 }),
      ),
    ).toBe("CONFLICT");

    const actions = (
      await db.select().from(auditLog).where(eq(auditLog.entityId, id))
    )
      .map((e) => e.action)
      .sort();
    expect(actions).toEqual([
      "reference_item.archived",
      "reference_item.created",
      "reference_item.deactivated",
      "reference_item.restored",
    ]);
  });

  it("records keep an inactive or archived item; it cannot be newly chosen", async () => {
    const { id } = await item("Kept Market");
    const c = await createClient(ctx.superAdmin, {
      type: "company",
      name: "Market Keeper",
      marketplaceId: id,
    });
    await archiveReferenceItem(ctx.superAdmin, { id, expectedVersion: 1 });
    const d = await getClient(ctx.superAdmin, c.clientId);
    expect(d.marketplace).toMatchObject({ id, label: "Kept Market" });
    await updateClient(ctx.superAdmin, {
      clientId: c.clientId,
      expectedVersion: 1,
      industry: "Retail",
    });
    expect(
      await errorCode(
        createClient(ctx.superAdmin, {
          type: "company",
          name: "Too Late",
          marketplaceId: id,
        }),
      ),
    ).toBe("CONFLICT");
  });

  it("an item of the wrong category is refused by the service", async () => {
    const channel = await item("Phone Call", "contact_channel");
    expect(
      await errorCode(
        createClient(ctx.superAdmin, {
          type: "company",
          name: "Wrong Kind",
          marketplaceId: channel.id,
        }),
      ),
    ).toBe("CONFLICT");
  });
});

describe("database integrity", () => {
  it("category-pinned foreign keys reject mismatched or changed categories", async () => {
    const market = await item("Pinned Market");
    const channel = await item("Pinned Channel", "contact_channel");
    // Wrong category through the marketplace column.
    const wrong = await pool
      .query(
        "insert into client (type, name, marketplace_id) values ('company', 'Raw Wrong', $1)",
        [channel.id],
      )
      .catch((e) => e);
    expect(wrong.code).toBe("23503");
    // The category column is a constant.
    const forged = await pool
      .query(
        "insert into client (type, name, marketplace_id, marketplace_category) values ('company', 'Raw Forged', $1, 'contact_channel')",
        [channel.id],
      )
      .catch((e) => e);
    expect(forged.code).toBe("23514");
    const nulled = await pool
      .query(
        "insert into client (type, name, marketplace_category) values ('company', 'Raw Null', null)",
      )
      .catch((e) => e);
    expect(["23502", "23514"]).toContain(nulled.code);
    // Correct pairing works, and a null id stores no reference.
    await pool.query(
      "insert into client (type, name, marketplace_id) values ('company', 'Raw Right', $1)",
      [market.id],
    );
    await pool.query(
      "insert into client (type, name) values ('company', 'Raw None')",
    );
    // A referenced item cannot change category, be deleted or truncated.
    expect(
      (
        await pool
          .query(
            "update reference_item set category = 'contact_channel' where id = $1",
            [market.id],
          )
          .catch((e) => e)
      ).code,
    ).toBe("42501");
    expect(
      (
        await pool
          .query("delete from reference_item where id = $1", [market.id])
          .catch((e) => e)
      ).code,
    ).toBe("42501");
    expect(
      (await pool.query("truncate reference_item cascade").catch((e) => e))
        .code,
    ).toBe("42501");
  });

  it("table checks reject malformed rows", async () => {
    for (const [sql, params] of [
      [
        "insert into reference_item (category, label) values ('Bad Category', 'X')",
        [],
      ],
      [
        "insert into reference_item (category, label) values ('marketplace', '   ')",
        [],
      ],
      [
        "insert into reference_item (category, label, is_active, archived_at) values ('marketplace', 'Archived Active', true, now())",
        [],
      ],
    ] as const) {
      expect((await pool.query(sql, [...params]).catch((e) => e)).code).toBe(
        "23514",
      );
    }
  });
});
