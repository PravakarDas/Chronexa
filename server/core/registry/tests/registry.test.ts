import { describe, expect, it } from "vitest";
import { appRegistry } from "@/server/core/registry";
import {
  createRegistry,
  defineModule,
  RegistryError,
  resolveEnabledModules,
} from "@/server/core/registry/registry";
import { sql, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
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
      "clients",
      "projects",
      "tasks",
      "timesheets",
      "finance",
      "tags",
      "portal",
    ]);
  });

  it("registers Clients as an optional module with scoped view and field groups", () => {
    const m = appRegistry.getModule("clients")!;
    expect(m.core).toBe(false);
    expect(m.defaultEnabled).toBe(true);
    expect(m.actions.view.scopes).toEqual(["own", "assigned", "all"]);
    expect(m.actions.view_activity.scopes).toEqual(["own", "assigned", "all"]);
    for (const a of [
      "create",
      "update",
      "manage_contacts",
      "activate",
      "deactivate",
      "archive",
      "restore",
    ]) {
      expect(m.actions[a].scopes).toBeUndefined();
      expect(m.actions[a].requires).toEqual(["view"]);
    }
    expect(Object.keys(m.fields ?? {})).toEqual([
      "internal_notes",
      "contact_details",
    ]);
    expect(m.fields!.internal_notes.properties).toEqual(["internalNotes"]);
    expect(m.fields!.contact_details.properties).toEqual(
      expect.arrayContaining(["phone", "address", "email"]),
    );
    expect(appRegistry.moduleForEntityType("client")?.key).toBe("clients");
    // Reference data belongs to exactly one module (settings).
    expect(appRegistry.moduleForEntityType("reference_item")?.key).toBe(
      "settings",
    );
    expect(appRegistry.moduleForEntityType("country")?.key).toBe("settings");
  });

  // Compiles the condition with the PostgreSQL dialect (table and column
  // names are rendered; values become $n parameters).
  const dialect = new PgDialect();
  const sqlText = (q: SQL) => dialect.sqlToQuery(q).sql;

  it("Clients' assigned scope fails closed without projects.view", () => {
    const m = appRegistry.getModule("clients")!;
    const assigned = m.scope!.assigned!({
      userId: "u",
      grantScope: () => null,
    });
    // A plain SQL "false": no client is reached through a project.
    expect(sqlText(assigned)).toMatch(/false/);
    expect(sqlText(assigned)).not.toMatch(/project/);
  });

  it("Clients' assigned scope reaches clients through non-archived owned or assigned projects", () => {
    const m = appRegistry.getModule("clients")!;
    const asked: string[] = [];
    const withAssigned = m.scope!.assigned!({
      userId: "u",
      grantScope: (k) => {
        asked.push(k);
        return "assigned";
      },
    });
    // Only the projects.view grant is consulted (no scope recursion).
    expect(asked).toEqual(["projects.view"]);
    const text = sqlText(withAssigned);
    expect(text).toMatch(/archived_at/);
    expect(text).toMatch(/owner_user_id/);
    expect(text).toMatch(/project_assignment/);
    expect(text).toMatch(/removed_at/);
    // projects.view at Own: only owned projects count, never assignments.
    const withOwn = m.scope!.assigned!({
      userId: "u",
      grantScope: () => "own",
    });
    expect(sqlText(withOwn)).toMatch(/owner_user_id/);
    expect(sqlText(withOwn)).not.toMatch(/project_assignment/);
  });

  it("registers Projects as an optional module that depends on Clients", () => {
    const m = appRegistry.getModule("projects")!;
    expect(m.core).toBe(false);
    expect(m.defaultEnabled).toBe(true);
    expect(m.dependsOn).toEqual(["clients"]);
    expect(m.actions.view.scopes).toEqual(["own", "assigned", "all"]);
    expect(m.actions.view_activity.scopes).toEqual(["own", "assigned", "all"]);
    expect(m.actions.cancel.requires).toEqual(["change_status"]);
    expect(m.actions.reopen.requires).toEqual(["change_status"]);
    expect(m.actions.duplicate.requires).toEqual(["view", "create"]);
    for (const a of [
      "create",
      "update",
      "manage_assignments",
      "change_status",
      "archive",
      "restore",
      "manage_links",
      "manage_statuses",
    ]) {
      expect(m.actions[a].scopes).toBeUndefined();
      expect(m.actions[a].requires).toEqual(["view"]);
    }
    // Deferred features register nothing yet.
    expect(m.actions.manage_templates).toBeUndefined();
    expect(m.actions.manage_attachments).toBeUndefined();
    expect(Object.keys(m.fields ?? {})).toEqual(["internal_notes", "pricing"]);
    expect(m.fields!.internal_notes.properties).toEqual([
      "internalNotes",
      "cancellationReason",
    ]);
    expect(m.fields!.pricing.sensitivity).toBe("financial");
    expect(m.fields!.pricing.properties).toEqual(
      expect.arrayContaining(["pricing", "agreedAmount", "hourlyRate"]),
    );
    expect(appRegistry.moduleForEntityType("project")?.key).toBe("projects");
    expect(appRegistry.moduleForEntityType("project_status")?.key).toBe(
      "projects",
    );
  });

  it("registers Tasks as an optional module that depends on Projects", () => {
    const m = appRegistry.getModule("tasks")!;
    expect(m.label).toBe("Tasks & milestones");
    expect(m.core).toBe(false);
    expect(m.defaultEnabled).toBe(true);
    expect(m.dependsOn).toEqual(["projects"]);
    expect(Object.keys(m.actions)).toEqual([
      "view",
      "create",
      "update",
      "assign",
      "change_status",
      "cancel",
      "manage_dependencies",
      "manage_milestones",
      "manage_visibility",
      "manage_client_notes",
      "manage_milestone_visibility",
      "manage_statuses",
      "comment",
      "view_activity",
    ]);
    expect(m.actions.view.scopes).toEqual(["own", "assigned", "all"]);
    expect(m.actions.view_activity.scopes).toEqual(["own", "assigned", "all"]);
    expect(m.actions.view_activity.requires).toEqual(["view"]);
    expect(m.actions.cancel.requires).toEqual(["change_status"]);
    for (const a of [
      "create",
      "update",
      "assign",
      "change_status",
      "manage_dependencies",
      "manage_milestones",
      "manage_statuses",
      // 13.4.2: writing for clients, never implied by editing.
      "manage_client_notes",
      // T13 (approved 2026-12-17): internal comments.
      "comment",
    ]) {
      expect(m.actions[a].scopes).toBeUndefined();
      expect(m.actions[a].requires).toEqual(["view"]);
    }
    // No field groups. Bulk operations (T14) use the single-task permissions,
    // so they register no action of their own.
    expect(m.fields).toBeUndefined();
    expect(m.actions.bulk_update).toBeUndefined();
    for (const t of ["task", "milestone", "task_status"]) {
      expect(appRegistry.moduleForEntityType(t)?.key).toBe("tasks");
    }
    expect(Object.keys(m.auditRecordScope ?? {})).toEqual([
      "task",
      "milestone",
    ]);
    expect(m.auditRedaction?.task).toEqual({
      omit: ["description", "clientNotes", "body"],
      references: {
        projectId: "project",
        clientId: "client",
        parentTaskId: "task",
        predecessorTaskId: "task",
        successorTaskId: "task",
        milestoneId: "milestone",
      },
    });
    expect(m.auditRedaction?.milestone).toEqual({
      omit: ["description"],
      references: { projectId: "project", clientId: "client" },
    });
  });

  it("disabling Projects or Clients disables Tasks", () => {
    for (const off of ["projects", "clients"]) {
      const enabled = resolveEnabledModules(
        appRegistry,
        new Map([[off, false]]),
      );
      expect(enabled.has("tasks"), off).toBe(false);
    }
    expect(resolveEnabledModules(appRegistry, new Map()).has("tasks")).toBe(
      true,
    );
  });

  it("Tasks' own and assigned scopes: owned tasks; assignments and the project team", () => {
    const m = appRegistry.getModule("tasks")!;
    const subject = { userId: "u", grantScope: () => "all" as const };
    const own = sqlText(m.scope!.own!(subject));
    expect(own).toMatch(/"task"\."owner_user_id"/);
    expect(own).not.toMatch(/assignment/);
    const assigned = sqlText(m.scope!.assigned!(subject));
    expect(assigned).toMatch(/task_assignment/);
    expect(assigned).toMatch(/project_assignment/);
    expect(assigned).toMatch(/removed_at/);
    expect(assigned).toMatch(/"project"\."owner_user_id"/);
  });

  it("Tasks' base scope is the projects.view scope, read through grantScope only", () => {
    const base = appRegistry.getModule("tasks")!.scope!.base!;
    const asked: string[] = [];
    const at = (scope: "own" | "assigned" | "all" | null) =>
      base({
        userId: "u",
        grantScope: (k) => {
          asked.push(k);
          return scope;
        },
      });
    // Fails closed without projects.view.
    const none = at(null)!;
    expect(sqlText(none)).toMatch(/false/);
    expect(sqlText(none)).not.toMatch(/project/);
    // projects.view All: no limit.
    expect(at("all")).toBeUndefined();
    // Own: owned projects only; Assigned: owned or team projects.
    const own = sqlText(at("own")!);
    expect(own).toMatch(/"project"\."owner_user_id"/);
    expect(own).not.toMatch(/project_assignment/);
    const assigned = sqlText(at("assigned")!);
    expect(assigned).toMatch(/project_assignment/);
    expect(own).toMatch(/"task"\."project_id"/);
    expect(new Set(asked)).toEqual(new Set(["projects.view"]));
  });

  it("registers Timesheets as an optional module that depends on Projects", () => {
    const m = appRegistry.getModule("timesheets")!;
    expect(m.core).toBe(false);
    expect(m.defaultEnabled).toBe(true);
    expect(m.dependsOn).toEqual(["projects"]);
    expect(Object.keys(m.actions)).toEqual([
      "view",
      "create",
      "update",
      "void",
      "plan_hours",
      "view_reports",
      "view_activity",
    ]);
    for (const a of ["view", "create", "update", "void", "view_activity"]) {
      expect(m.actions[a].scopes, a).toEqual(["own", "assigned", "all"]);
    }
    for (const a of [
      "create",
      "update",
      "void",
      "plan_hours",
      "view_reports",
      "view_activity",
    ]) {
      expect(m.actions[a].requires, a).toEqual(["view"]);
    }
    expect(m.actions.plan_hours.scopes).toBeUndefined();
    expect(m.actions.view_reports.scopes).toBeUndefined();
    expect(Object.keys(m.fields ?? {})).toEqual([
      "billing",
      "client_hours",
      "estimates",
    ]);
    expect(m.fields!.billing.properties).toEqual([
      "billableMinutes",
      "nonBillableMinutes",
      "billableByDefault",
    ]);
    expect(m.fields!.billing.sensitivity).toBe("financial");
    expect(m.fields!.client_hours.properties).toEqual([
      "proposedMinutes",
      "approvedMinutes",
    ]);
    expect(m.fields!.client_hours.sensitivity).toBe("financial");
    expect(m.fields!.estimates.properties).toEqual(["estimatedMinutes"]);
    for (const t of ["time_entry", "time_budget", "project_time_setting"]) {
      expect(appRegistry.moduleForEntityType(t)?.key).toBe("timesheets");
    }
    expect(Object.keys(m.auditRecordScope ?? {})).toEqual([
      "time_entry",
      "time_budget",
      "project_time_setting",
    ]);
    expect(m.auditRedaction?.time_entry?.omit).toEqual([
      "description",
      "overrideReason",
      "voidReason",
    ]);
    expect(m.auditRedaction?.time_entry?.references).toMatchObject({
      projectId: "project",
      clientId: "client",
      taskId: "task",
      replacedByEntryId: "time_entry",
    });
  });

  it("registers Portal as an optional module, off by default, on Projects only", () => {
    const m = appRegistry.getModule("portal")!;
    expect(m.core).toBe(false);
    expect(m.dependsOn).toEqual(["projects"]);
    expect(m.actions.view.requires).toBeUndefined();
    expect(m.actions.manage_access.requires).toEqual(["view"]);
    expect(m.actions.revoke_sessions.requires).toEqual(["view"]);
    expect(Object.keys(m.actions)).toHaveLength(3);

    const enabled = (...settings: [string, boolean][]) =>
      resolveEnabledModules(appRegistry, new Map(settings));
    expect(enabled().has("portal")).toBe(false);
    expect(enabled(["portal", true]).has("portal")).toBe(true);
    for (const off of ["projects", "clients"]) {
      expect(enabled(["portal", true], [off, false]).has("portal")).toBe(false);
    }
    // Tasks, Timesheets and Finance are neither needed nor switched on.
    const alone = enabled(
      ["portal", true],
      ["tasks", false],
      ["timesheets", false],
    );
    expect(alone.has("portal")).toBe(true);
    for (const other of ["tasks", "timesheets", "finance"]) {
      expect(alone.has(other), other).toBe(false);
    }
  });

  it("registers the publishing permissions with their prerequisites, visible to the role editor", () => {
    const actions = appRegistry
      .toView()
      .modules.flatMap((m) => m.actions.map((a) => [a.key, a] as const));
    const view = new Map(actions);
    for (const [key, requires] of [
      ["portal.view", []],
      ["portal.manage_access", ["view"]],
      ["portal.revoke_sessions", ["view"]],
      ["projects.manage_visibility", ["view"]],
      ["tasks.manage_visibility", ["view"]],
      ["tasks.manage_client_notes", ["view"]],
      ["tasks.manage_milestone_visibility", ["manage_milestones"]],
    ] as const) {
      expect(view.get(key), key).toMatchObject({ scopes: null, requires });
    }
  });

  it("disabling Projects or Clients disables Timesheets; disabling Tasks does not", () => {
    for (const off of ["projects", "clients"]) {
      const enabled = resolveEnabledModules(
        appRegistry,
        new Map([[off, false]]),
      );
      expect(enabled.has("timesheets"), off).toBe(false);
    }
    const noTasks = resolveEnabledModules(
      appRegistry,
      new Map([["tasks", false]]),
    );
    expect(noTasks.has("timesheets")).toBe(true);
  });

  it("Timesheets scopes: own entries; owned or team projects; base keeps own entries", () => {
    const m = appRegistry.getModule("timesheets")!;
    const subject = { userId: "u", grantScope: () => "all" as const };
    const own = sqlText(m.scope!.own!(subject));
    expect(own).toMatch(/"time_entry"\."user_id"/);
    expect(own).not.toMatch(/project_assignment/);
    const assigned = sqlText(m.scope!.assigned!(subject));
    expect(assigned).toMatch(/project_assignment/);
    expect(assigned).toMatch(/removed_at/);
    expect(assigned).toMatch(/"project"\."owner_user_id"/);
    const base = m.scope!.base!;
    const at = (scope: "own" | "assigned" | "all" | null) =>
      base({ userId: "u", grantScope: () => scope });
    // projects.view All: no limit.
    expect(at("all")).toBeUndefined();
    // No projects.view: own entries only (the historical read exception).
    const none = sqlText(at(null)!);
    expect(none).toMatch(/"time_entry"\."user_id"/);
    expect(none).toMatch(/false/);
    // Narrower projects.view: own entries or visible projects.
    expect(sqlText(at("own")!)).toMatch(/"project"\."owner_user_id"/);
  });

  it("milestone audit ids follow the viewer's projects.view scope", () => {
    const m = appRegistry.getModule("tasks")!;
    const ids = (scope: "own" | "all" | null) =>
      sqlText(
        m.auditRecordScope!.milestone.recordIds(undefined, {
          userId: "u",
          grantScope: () => scope,
        }),
      );
    expect(ids(null)).toMatch(/where false/);
    expect(ids("all")).not.toMatch(/where/);
    expect(ids("own")).toMatch(/"milestone"\."project_id"/);
  });

  it("rejects an audit record scope for an entity type the module does not own", () => {
    expect(() =>
      createRegistry([
        base({
          actions: { view: { label: "View", scopes: ["all"] } },
          entityTypes: ["thing"],
          auditRecordScope: {
            other: { action: "view", recordIds: () => sql`select 1` },
          },
        }),
      ]),
    ).toThrow(RegistryError);
  });

  it("rejects an audit record scope that names an unscoped action", () => {
    expect(() =>
      createRegistry([
        base({
          entityTypes: ["thing"],
          auditRecordScope: {
            thing: { action: "view", recordIds: () => sql`select 1` },
          },
        }),
      ]),
    ).toThrow(RegistryError);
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
