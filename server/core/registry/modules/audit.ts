import { eq } from "drizzle-orm";
import { auditLog } from "../../audit/schema";
import { defineModule } from "../registry";

// "Own" = entries for actions performed by the signed-in employee.
export const auditModule = defineModule({
  key: "audit",
  label: "Audit log",
  description: "Read and export the audit trail.",
  core: true,
  defaultEnabled: true,
  actions: {
    view: { label: "View", scopes: ["own", "all"] },
    export: { label: "Export", scopes: ["own", "all"], requires: ["view"] },
  },
  scope: {
    own: (subject) => eq(auditLog.actorUserId, subject.userId),
  },
});
