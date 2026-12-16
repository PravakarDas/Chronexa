// Project constants. Pure data: safe to import from client components.
import type {
  ProjectPricingModel,
  ProjectPriority,
  ProjectStatusCategory,
  RecordVisibility,
} from "./schema";

export const STATUS_CATEGORIES = [
  "open",
  "on_hold",
  "completed",
  "cancelled",
] as const satisfies readonly ProjectStatusCategory[];

export const STATUS_CATEGORY_LABELS: Record<ProjectStatusCategory, string> = {
  open: "Open",
  on_hold: "On hold",
  completed: "Completed",
  cancelled: "Cancelled",
};

/** Categories of unfinished projects (block client archiving). */
export const OPEN_CATEGORIES: readonly ProjectStatusCategory[] = [
  "open",
  "on_hold",
];
/** Categories of finished projects (may be archived; reopening needed). */
export const CLOSED_CATEGORIES: readonly ProjectStatusCategory[] = [
  "completed",
  "cancelled",
];

export function isOpenCategory(c: ProjectStatusCategory): boolean {
  return OPEN_CATEGORIES.includes(c);
}

export function isClosedCategory(c: ProjectStatusCategory): boolean {
  return CLOSED_CATEGORIES.includes(c);
}

export const STATUS_COLORS = [
  "gray",
  "blue",
  "teal",
  "green",
  "amber",
  "orange",
  "red",
  "purple",
] as const;
export type StatusColor = (typeof STATUS_COLORS)[number];

/**
 * Default statuses, seeded by migration 0007 (and by the test reset from
 * this list). A test checks that the migration and this list agree.
 */
export const DEFAULT_PROJECT_STATUSES: readonly {
  label: string;
  category: ProjectStatusCategory;
  color: StatusColor;
  sortOrder: number;
  isDefault: boolean;
}[] = [
  {
    label: "Not Started",
    category: "open",
    color: "gray",
    sortOrder: 10,
    isDefault: true,
  },
  {
    label: "In Progress",
    category: "open",
    color: "blue",
    sortOrder: 20,
    isDefault: false,
  },
  {
    label: "Under Review",
    category: "open",
    color: "purple",
    sortOrder: 30,
    isDefault: false,
  },
  {
    label: "On Hold",
    category: "on_hold",
    color: "amber",
    sortOrder: 40,
    isDefault: false,
  },
  {
    label: "Completed",
    category: "completed",
    color: "green",
    sortOrder: 50,
    isDefault: false,
  },
  {
    label: "Cancelled",
    category: "cancelled",
    color: "red",
    sortOrder: 60,
    isDefault: false,
  },
];

export const PRIORITIES = [
  "low",
  "medium",
  "high",
  "urgent",
] as const satisfies readonly ProjectPriority[];
export const PRIORITY_LABELS: Record<ProjectPriority, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  urgent: "Urgent",
};
/** Sort weight: higher is more urgent. */
export const PRIORITY_RANK: Record<ProjectPriority, number> = {
  low: 1,
  medium: 2,
  high: 3,
  urgent: 4,
};

export const PRICING_MODELS = [
  "fixed",
  "hourly",
  "task_based",
  "monthly",
  "free",
  "internal",
  "non_billable",
] as const satisfies readonly ProjectPricingModel[];

/** Which amount a pricing model takes ("none": neither amount). */
export const PRICING_MODEL_RULES: Record<
  ProjectPricingModel,
  { label: string; amount: "agreed" | "hourly" | "none"; help: string }
> = {
  fixed: {
    label: "Fixed price",
    amount: "agreed",
    help: "Agreed amount for the whole project.",
  },
  hourly: {
    label: "Hourly",
    amount: "hourly",
    help: "Agreed hourly rate.",
  },
  task_based: {
    label: "Task-based",
    amount: "none",
    help: "Priced per task (when Tasks are available).",
  },
  monthly: {
    label: "Monthly",
    amount: "agreed",
    help: "Agreed monthly amount.",
  },
  free: { label: "Free", amount: "none", help: "Client work at no charge." },
  internal: {
    label: "Internal",
    amount: "none",
    help: "Internal company work.",
  },
  non_billable: {
    label: "Non-billable",
    amount: "none",
    help: "Work not charged to a client.",
  },
};

export const VISIBILITY_LABELS: Record<RecordVisibility, string> = {
  internal: "Internal",
  client_visible: "Client-visible",
};

export const DESCRIPTION_MAX = 20_000;
export const CLIENT_NOTES_MAX = 10_000;
export const INTERNAL_NOTES_MAX = 10_000;
export const CANCELLATION_REASON_MAX = 1_000;

/** What a duplicate may copy. Nothing is copied unless selected. */
export const DUPLICATE_COPY_OPTIONS = [
  "description",
  "clientNotes",
  "internalNotes",
  "links",
  "pricing",
  "assignments",
  "zohoApplications",
] as const;
export type DuplicateCopyOption = (typeof DUPLICATE_COPY_OPTIONS)[number];

/** Options that carry client-specific content (blocked across clients by default). */
export const CLIENT_SPECIFIC_COPY_OPTIONS: readonly DuplicateCopyOption[] = [
  "description",
  "clientNotes",
  "internalNotes",
  "links",
];
