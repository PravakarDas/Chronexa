import { describe, expect, it } from "vitest";
import { appRegistry } from "@/server/core/registry";
import {
  createRegistry,
  defineModule,
  RegistryError,
  resolveEnabledModules,
} from "@/server/core/registry/registry";
import { sql } from "drizzle-orm";
import type { ModuleDef } from "@/server/core/registry/types";

const base = (over: Partial<ModuleDef> = {}): ModuleDef =>
  defineModule({
    key: "things",
    label: "Things",
    description: "",
    core: false,
    defaultEnabled: true,
    actions: { view: { label: "View" } },
    ...over,
  });

describe("registry validation", () => {
  it("accepts the application registry", () => {
    expect(appRegistry.modules.size).toBeGreaterThan(0);
    expect([...appRegistry.modules.keys()]).toEqual([
      "roles",
      "employees",
      "modules",
      "audit",
      "settings",
    ]);
  });

  it("marks roles, employees, modules, audit and settings as core", () => {
    for (const key of ["roles", "employees", "modules", "audit", "settings"]) {
      expect(appRegistry.getModule(key)?.core).toBe(true);
    }
  });

  const invalid: [string, ModuleDef[]][] = [
    ["duplicate module", [base(), base()]],
    ["bad module key", [base({ key: "Bad-Key" })]],
    ["no actions", [base({ actions: {} })]],
    ["action named fields", [base({ actions: { fields: { label: "x" } } })]],
    [
      "unknown scope",
      [base({ actions: { view: { label: "v", scopes: ["mine" as never] } } })],
    ],
    ["empty scopes", [base({ actions: { view: { label: "v", scopes: [] } } })]],
    [
      "own without builder",
      [base({ actions: { view: { label: "v", scopes: ["own"] } } })],
    ],
    [
      "assigned without builder",
      [
        base({
          actions: { view: { label: "v", scopes: ["assigned"] } },
          scope: { own: () => sql`true` },
        }),
      ],
    ],
    [
      "unknown requires",
      [base({ actions: { view: { label: "v", requires: ["nope"] } } })],
    ],
    [
      "requires cycle",
      [
        base({
          actions: {
            a: { label: "a", requires: ["b"] },
            b: { label: "b", requires: ["a"] },
          },
        }),
      ],
    ],
    ["unknown dependency", [base({ dependsOn: ["ghost"] })]],
    [
      "dependency cycle",
      [
        base({ key: "a", dependsOn: ["b"] }),
        base({ key: "b", dependsOn: ["a"] }),
      ],
    ],
    [
      "core depends on non-core",
      [base({ key: "a", core: true, dependsOn: ["b"] }), base({ key: "b" })],
    ],
    [
      "property in two field groups",
      [
        base({
          fields: {
            x: { label: "x", sensitivity: "financial", properties: ["price"] },
            y: { label: "y", sensitivity: "internal", properties: ["price"] },
          },
        }),
      ],
    ],
    [
      "duplicate entity type",
      [
        base({ key: "a", entityTypes: ["t"] }),
        base({ key: "b", entityTypes: ["t"] }),
      ],
    ],
  ];
  it.each(invalid)("rejects %s", (_name, defs) => {
    expect(() => createRegistry(defs)).toThrow(RegistryError);
  });
});

describe("permission key parsing", () => {
  const reg = createRegistry([
    base({
      fields: {
        money: {
          label: "Money",
          sensitivity: "financial",
          properties: ["price"],
        },
      },
    }),
  ]);

  it("parses actions and field levels", () => {
    expect(reg.parseKey("things.view")?.kind).toBe("action");
    const f = reg.parseKey("things.fields.money.edit");
    expect(f?.kind === "field" && f.level).toBe("edit");
  });

  it.each([
    "things.delete",
    "ghost.view",
    "things",
    "things.view.extra",
    "things.fields.money.write",
    "things.fields.ghost.read",
    "things.constructor",
    "things.fields.toString.read",
    "",
  ])("rejects unregistered key %j", (key) => {
    expect(reg.parseKey(key)).toBeNull();
  });

  it("lists every key", () => {
    expect(reg.allKeys()).toEqual([
      "things.view",
      "things.fields.money.read",
      "things.fields.money.edit",
    ]);
  });
});

describe("module enablement", () => {
  const reg = createRegistry([
    base({ key: "core_a", core: true }),
    base({ key: "opt_b" }),
    base({ key: "opt_c", dependsOn: ["opt_b"] }),
    base({ key: "opt_d", defaultEnabled: false }),
  ]);

  it("uses defaults when no settings exist", () => {
    expect([...resolveEnabledModules(reg, new Map())].sort()).toEqual([
      "core_a",
      "opt_b",
      "opt_c",
    ]);
  });

  it("never disables core modules", () => {
    expect(
      resolveEnabledModules(reg, new Map([["core_a", false]])).has("core_a"),
    ).toBe(true);
  });

  it("disables dependents of a disabled module", () => {
    const enabled = resolveEnabledModules(reg, new Map([["opt_b", false]]));
    expect(enabled.has("opt_b")).toBe(false);
    expect(enabled.has("opt_c")).toBe(false);
  });
});
