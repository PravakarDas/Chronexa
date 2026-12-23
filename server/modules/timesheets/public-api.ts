// What other modules may use from Timesheets. The dashboard and the
// project and task pages (TS7) read summaries through these functions; the
// future Finance module reads time quantities (minutes only, never money)
// through timeQuantitiesForFinance. Every function checks its own
// timesheets permission and the viewer's scope; nothing here bypasses them.
// The exception is the client portal, which has no employee to check: it gets
// billable sums only (portal-hours.ts).
import "server-only";

export { TIME_DB_MESSAGES } from "./constants";
export { timeGuardError } from "./errors";
export { portalProjectMinutes, portalTaskMinutes } from "./portal-hours";
export {
  type DashboardTime,
  type FinanceTimeRow,
  type ProjectTimeSummary,
  type TaskTimeSummary,
  type TimeTotals,
  billableMinutesForFinance,
  dashboardTimeSummary,
  financeTimeAccess,
  projectTimeSummary,
  taskTimeSummary,
  timeQuantitiesForFinance,
} from "./report-service";
