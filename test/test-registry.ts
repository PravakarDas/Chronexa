// A test-only module registry exercising scopes, prerequisites, module
// dependencies and sensitive fields. Never used by the application.
import { eq, sql } from "drizzle-orm";
import { pgTable, text, uuid } from "drizzle-orm/pg-core";
import { APP_MODULES } from "@/server/core/registry";
import { createRegistry, defineModule } from "@/server/core/registry/registry";

// Declared for SQL generation only; no such table exists.
export const thing = pgTable("thing", {
  id: uuid("id").primaryKey(),
  ownerId: uuid("owner_id"),
  price: text("price"),
  internalNote: text("internal_note"),
  title: text("title"),
});

// Test-only parent module (renamed from "clients" when the real Clients
// module was added, so the two keys cannot collide).
export const parentsModule = defineModule({
  key: "parents",
  label: "Parents",
  description: "",
  core: false,
  defaultEnabled: true,
  actions: { view: { label: "View" } },
});

export const thingsModule = defineModule({
  key: "things",
  label: "Things",
  description: "",
  core: false,
  defaultEnabled: true,
  dependsOn: ["parents"],
  actions: {
    view: { label: "View", scopes: ["own", "assigned", "all"] },
    edit: {
      label: "Edit",
      scopes: ["own", "assigned", "all"],
      requires: ["view"],
    },
    export: { label: "Export", requires: ["view"] },
    archive: { label: "Archive" },
  },
  fields: {
    financials: {
      label: "Price",
      sensitivity: "financial",
      properties: ["price"],
    },
    internal_notes: {
      label: "Internal notes",
      sensitivity: "internal",
      properties: ["internalNote"],
    },
  },
  scope: {
    own: (s) => eq(thing.ownerId, s.userId),
    assigned: (s) =>
      sql`exists (select 1 from thing_assignment a where a.thing_id = ${thing.id} and a.user_id = ${s.userId})`,
  },
  entityTypes: ["thing"],
});

export const testRegistry = createRegistry([
  ...APP_MODULES,
  parentsModule,
  thingsModule,
]);
