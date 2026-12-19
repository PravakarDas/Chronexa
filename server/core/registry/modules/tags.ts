import { sql } from "drizzle-orm";
import { tag } from "../../../modules/tags/schema";
import {
  assignedTags,
  ownTags,
  visibleTags,
} from "../../../modules/tags/scope-sql";
import { defineModule } from "../registry";

// Zoho tags and commissions (Day 10, approved decisions D1–D19 in
// docs/plans/zoho-tags-commission.md). Optional module, DISABLED by default,
// depends on Projects (and so on Clients); Tasks and Finance are optional.
// No existing role receives these permissions; Super Admin holds them
// implicitly. Grant them in Administration → Roles.
//
// Record scope:
//   own      = tags the employee is a selected developer of;
//   assigned = own, plus tags of projects they own or are on the team of;
//   all      = every tag;
// and at every scope the project must be inside projects.view and a linked
// task inside tasks.view (base).
//
// Own commissions have their own permission and read path
// (view_own_commissions): tags.view alone never shows an amount.
export const tagsModule = defineModule({
  key: "tags",
  label: "Zoho tags",
  description:
    "Zoho customer tagging records and the developer commissions they earn.",
  core: false,
  defaultEnabled: false,
  dependsOn: ["projects"],
  actions: {
    view: {
      label: "View",
      description:
        "See tags in scope (inside your Projects and Tasks scopes). Customer, notes, developers and amounts need the field groups.",
      scopes: ["own", "assigned", "all"],
    },
    create: {
      label: "Create",
      description:
        "Create pending tags in projects you own or work on (Assigned) or any visible project (All). Needs Customer Edit, and Developers Edit to select developers.",
      scopes: ["assigned", "all"],
      requires: ["view"],
    },
    update: {
      label: "Edit",
      description:
        "Edit tags in scope: task and notes; while pending also customer, application, request date and developers. Needs Edit of each field group changed.",
      scopes: ["assigned", "all"],
      requires: ["view"],
    },
    change_status: {
      label: "Change status",
      description:
        "Mark tags as tagged, tagged before, rejected or disassociated, and reopen them. This records and reverses commissions, also the user's own: grant it only to trusted managers.",
      scopes: ["assigned", "all"],
      requires: ["view"],
    },
    correct_commissions: {
      label: "Correct commissions",
      description:
        "Correct the developers or rate of a recorded commission and, with Change status, undo an incorrect tagging. Needs Commissions Edit (and Developers Edit to correct).",
      scopes: ["assigned", "all"],
      requires: ["view"],
    },
    manage_rules: {
      label: "Manage rates",
      description:
        "Add, retire and correct commission rates. Needs Commissions Edit.",
      requires: ["view"],
    },
    view_reports: {
      label: "View reports",
      description:
        "Tag and commission reports, limited to tags in scope; totals only when nothing is hidden.",
      requires: ["view"],
    },
    view_activity: {
      label: "View activity",
      description: "See the history of tags in scope.",
      scopes: ["own", "assigned", "all"],
      requires: ["view"],
    },
    // Deliberately without `requires`: it is the only Tags permission a
    // developer needs, and it opens no tag record.
    view_own_commissions: {
      label: "View own commissions",
      description:
        "See your own commission shares, also of projects you have left (shown as restricted, without project, customer or colleagues).",
    },
  },
  // Property names are shared by service results and the flat audit payloads.
  fields: {
    customer: {
      label: "Customer email",
      sensitivity: "personal",
      properties: ["customerEmail"],
    },
    notes: {
      label: "Notes and reasons",
      sensitivity: "internal",
      properties: ["notes", "statusReason", "reason", "voidReason"],
    },
    developers: {
      label: "Selected developers",
      sensitivity: "personal",
      properties: ["developers", "developerUserIds"],
    },
    // Shares also need Developers Read (tag-service.ts). The split is equal,
    // so Developers Read plus one share reveals the others (accepted).
    commissions: {
      label: "Commissions",
      sensitivity: "financial",
      properties: [
        "commissionAmount",
        "commissionRuleId",
        "rateAmount",
        "shares",
        "commissions",
        "grossAmount",
        "correctionAmount",
        "disassociationAmount",
        "netAmount",
      ],
    },
  },
  scope: {
    own: (subject) => ownTags(subject.userId),
    assigned: (subject) => assignedTags(subject.userId),
    base: visibleTags,
  },
  entityTypes: ["tag", "tag_commission_rule"],
  // Rates belong to no record: audit.view shows the entries, with the amount
  // masked without Commissions Read.
  auditRecordScope: {
    tag: {
      action: "view",
      recordIds: (where) =>
        sql`select ${tag.id}::text from ${tag}${where ? sql` where ${where}` : sql``}`,
    },
  },
  auditRedaction: {
    tag: {
      // Never written either.
      omit: ["notes", "statusReason", "reason"],
      references: { projectId: "project", clientId: "client", taskId: "task" },
    },
    tag_commission_rule: { omit: ["reason", "voidReason"] },
  },
});
