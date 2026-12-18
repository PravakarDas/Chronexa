// Timesheets constants. Pure data: safe to import from client components.

/** Maximum actual minutes of one entry (24 hours). */
export const MAX_ENTRY_MINUTES = 1440;

/** Maximum sessions in one entry. */
export const MAX_SESSIONS_PER_ENTRY = 20;

/** Planned values: at most 100,000 hours, in minutes (database check). */
export const MAX_PLANNED_MINUTES = 6_000_000;

export const ENTRY_DESCRIPTION_MAX = 2000;
export const REASON_MAX = 500;

/** Entries per page in lists. */
export const TIME_ENTRY_PAGE_SIZE = 50;

/** Rows per page of a searchable picker (projects, tasks, employees, clients). */
export const PICKER_PAGE_SIZE = 20;

/** Longest search text of a picker. */
export const PICKER_SEARCH_MAX = 100;

/** Entries per page of the activity history. */
export const TIME_ACTIVITY_PAGE_SIZE = 25;

/** Longest date range of one list or report request (days, inclusive). */
export const MAX_REPORT_RANGE_DAYS = 366;

/** Rows per page of the Finance read interface. */
export const FINANCE_PAGE_SIZE = 500;

/**
 * A day whose recorded time for one employee exceeds this is flagged (a
 * warning only: overlapping work in several projects is allowed).
 */
export const DAILY_WARNING_MINUTES = 1440;

/** The default billing classification when a project has no setting. */
export const DEFAULT_BILLABLE = true;

/**
 * Warning codes returned with entry writes and by entryWarnings(). They
 * carry no names, ids or counts of records the viewer cannot see.
 */
export const ENTRY_WARNINGS = {
  /** A visible, not voided entry of the same employee, project, task, date and minutes exists. */
  duplicate: "duplicate",
  /** A session overlaps a session of another visible entry of the employee. */
  overlap: "overlap",
  /** The employee's visible time on that date exceeds 24 hours. */
  dailyOver24h: "daily_over_24h",
  /** The work date is after the project's completion or cancellation date. */
  afterProjectClosed: "after_project_closed",
  /** The task is completed or cancelled. */
  taskClosed: "task_closed",
} as const;
export type EntryWarning = (typeof ENTRY_WARNINGS)[keyof typeof ENTRY_WARNINGS];

export const ENTRY_WARNING_LABELS: Readonly<Record<EntryWarning, string>> = {
  duplicate:
    "A matching entry (same employee, project, task, date and duration) already exists.",
  overlap: "A session overlaps another entry of this employee.",
  daily_over_24h:
    "This employee's recorded time on this date exceeds 24 hours.",
  after_project_closed:
    "The work date is after the project was completed or cancelled.",
  task_closed: "The task is completed or cancelled.",
};

/**
 * Exact messages raised by the migration 0013 guards (custom SQL appended
 * after `pnpm db:generate --name timesheets`). errors.ts translates them; a
 * test checks that the migration raises every one.
 */
export const TIME_DB_MESSAGES = {
  noDelete: "Time records cannot be deleted",
  noTruncate: "Time records cannot be truncated",
  isolation: "Time entries can only be changed in a READ COMMITTED transaction",
  archivedClient: "Time records of an archived client are read-only",
  archivedProject: "Time records of an archived project are read-only",
  identity:
    "The employee, project and creation details of a time record never change",
  version: "A time record's version must increase by exactly one",
  voided: "A voided time entry cannot be changed",
  voidOnly: "Voiding a time entry cannot change anything else",
  inactiveEmployee: "Time can only be recorded for an active employee",
  notEligible:
    "The employee is not eligible to record time in this project on that date",
  futureDate: "Time cannot be recorded for a future date",
  sessionImmutable: "Work sessions cannot be changed, only superseded once",
  sessionVoided: "Sessions of a voided time entry cannot change",
  sessionDate: "A work session must start on its entry's work date",
  sessionFuture: "A work session cannot end in the future",
  sessionOverlap: "Work sessions of one time entry cannot overlap",
  sessionSum:
    "A time entry's session total does not match its current sessions",
  sessionMode: "A time entry's sessions do not match its mode",
  sessionWithEntry: "Work sessions change only together with their time entry",
  replacement:
    "A moved time entry must be replaced by a new entry of the same employee, date and duration in another project",
} as const;
