import { eq } from "drizzle-orm";
import { employee } from "../../../modules/access/schema";
import { defineModule } from "../registry";

// Full employee CRUD is a separate module; this phase registers only what
// role management needs. "Own" = the employee's own record.
export const employeesModule = defineModule({
  key: "employees",
  label: "Employees",
  description: "View employees and assign their role.",
  core: true,
  defaultEnabled: true,
  actions: {
    view: { label: "View", scopes: ["own", "all"] },
    assign_role: {
      label: "Assign role",
      description: "Change an employee's role.",
      requires: ["view"],
    },
  },
  scope: {
    own: (subject) => eq(employee.userId, subject.userId),
  },
  entityTypes: ["employee"],
});
