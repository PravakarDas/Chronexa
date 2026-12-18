import { sql } from "drizzle-orm";
import {
  projectTimeSetting,
  timeBudget,
  timeEntry,
} from "../../../modules/timesheets/schema";
import {
  assignedEntries,
  budgetsVisibleCondition,
  entriesInVisibleProjects,
  ownEntries,
  projectIdVisible,
} from "../../../modules/timesheets/scope-sql";
import { defineModule } from "../registry";

// Timesheets (Day 7, approved 2026-12-18: decisions D1–D16,
// docs/plans/timesheets.md). Optional module, enabled by default, depends
// on Projects (and so on Clients). Task-linked features also need Tasks
// enabled; project-level time works without it. No existing role receives
// these permissions; Super Admin holds them implicitly. Grant them in
// Administration → Roles.
//
// Record scope (view, create, update, void, view_activity), D9:
//   own      = entries of the employee;
//   assigned = own, plus entries of projects the employee owns or is
//              currently on the team of;
//   all      = every entry;
// and at every scope (All included) the entry's project must be inside the
// employee's projects.view scope, except for the employee's own entries
// (base): the narrow historical read exception. It never grants a write
// (writes need the project visible) and never reveals a hidden project's,
// task's or client's name or id.
//
// create, update and void are scoped too: Own = your own entries; Assigned
// = entries of employees in projects you own or are on the team of; All =
// any eligible employee. plan_hours and view_reports have no scope of their
// own: they apply only to visible projects and tasks, and reports only to
// entries inside the view scope.
//
// Field groups (None / Read / Edit):
//   billing      — billable and non-billable minutes, the project billing
//                  default (writing billable minutes needs update + Edit;
//                  the project default needs plan_hours + Edit);
//   client_hours — proposed and approved hours (plan_hours + Edit);
//   estimates    — estimated development hours (plan_hours + Edit).
// Without Read, these values are never selected for the browser, filtered,
// sorted or totalled, and are removed from activity, the audit log and CSV.
export const timesheetsModule = defineModule({
  key: "timesheets",
  label: "Timesheets",
  description:
    "Manual time entries with work sessions, planned hours (proposed, approved, estimated) and billable time.",
  core: false,
  defaultEnabled: true,
  dependsOn: ["projects"],
  actions: {
    view: {
      label: "View",
      description:
        "See time entries and actual time in scope. Your own entries stay visible after you leave a project (restricted details hidden).",
      scopes: ["own", "assigned", "all"],
    },
    create: {
      label: "Create",
      description:
        "Record time. Own: for yourself; Assigned: for eligible employees of projects you own or are on the team of; All: for any eligible employee.",
      scopes: ["own", "assigned", "all"],
      requires: ["view"],
    },
    update: {
      label: "Edit",
      description:
        "Edit time entries in scope: duration, sessions, override, task, date and notes. Billable minutes also need billing Edit.",
      scopes: ["own", "assigned", "all"],
      requires: ["view"],
    },
    void: {
      label: "Void",
      description:
        "Void time entries in scope (final, with a reason), and move them to another project.",
      scopes: ["own", "assigned", "all"],
      requires: ["view"],
    },
    plan_hours: {
      label: "Plan hours",
      description:
        "Set planned hours of visible projects and tasks. Which values depends on the field groups: proposed and approved hours (Client hours Edit), estimates (Estimates Edit), the project billing default (Billing Edit).",
      requires: ["view"],
    },
    view_reports: {
      label: "View reports",
      description:
        "Time reports and team summaries, limited to the entries you can view.",
      requires: ["view"],
    },
    view_activity: {
      label: "View activity",
      description:
        "See the history of time entries in scope, planned hours and project billing defaults.",
      scopes: ["own", "assigned", "all"],
      requires: ["view"],
    },
  },
  // Property names are shared by entry and planned-hour results and by the
  // flat audit payloads of timesheet events.
  fields: {
    billing: {
      label: "Billing",
      sensitivity: "financial",
      properties: [
        "billableMinutes",
        "nonBillableMinutes",
        "billableByDefault",
      ],
    },
    client_hours: {
      label: "Client hours (proposed and approved)",
      sensitivity: "financial",
      properties: ["proposedMinutes", "approvedMinutes"],
    },
    estimates: {
      label: "Estimates",
      sensitivity: "internal",
      properties: ["estimatedMinutes"],
    },
  },
  scope: {
    own: (subject) => ownEntries(subject.userId),
    assigned: (subject) => assignedEntries(subject.userId),
    base: (subject) =>
      entriesInVisibleProjects(
        subject.userId,
        subject.grantScope("projects.view"),
      ),
  },
  entityTypes: ["time_entry", "time_budget", "project_time_setting"],
  // Global audit log and CSV: entry events only for entries inside the
  // viewer's timesheets.view scope; planned-hour and billing-default events
  // only for holders of timesheets.view, for visible projects (and visible
  // tasks for task-level planned hours). The own-entry exception never
  // widens the latter two.
  auditRecordScope: {
    time_entry: {
      action: "view",
      recordIds: (where) =>
        sql`select ${timeEntry.id}::text from ${timeEntry}${where ? sql` where ${where}` : sql``}`,
    },
    time_budget: {
      action: "view",
      recordIds: (_where, subject) => {
        const visible = budgetsVisibleCondition(
          subject.userId,
          subject.grantScope("projects.view"),
          subject.grantScope("tasks.view"),
        );
        return sql`select ${timeBudget.id}::text from ${timeBudget}${visible ? sql` where ${visible}` : sql``}`;
      },
    },
    project_time_setting: {
      action: "view",
      recordIds: (_where, subject) => {
        const visible = projectIdVisible(
          projectTimeSetting.projectId,
          subject.userId,
          subject.grantScope("projects.view"),
        );
        return sql`select ${projectTimeSetting.projectId}::text from ${projectTimeSetting}${visible ? sql` where ${visible}` : sql``}`;
      },
    },
  },
  // Read-time privacy of timesheet audit payloads, for every reader and for
  // entries written before a rule existed:
  // - note, override reason and void reason text are never returned (they
  //   are never written either; only change markers are);
  // - project, task, client and linked entry ids only for readers who can
  //   see that record.
  auditRedaction: {
    time_entry: {
      omit: ["description", "overrideReason", "voidReason"],
      references: {
        projectId: "project",
        clientId: "client",
        taskId: "task",
        fromTaskId: "task",
        replacedByEntryId: "time_entry",
        replacesEntryId: "time_entry",
      },
    },
    time_budget: {
      references: { projectId: "project", taskId: "task" },
    },
    project_time_setting: {
      references: { projectId: "project" },
    },
  },
});
