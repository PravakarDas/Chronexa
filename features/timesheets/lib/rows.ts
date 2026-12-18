// Serialization of time entry rows for Client Components (plain module:
// Server Components call toEntryRowData). Only what the service already
// returned for this viewer is copied; restricted references stay null.
import type { TimeEntryRow } from "@/server/modules/timesheets/entry-service";
import { refLabel } from "./labels";

export interface EntryRowData {
  id: string;
  workDate: string;
  mode: "duration" | "sessions";
  employeeName: string;
  employeeActive: boolean;
  /** null: "Restricted project". */
  projectLabel: string | null;
  clientLabel: string | null;
  /** null with taskRestricted false: project-level time. */
  taskLabel: string | null;
  taskRestricted: boolean;
  durationMinutes: number;
  overridden: boolean;
  /** Present only with billing Read. */
  billableMinutes?: number;
  voided: boolean;
}

export function toEntryRowData(r: TimeEntryRow): EntryRowData {
  return {
    id: r.id,
    workDate: r.workDate,
    mode: r.mode,
    employeeName: r.employee.name,
    employeeActive: r.employee.active,
    projectLabel: r.project ? refLabel(r.project) : null,
    clientLabel: r.client ? refLabel(r.client) : null,
    taskLabel: r.task ? refLabel(r.task) : null,
    taskRestricted: r.taskRestricted,
    durationMinutes: r.durationMinutes,
    overridden: r.overrideMinutes !== null,
    ...(r.billableMinutes !== undefined
      ? { billableMinutes: r.billableMinutes }
      : {}),
    voided: r.voided,
  };
}
