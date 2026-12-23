import { sql } from "drizzle-orm";
import { project } from "../../../modules/projects/schema";
import {
  assignedProjects,
  ownProjects,
} from "../../../modules/projects/scope-sql";
import { defineModule } from "../registry";

// Projects: the core business records. Optional module, enabled by default,
// depends on Clients (every project belongs to a client). No existing role
// receives these permissions; Super Admin holds them implicitly. Grant them
// in Administration → Roles.
//
// Record scope (projects.view, projects.view_activity):
//   own      = projects the employee owns (owner_user_id);
//   assigned = own, plus projects with a current assignment of the employee;
//   all      = every project.
// An assignment grants no permission by itself: it only widens the records
// that permissions held at the Assigned scope apply to.
//
// Mutating actions have no scope of their own: they apply only to projects
// inside the actor's projects.view scope (out-of-scope = not found).
// Status transitions:
//   open ↔ on_hold, open/on_hold → completed  change_status
//   open/on_hold → cancelled                  cancel (needs change_status)
//   completed/cancelled → open/on_hold        reopen (needs change_status)
//   completed ↔ cancelled                     never directly: reopen first
export const projectsModule = defineModule({
  key: "projects",
  label: "Projects",
  description:
    "Client projects, their statuses, assigned employees, notes, links and pricing terms.",
  core: false,
  defaultEnabled: true,
  dependsOn: ["clients"],
  actions: {
    view: { label: "View", scopes: ["own", "assigned", "all"] },
    create: {
      label: "Create",
      description:
        "Create projects for active clients you can see. You become the owner; choosing another owner needs View at the All scope.",
      requires: ["view"],
    },
    update: {
      label: "Edit",
      description:
        "Edit project details, Zoho applications and marketplace. Changing the owner also needs View at the All scope.",
      requires: ["view"],
    },
    manage_assignments: {
      label: "Manage assignments",
      description: "Assign employees to projects and remove them.",
      requires: ["view"],
    },
    change_status: {
      label: "Change status",
      description:
        "Move projects between open and on-hold statuses and complete them.",
      requires: ["view"],
    },
    cancel: {
      label: "Cancel",
      description: "Move an open project to a cancelled status.",
      requires: ["change_status"],
    },
    reopen: {
      label: "Reopen",
      description:
        "Return a completed or cancelled project to an open status (the client must be active).",
      requires: ["change_status"],
    },
    archive: {
      label: "Archive",
      description:
        "Archive a completed or cancelled project (read-only, hidden from defaults).",
      requires: ["view"],
    },
    restore: {
      label: "Restore",
      description: "Restore an archived project.",
      requires: ["view"],
    },
    manage_visibility: {
      label: "Manage client visibility",
      description:
        "Show a project in the client portal or hide it, including hiding an archived project.",
      requires: ["view"],
    },
    manage_links: {
      label: "Manage links",
      description: "Add, edit and remove external links.",
      requires: ["view"],
    },
    duplicate: {
      label: "Duplicate",
      description:
        "Create a new project from an existing one. Copying protected content needs the matching permissions.",
      requires: ["view", "create"],
    },
    view_activity: {
      label: "View activity",
      description: "See the history of changes to a project.",
      scopes: ["own", "assigned", "all"],
      requires: ["view"],
    },
    manage_statuses: {
      label: "Manage statuses",
      description:
        "Create, rename, recolour, reorder, activate and deactivate project statuses.",
      requires: ["view"],
    },
  },
  fields: {
    internal_notes: {
      label: "Internal notes",
      sensitivity: "internal",
      properties: ["internalNotes", "cancellationReason"],
    },
    // Property names are shared by project details (`pricing`), the pricing
    // form and the flat audit payloads of pricing events.
    pricing: {
      label: "Pricing",
      sensitivity: "financial",
      properties: [
        "pricing",
        "pricingModel",
        "currencyCode",
        "agreedAmount",
        "hourlyRate",
      ],
    },
  },
  scope: {
    own: (subject) => ownProjects(subject.userId),
    assigned: (subject) => assignedProjects(subject.userId),
  },
  entityTypes: ["project", "project_status"],
  // Global audit log: project entries (including assignment, link, pricing
  // and status events, which all use entity type "project") are shown only
  // for projects inside the viewer's projects.view scope.
  auditRecordScope: {
    project: {
      action: "view",
      recordIds: (where) =>
        sql`select ${project.id}::text from ${project}${where ? sql` where ${where}` : sql``}`,
    },
  },
  // Read-time privacy of project audit payloads (review L1 and L3,
  // 2026-12-16), including entries written before these rules:
  // - link titles and URLs are never shown (they may carry tokens or
  //   client details); new link entries store only the link id,
  //   visibility and change markers;
  // - the client id is shown only to readers who can see that client
  //   (clients.view scope), so project readers cannot learn which projects
  //   share a client.
  auditRedaction: {
    project: {
      omit: ["title", "url"],
      references: { clientId: "client" },
    },
  },
});
