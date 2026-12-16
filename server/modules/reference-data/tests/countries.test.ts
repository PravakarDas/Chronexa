// Countries: the migration seeds the ISO 3166-1 alpha-2 list; admins
// activate / deactivate; records keep a deactivated country; codes are
// stable, unique and valid; rows are never deleted.
import { asc, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db, pool } from "@/db";
import { auditLog } from "@/server/core/audit/schema";
import {
  createClient,
  getClient,
  updateClient,
} from "@/server/modules/clients/client-service";
import { ISO_COUNTRIES } from "@/server/modules/reference-data/countries";
import {
  activeCountryOptions,
  allCountryOptions,
} from "@/server/modules/reference-data/options";
import { country } from "@/server/modules/reference-data/schema";
import {
  listCountries,
  setCountryActive,
} from "@/server/modules/reference-data/service";
import { errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { employeeWith } from "@/server/modules/clients/tests/helpers";

let ctx: Awaited<ReturnType<typeof setupAccess>>;

beforeEach(async () => {
  await resetDatabase();
  ctx = await setupAccess();
});

describe("seeded list", () => {
  it("matches ISO_COUNTRIES exactly: 249 active rows", async () => {
    const rows = await db
      .select({
        code: country.code,
        name: country.name,
        isActive: country.isActive,
      })
      .from(country)
      .orderBy(asc(country.code));
    expect(rows).toHaveLength(249);
    expect(ISO_COUNTRIES).toHaveLength(249);
    const expected = [...ISO_COUNTRIES]
      .map(([code, name]) => ({ code, name, isActive: true }))
      .sort((a, b) => a.code.localeCompare(b.code));
    expect(rows).toEqual(expected);
  });

  it("codes are two upper-case letters and unique; names unique ignoring case", () => {
    const codes = ISO_COUNTRIES.map(([c]) => c);
    expect(new Set(codes).size).toBe(codes.length);
    for (const c of codes) expect(c).toMatch(/^[A-Z]{2}$/);
    const names = ISO_COUNTRIES.map(([, n]) => n.toLowerCase());
    expect(new Set(names).size).toBe(names.length);
  });
});

describe("activation", () => {
  it("needs settings.manage; listing needs settings.view", async () => {
    const viewer = await employeeWith([["settings.view", null]]);
    const r = await listCountries(viewer.actor, { search: "united" });
    expect(r.total).toBeGreaterThan(0);
    expect(
      await errorCode(
        setCountryActive(viewer.actor, {
          code: "GB",
          expectedVersion: 1,
          active: false,
        }),
      ),
    ).toBe("FORBIDDEN");
    const nobody = await employeeWith([["clients.view", "all"]]);
    expect(await errorCode(listCountries(nobody.actor))).toBe("FORBIDDEN");
  });

  it("deactivates and reactivates, audited, with optimistic locking", async () => {
    const r = await setCountryActive(ctx.superAdmin, {
      code: "GB",
      expectedVersion: 1,
      active: false,
    });
    expect(r).toEqual({ changed: true, version: 2 });
    expect(
      await errorCode(
        setCountryActive(ctx.superAdmin, {
          code: "GB",
          expectedVersion: 1,
          active: true,
        }),
      ),
    ).toBe("CONFLICT");
    const inactive = await listCountries(ctx.superAdmin, {
      status: "inactive",
    });
    expect(inactive.rows.map((x) => x.code)).toEqual(["GB"]);
    expect((await activeCountryOptions(db)).some((o) => o.value === "GB")).toBe(
      false,
    );
    expect(
      (await allCountryOptions(db)).find((o) => o.value === "GB")?.active,
    ).toBe(false);

    await setCountryActive(ctx.superAdmin, {
      code: "GB",
      expectedVersion: 2,
      active: true,
    });
    const entries = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.entityType, "country"));
    expect(entries.map((e) => e.action).sort()).toEqual([
      "country.activated",
      "country.deactivated",
    ]);
  });

  it("rejects unknown and malformed codes", async () => {
    expect(
      await errorCode(
        setCountryActive(ctx.superAdmin, {
          code: "ZZ",
          expectedVersion: 1,
          active: false,
        }),
      ),
    ).toBe("NOT_FOUND");
    expect(
      await errorCode(
        setCountryActive(ctx.superAdmin, {
          code: "gbr",
          expectedVersion: 1,
          active: false,
        }),
      ),
    ).toBe("VALIDATION");
  });

  it("existing clients keep a deactivated country; it cannot be newly chosen", async () => {
    const c = await createClient(ctx.superAdmin, {
      type: "company",
      name: "Country Keeper",
      countryCode: "FR",
    });
    await setCountryActive(ctx.superAdmin, {
      code: "FR",
      expectedVersion: 1,
      active: false,
    });
    const d = await getClient(ctx.superAdmin, c.clientId);
    expect(d.countryCode).toBe("FR");
    // Editing other fields keeps it.
    await updateClient(ctx.superAdmin, {
      clientId: c.clientId,
      expectedVersion: 1,
      industry: "Wine",
    });
    expect((await getClient(ctx.superAdmin, c.clientId)).countryCode).toBe(
      "FR",
    );
    expect(
      await errorCode(
        createClient(ctx.superAdmin, {
          type: "company",
          name: "New In France",
          countryCode: "FR",
        }),
      ),
    ).toBe("CONFLICT");
  });
});

describe("database rules", () => {
  it("no deletes, truncates, code changes, duplicates or invalid codes", async () => {
    expect(
      (
        await pool
          .query("delete from country where code = 'GB'")
          .catch((e) => e)
      ).code,
    ).toBe("42501");
    expect(
      (await pool.query("truncate country cascade").catch((e) => e)).code,
    ).toBe("42501");
    expect(
      (
        await pool
          .query("update country set code = 'XG' where code = 'GB'")
          .catch((e) => e)
      ).code,
    ).toBe("42501");
    expect(
      (
        await pool
          .query("insert into country (code, name) values ('GB', 'Duplicate')")
          .catch((e) => e)
      ).code,
    ).toBe("23505");
    expect(
      (
        await pool
          .query(
            "insert into country (code, name) values ('XQ', 'united kingdom')",
          )
          .catch((e) => e)
      ).code,
    ).toBe("23505");
    for (const bad of ["gb", "G1", "  "]) {
      expect(
        (
          await pool
            .query(
              "insert into country (code, name) values ($1, 'Invalid Place')",
              [bad],
            )
            .catch((e) => e)
        ).code,
      ).toBe("23514");
    }
  });

  it("a referenced country cannot be removed from under a client", async () => {
    await createClient(ctx.superAdmin, {
      type: "company",
      name: "Referencing Client",
      countryCode: "DE",
    });
    // The guard trigger refuses deletes; behind it, the foreign key restricts.
    const fk = await pool.query(
      `select confdeltype from pg_constraint where conrelid = 'client'::regclass and contype = 'f'
         and confrelid = 'country'::regclass`,
    );
    expect(fk.rows.map((r) => r.confdeltype)).toEqual(["r"]);
  });
});
