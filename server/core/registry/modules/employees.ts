import { eq } from "drizzle-orm";
import { employee } from "../../../modules/access/schema";
import { defineModule } from "../registry";

// Employee management. "Own" = the employee's own record. No existing role
// receives the new actions automatically (Super Admin holds everything);
// grant them in Administration → Roles. The key `assign_role` predates this
// module and is kept so stored grants stay valid.
export const employeesModule = defineModule({
  key: "employees",
  label: "Employees",
  description:
    "Employee directory, profiles, invitations, roles and account status.",
  core: true,
  defaultEnabled: true,
  actions: {
    view: { label: "View", scopes: ["own", "all"] },
    create: {
      label: "Create",
      description:
        "Create employee accounts. Every new employee is sent an invitation.",
      requires: ["view", "invite"],
    },
    update: {
      label: "Edit profile",
      description: "Edit name, pending email and professional details.",
      requires: ["view"],
    },
    assign_role: {
      label: "Assign role",
      description: "Change an employee's role.",
      requires: ["view"],
    },
    invite: {
      label: "Invite",
      description: "Send, resend and cancel account invitations.",
      requires: ["view"],
    },
    deactivate: {
      label: "Deactivate",
      description: "Remove an employee's access and sign them out everywhere.",
      requires: ["view"],
    },
    activate: {
      label: "Activate",
      description: "Restore access for a deactivated employee.",
      requires: ["view"],
    },
    view_activity: {
      label: "View activity",
      description: "See the history of changes made to an employee record.",
      scopes: ["own", "all"],
      requires: ["view"],
    },
  },
  scope: {
    own: (subject) => eq(employee.userId, subject.userId),
  },
  entityTypes: ["employee"],
});
