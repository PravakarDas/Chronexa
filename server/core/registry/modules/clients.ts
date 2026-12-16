import { eq, sql } from "drizzle-orm";
import { client } from "../../../modules/clients/schema";
import { defineModule } from "../registry";

// Clients and their contacts. Optional module (Projects will depend on it).
// No existing role receives these permissions; Super Admin holds them
// implicitly. Grant them in Administration → Roles.
//
// Record scope (clients.view, clients.view_activity):
//   own      = clients whose owner (owner_user_id) is the employee;
//   assigned = own, plus clients reached through the employee's authorised
//              project assignments. Project Management does not exist yet,
//              so the assigned part matches nothing (fails closed) and
//              Assigned currently gives exactly the Own clients;
//   all      = every client.
// Developers are assigned to projects, never directly to clients, so client
// ownership is not an assignment.
//
// Mutating actions have no scope of their own: they apply only to clients
// inside the actor's clients.view scope. Contacts, notes and activity are
// always reached through their parent client.
export const clientsModule = defineModule({
  key: "clients",
  label: "Clients",
  description:
    "Client companies and individuals, their contacts and internal notes.",
  core: false,
  defaultEnabled: true,
  actions: {
    view: { label: "View", scopes: ["own", "assigned", "all"] },
    create: {
      label: "Create",
      description:
        "Create clients. Adding a primary contact on the create form also needs Manage contacts.",
      requires: ["view"],
    },
    update: {
      label: "Edit",
      description:
        "Edit client details. Changing the owner also needs View at the All scope.",
      requires: ["view"],
    },
    manage_contacts: {
      label: "Manage contacts",
      description:
        "Add, edit, deactivate and reactivate contacts and change the primary contact.",
      requires: ["view"],
    },
    activate: {
      label: "Activate",
      description: "Reactivate an inactive client.",
      requires: ["view"],
    },
    deactivate: {
      label: "Deactivate",
      description: "Pause a client relationship.",
      requires: ["view"],
    },
    archive: {
      label: "Archive",
      description: "Make a client read-only and hide it from lists.",
      requires: ["view"],
    },
    restore: {
      label: "Restore",
      description: "Return an archived client to inactive.",
      requires: ["view"],
    },
    view_activity: {
      label: "View activity",
      description: "See the history of changes to a client and its contacts.",
      scopes: ["own", "assigned", "all"],
      requires: ["view"],
    },
  },
  fields: {
    internal_notes: {
      label: "Internal notes",
      sensitivity: "internal",
      properties: ["internalNotes"],
    },
    // Property names are shared by client records (phone, address), contact
    // records (email, phone), list rows (primaryContact*) and the flat audit
    // payloads of client and contact events.
    contact_details: {
      label: "Contact details",
      sensitivity: "personal",
      properties: [
        "phone",
        "address",
        "email",
        "primaryContactEmail",
        "primaryContactPhone",
      ],
    },
  },
  scope: {
    own: (subject) => eq(client.ownerUserId, subject.userId),
    // Fails closed until Project Management exists (see above).
    assigned: () => sql`false`,
  },
  entityTypes: ["client"],
  // Global audit log: client entries are shown only for clients inside the
  // viewer's clients.view scope.
  auditRecordScope: {
    client: {
      action: "view",
      recordIds: (where) =>
        sql`select ${client.id}::text from ${client}${where ? sql` where ${where}` : sql``}`,
    },
  },
});
