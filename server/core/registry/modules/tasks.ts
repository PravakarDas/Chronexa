import { sql } from "drizzle-orm";
import { milestone, task } from "../../../modules/tasks/schema";
import {
  assignedTasks,
  milestonesInVisibleProjects,
  ownTasks,
  tasksInVisibleProjects,
} from "../../../modules/tasks/scope-sql";
import { defineModule } from "../registry";

// Tasks and milestones inside projects (D1). Optional module, enabled by
// default, depends on Projects (and so on Clients): disabling either
// disables Tasks. No existing role receives these permissions; Super Admin
// holds them implicitly. Grant them in Administration → Roles.
//
// Record scope (tasks.view, tasks.view_activity), D2 and C2:
//   own      = tasks the employee owns;
//   assigned = own, plus tasks with a current assignment of the employee,
//              plus every task of projects the employee owns or is
//              currently assigned to;
//   all      = every task;
// and at every scope (All included) only tasks of projects inside the
// employee's projects.view scope (base). Without projects.view, or with
// Projects disabled, no task is visible. Ownership and assignments grant no
// permission: they only widen the records that permissions held at the
// Assigned scope apply to.
//
// Milestones are visible to holders of tasks.view (any scope) inside visible
// projects. Mutating actions have no scope of their own: they apply only to
// tasks (and milestones) the actor can see (out-of-scope = not found).
//
// No field groups: task and milestone records hold no protected fields.
// Description and client note text is never written to the audit log.
export const tasksModule = defineModule({
  key: "tasks",
  label: "Tasks & milestones",
  description:
    "Project tasks and subtasks, their owners, assignees, statuses and dependencies, and project milestones.",
  core: false,
  defaultEnabled: true,
  dependsOn: ["projects"],
  actions: {
    view: { label: "View", scopes: ["own", "assigned", "all"] },
    create: {
      label: "Create",
      description:
        "Create tasks and subtasks in visible, open projects. You become the owner.",
      requires: ["view"],
    },
    update: {
      label: "Edit",
      description:
        "Edit name, description, dates, priority, milestone, parent and visibility. Changing the owner also needs View at the All scope.",
      requires: ["view"],
    },
    assign: {
      label: "Assign",
      description:
        "Add and remove task assignees (the project owner and team members only).",
      requires: ["view"],
    },
    change_status: {
      label: "Change status",
      description: "Move tasks between statuses, complete and reopen them.",
      requires: ["view"],
    },
    cancel: {
      label: "Cancel",
      description:
        "Cancel tasks, including the optional cancellation of their open subtasks.",
      requires: ["change_status"],
    },
    manage_dependencies: {
      label: "Manage dependencies",
      description: "Add and remove task dependencies.",
      requires: ["view"],
    },
    manage_milestones: {
      label: "Manage milestones",
      description:
        "Create, edit, reorder, complete, cancel and reopen project milestones.",
      requires: ["view"],
    },
    manage_visibility: {
      label: "Manage task client visibility",
      description: "Show tasks in the client portal or hide them.",
      requires: ["view"],
    },
    manage_client_notes: {
      label: "Manage client notes",
      description:
        "Write, change and clear the notes clients read on tasks in the client portal. This does not show the task.",
      requires: ["view"],
    },
    manage_milestone_visibility: {
      label: "Manage milestone client visibility",
      description: "Show milestones in the client portal or hide them.",
      requires: ["manage_milestones"],
    },
    manage_statuses: {
      label: "Manage statuses",
      description:
        "Create, rename, recolour, reorder, activate and deactivate task statuses.",
      requires: ["view"],
    },
    comment: {
      label: "Comment",
      description:
        "Add internal comments to visible tasks, and edit or remove your own (edits within 15 minutes of posting). Removing other people's comments needs Edit and View at the All scope.",
      requires: ["view"],
    },
    view_activity: {
      label: "View activity",
      description: "See the history of changes to a task or milestone.",
      scopes: ["own", "assigned", "all"],
      requires: ["view"],
    },
  },
  scope: {
    own: (subject) => ownTasks(subject.userId),
    assigned: (subject) => assignedTasks(subject.userId),
    // Every scope, All included: the task's project must be visible.
    base: (subject) =>
      tasksInVisibleProjects(
        subject.userId,
        subject.grantScope("projects.view"),
      ),
  },
  entityTypes: ["task", "milestone", "task_status"],
  // Global audit log and CSV: task entries only for tasks inside the
  // viewer's tasks.view scope (project scope included); milestone entries
  // only for holders of tasks.view, for milestones of visible projects.
  // task_status entries (administration) need audit.view only.
  auditRecordScope: {
    task: {
      action: "view",
      recordIds: (where) =>
        sql`select ${task.id}::text from ${task}${where ? sql` where ${where}` : sql``}`,
    },
    milestone: {
      action: "view",
      recordIds: (_where, subject) => {
        const visible = milestonesInVisibleProjects(
          subject.userId,
          subject.grantScope("projects.view"),
        );
        return sql`select ${milestone.id}::text from ${milestone}${visible ? sql` where ${visible}` : sql``}`;
      },
    },
  },
  // Read-time privacy of task and milestone audit payloads, for every
  // reader and for entries written before a rule existed:
  // - the project id is returned only to readers who can see that project
  //   (projects.view scope);
  // - a client id, should one ever be recorded, only to readers who can see
  //   that client;
  // - parent, predecessor and successor task ids and milestone ids only to
  //   readers who can see that task or milestone;
  // - description and client note text is never returned (it is never written either).
  auditRedaction: {
    task: {
      // Comment text (T13) is never written either; "body" is dropped in
      // case an entry ever carried it.
      omit: ["description", "clientNotes", "body"],
      references: {
        projectId: "project",
        clientId: "client",
        // Other tasks (parent, dependencies) and milestones: kept only for
        // readers who can see them.
        parentTaskId: "task",
        predecessorTaskId: "task",
        successorTaskId: "task",
        milestoneId: "milestone",
      },
    },
    milestone: {
      omit: ["description"],
      references: { projectId: "project", clientId: "client" },
    },
  },
});
