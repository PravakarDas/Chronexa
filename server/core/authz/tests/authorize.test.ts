import { describe, expect, it } from "vitest";
import { db } from "@/db";
import type { Actor } from "@/server/core/authz/actor";
import { authorize, can } from "@/server/core/authz/authorize";
import { buildClientPermissions } from "@/server/core/authz/client-permissions";
import { AppError } from "@/server/core/authz/errors";
import {
  actorHolds,
  grantableKeys,
  grantsBeyondActor,
} from "@/server/core/authz/escalation";
import {
  assertQueryableFields,
  assertWritableFields,
  canField,
  maskFields,
} from "@/server/core/authz/fields";
import { scopeWhere } from "@/server/core/authz/scope";
import { resolveEnabledModules } from "@/server/core/registry/registry";
import type { Scope } from "@/server/core/registry/types";
import { testRegistry, thing } from "@/test/test-registry";

const reg = testRegistry;

function makeActor(
  grants: Record<string, Scope | null>,
  over: Partial<Actor> = {},
  disabled: string[] = [],
): Actor {
  return {
    userId: "00000000-0000-0000-0000-000000000001",
    name: "T",
    email: "t@example.test",
    employee: { status: "active", isProtected: false },
    role: {
      id: "r",
      key: "r",
      name: "R",
      isProtected: false,
      isActive: true,
      archived: false,
    },
    hasAccess: true,
    isSuperAdmin: false,
    grants: new Map(Object.entries(grants)),
    enabledModules: resolveEnabledModules(
      reg,
      new Map(disabled.map((k) => [k, false])),
    ),
    context: { via: "test" },
    ...over,
  };
}

const superAdmin = () =>
  makeActor(
    {},
    {
      isSuperAdmin: true,
      employee: { status: "active", isProtected: true },
      role: {
        id: "s",
        key: "s",
        name: "Super",
        isProtected: true,
        isActive: true,
        archived: false,
      },
    },
  );

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof AppError) return e.code;
    throw e;
  }
  return "ALLOWED";
}

describe("decision order (fail closed)", () => {
  it("1. no actor → UNAUTHENTICATED", () => {
    expect(codeOf(() => authorize(null, "things.view", reg))).toBe(
      "UNAUTHENTICATED",
    );
  });

  it("2-3. no staff access → NO_ACCESS, even with grants", () => {
    const a = makeActor({ "things.view": "all" }, { hasAccess: false });
    expect(codeOf(() => authorize(a, "things.view", reg))).toBe("NO_ACCESS");
  });

  it("4. unregistered key → UNKNOWN_PERMISSION, even for Super Admin", () => {
    const a = makeActor({ "things.delete": null });
    expect(codeOf(() => authorize(a, "things.delete", reg))).toBe(
      "UNKNOWN_PERMISSION",
    );
    expect(codeOf(() => authorize(superAdmin(), "ghost.view", reg))).toBe(
      "UNKNOWN_PERMISSION",
    );
    expect(
      codeOf(() =>
        authorize(superAdmin(), "things.fields.financials.read", reg),
      ),
    ).toBe("UNKNOWN_PERMISSION");
  });

  it("5. disabled module → MODULE_DISABLED, including Super Admin", () => {
    const a = makeActor({ "things.view": "all" }, {}, ["things"]);
    expect(codeOf(() => authorize(a, "things.view", reg))).toBe(
      "MODULE_DISABLED",
    );
    const sa = { ...superAdmin(), enabledModules: a.enabledModules };
    expect(codeOf(() => authorize(sa, "things.view", reg))).toBe(
      "MODULE_DISABLED",
    );
  });

  it("5. disabled dependency disables the module", () => {
    const a = makeActor({ "things.view": "all" }, {}, ["clients"]);
    expect(codeOf(() => authorize(a, "things.view", reg))).toBe(
      "MODULE_DISABLED",
    );
  });

  it("6. Super Admin gets the widest scope", () => {
    expect(authorize(superAdmin(), "things.view", reg).scope).toBe("all");
    expect(authorize(superAdmin(), "things.export", reg).scope).toBeNull();
  });

  it("7. no grant → FORBIDDEN", () => {
    expect(codeOf(() => authorize(makeActor({}), "things.view", reg))).toBe(
      "FORBIDDEN",
    );
  });

  it("7. returns the stored scope", () => {
    expect(
      authorize(makeActor({ "things.view": "assigned" }), "things.view", reg)
        .scope,
    ).toBe("assigned");
  });

  it("7. scope the registry no longer allows → FORBIDDEN", () => {
    expect(
      codeOf(() =>
        authorize(
          makeActor({ "employees.view": "assigned" }),
          "employees.view",
          reg,
        ),
      ),
    ).toBe("FORBIDDEN");
  });

  it("7. scoped action stored without scope → FORBIDDEN", () => {
    expect(
      codeOf(() =>
        authorize(makeActor({ "things.view": null }), "things.view", reg),
      ),
    ).toBe("FORBIDDEN");
  });

  it("7. unscoped action stored with a scope → FORBIDDEN", () => {
    expect(
      codeOf(() =>
        authorize(
          makeActor({ "things.archive": "all" }),
          "things.archive",
          reg,
        ),
      ),
    ).toBe("FORBIDDEN");
  });

  it("8. missing prerequisite → MISSING_PREREQUISITE", () => {
    expect(
      codeOf(() =>
        authorize(makeActor({ "things.edit": "own" }), "things.edit", reg),
      ),
    ).toBe("MISSING_PREREQUISITE");
    expect(
      codeOf(() =>
        authorize(makeActor({ "things.export": null }), "things.export", reg),
      ),
    ).toBe("MISSING_PREREQUISITE");
  });

  it("8. prerequisite narrower than the action → MISSING_PREREQUISITE", () => {
    const a = makeActor({ "things.view": "own", "things.edit": "all" });
    expect(codeOf(() => authorize(a, "things.edit", reg))).toBe(
      "MISSING_PREREQUISITE",
    );
    const ok = makeActor({ "things.view": "all", "things.edit": "own" });
    expect(authorize(ok, "things.edit", reg).scope).toBe("own");
  });

  it("can() mirrors authorize()", () => {
    expect(can(makeActor({ "things.view": "own" }), "things.view", reg)).toBe(
      true,
    );
    expect(can(makeActor({}), "things.view", reg)).toBe(false);
    expect(can(null, "things.view", reg)).toBe(false);
  });
});

describe("data scopes", () => {
  const sqlFor = (scope: Scope) => {
    const a = makeActor({ "things.view": scope });
    const g = authorize(a, "things.view", reg);
    const where = scopeWhere(a, g, reg);
    return db.select().from(thing).where(where).toSQL();
  };

  it("own → owner condition only", () => {
    const q = sqlFor("own");
    expect(q.sql).toContain('"thing"."owner_id" = $1');
    expect(q.sql).not.toContain("thing_assignment");
  });

  it("assigned → own OR assigned", () => {
    const q = sqlFor("assigned");
    expect(q.sql).toContain('"thing"."owner_id" = $1');
    expect(q.sql).toContain(" or ");
    expect(q.sql).toContain("thing_assignment");
  });

  it("all → no condition", () => {
    expect(sqlFor("all").sql).not.toContain("where");
  });

  it("a module without scope builders yields false (fail closed)", () => {
    const a = makeActor({ "employees.view": "own" });
    const where = scopeWhere(
      a,
      { key: "x", moduleKey: "roles", action: "view", scope: "own" },
      reg,
    );
    expect(db.select().from(thing).where(where).toSQL().sql).toContain("false");
  });
});

describe("sensitive fields", () => {
  const record = {
    id: "1",
    title: "T",
    price: "100.00",
    internalNote: "secret",
  };

  it("none → hidden from results; read → visible; edit implies read", () => {
    expect(maskFields(makeActor({}), "things", record, reg)).toEqual({
      id: "1",
      title: "T",
    });
    expect(
      maskFields(
        makeActor({ "things.fields.financials.read": null }),
        "things",
        record,
        reg,
      ),
    ).toEqual({
      id: "1",
      title: "T",
      price: "100.00",
    });
    const editor = makeActor({ "things.fields.internal_notes.edit": null });
    expect(canField(editor, "things", "internal_notes", "read", reg)).toBe(
      true,
    );
    expect(maskFields(editor, "things", record, reg)).toHaveProperty(
      "internalNote",
    );
  });

  it("financial and internal-note permissions are independent", () => {
    const a = makeActor({ "things.fields.financials.edit": null });
    expect(canField(a, "things", "financials", "edit", reg)).toBe(true);
    expect(canField(a, "things", "internal_notes", "read", reg)).toBe(false);
  });

  it("rejects writes to fields without edit permission", () => {
    const reader = makeActor({ "things.fields.financials.read": null });
    expect(
      codeOf(() => assertWritableFields(reader, "things", { price: "1" }, reg)),
    ).toBe("FIELD_FORBIDDEN");
    expect(
      codeOf(() => assertWritableFields(reader, "things", { title: "x" }, reg)),
    ).toBe("ALLOWED");
  });

  it("rejects sorting, filtering, search or totals on unreadable fields", () => {
    expect(
      codeOf(() =>
        assertQueryableFields(makeActor({}), "things", ["price"], reg),
      ),
    ).toBe("FIELD_FORBIDDEN");
    expect(
      codeOf(() =>
        assertQueryableFields(
          makeActor({ "things.fields.financials.read": null }),
          "things",
          ["price"],
          reg,
        ),
      ),
    ).toBe("ALLOWED");
  });

  it("field grants stored with a scope are ignored", () => {
    expect(
      canField(
        makeActor({ "things.fields.financials.read": "all" }),
        "things",
        "financials",
        "read",
        reg,
      ),
    ).toBe(false);
  });

  it("disabled module hides its fields; Super Admin sees all fields", () => {
    expect(
      canField(
        makeActor({ "things.fields.financials.read": null }, {}, ["things"]),
        "things",
        "financials",
        "read",
        reg,
      ),
    ).toBe(false);
    expect(
      canField(superAdmin(), "things", "internal_notes", "edit", reg),
    ).toBe(true);
  });

  it("no access → no fields", () => {
    expect(
      canField(
        makeActor(
          { "things.fields.financials.read": null },
          { hasAccess: false },
        ),
        "things",
        "financials",
        "read",
        reg,
      ),
    ).toBe(false);
  });
});

describe("escalation helpers", () => {
  const admin = makeActor({
    "things.view": "assigned",
    "things.archive": null,
    "things.fields.financials.read": null,
  });

  it("actorHolds respects scope rank and field levels", () => {
    expect(actorHolds(admin, "things.view", "own", reg)).toBe(true);
    expect(actorHolds(admin, "things.view", "assigned", reg)).toBe(true);
    expect(actorHolds(admin, "things.view", "all", reg)).toBe(false);
    expect(actorHolds(admin, "things.archive", null, reg)).toBe(true);
    expect(actorHolds(admin, "things.fields.financials.read", null, reg)).toBe(
      true,
    );
    expect(actorHolds(admin, "things.fields.financials.edit", null, reg)).toBe(
      false,
    );
    expect(actorHolds(admin, "things.unknown", null, reg)).toBe(false);
  });

  it("grantsBeyondActor lists what the actor cannot grant", () => {
    const target = new Map<string, Scope | null>([
      ["things.view", "all"],
      ["things.archive", null],
      ["things.export", null],
    ]);
    expect(grantsBeyondActor(admin, target, reg).sort()).toEqual([
      "things.export",
      "things.view",
    ]);
  });

  it("grantableKeys gives the widest grantable scope", () => {
    const g = grantableKeys(admin, reg);
    expect(g["things.view"]).toBe("assigned");
    expect(g["things.archive"]).toBe(true);
    expect(g["things.edit"]).toBeUndefined();
    expect(grantableKeys(superAdmin(), reg)["things.view"]).toBe("all");
  });
});

describe("client permission snapshot", () => {
  it("contains only effective permissions", () => {
    const a = makeActor({
      "things.view": "own",
      "things.edit": "own",
      "things.export": null,
    });
    const snap = buildClientPermissions(a, reg);
    expect(snap.allowed["things.view"]).toBe("own");
    expect(snap.allowed["things.edit"]).toBe("own");
    expect(snap.allowed["things.export"]).toBe(null);
    expect("roles.view" in snap.allowed).toBe(false);
  });
});
