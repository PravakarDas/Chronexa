// Input validation for task statuses, milestones, tasks and task
// assignments. Shapes only; authorization, scope and business rules live in
// the services (and the database). Empty optional fields become null.
//
// Updates are partial: a property that is absent from the input (or
// undefined) is left unchanged (presentKeys()).
import { z } from "zod";
import { optionalDateSchema } from "@/lib/validation/common";
import {
  CLIENT_NOTES_MAX,
  PRIORITIES,
  STATUS_CATEGORIES,
} from "../projects/constants";
import {
  VISIBILITIES,
  createStatusSchema,
  nullableMultiline,
  optionalMultiline,
  reorderStatusesSchema,
  statusRefSchema,
  updateStatusSchema,
} from "../projects/validation";
import {
  BULK_TASK_LIMIT,
  COMMENT_BODY_MAX,
  MILESTONE_DESCRIPTION_MAX,
  MILESTONE_STATUSES,
  TASK_DESCRIPTION_MAX,
} from "./constants";

export { presentKeys } from "../clients/validation";

const uuid = z.string().uuid();
const version = z.number().int().min(1);

// Names: no control characters or angle brackets (as for projects).
const NAME_RE = /^[^\p{C}<>]+$/u;

const optionalId = z
  .union([uuid, z.literal(""), z.null()])
  .optional()
  .transform((v) => (v ? v : null));

const visibilitySchema = z.enum(VISIBILITIES, {
  message: "Choose a visibility.",
});

// ---------------------------------------------------------------- statuses

// Task statuses have exactly the shape and rules of project statuses (same
// categories, colours and label rules; the database checks agree).
export const createTaskStatusSchema = createStatusSchema;
export const updateTaskStatusSchema = updateStatusSchema;
export const taskStatusRefSchema = statusRefSchema;
export const reorderTaskStatusesSchema = reorderStatusesSchema;

// ---------------------------------------------------------------- milestones

export const milestoneNameSchema = z
  .string()
  .trim()
  .min(1, "Enter the milestone name.")
  .max(200, "Name must be at most 200 characters.")
  .regex(NAME_RE, "Name contains characters that are not allowed.");

export const milestoneFieldShape = {
  name: milestoneNameSchema,
  description: optionalMultiline(MILESTONE_DESCRIPTION_MAX, "Description"),
  dueDate: optionalDateSchema,
  visibility: visibilitySchema,
};
export type MilestoneField = keyof typeof milestoneFieldShape;
export const MILESTONE_FIELDS = [
  "name",
  "description",
  "dueDate",
  "visibility",
] as const satisfies readonly MilestoneField[];

export const createMilestoneSchema = z.object({
  projectId: uuid,
  name: milestoneFieldShape.name,
  description: milestoneFieldShape.description,
  dueDate: milestoneFieldShape.dueDate,
  visibility: visibilitySchema.optional().default("internal"),
});

export const updateMilestoneSchema = z.object({
  milestoneId: uuid,
  expectedVersion: version,
  name: milestoneFieldShape.name.optional(),
  description: milestoneFieldShape.description,
  dueDate: milestoneFieldShape.dueDate,
  visibility: visibilitySchema.optional(),
});

/**
 * Completing, cancelling or reopening a milestone. When open tasks are still
 * linked, completing or cancelling needs the user's confirmation of their
 * number (confirmedOpenTasks); the tasks stay linked either way.
 */
export const changeMilestoneStatusSchema = z.object({
  milestoneId: uuid,
  expectedVersion: version,
  status: z.enum(MILESTONE_STATUSES, { message: "Choose a status." }),
  confirmedOpenTasks: z.number().int().min(0).max(1_000_000).optional(),
});

export const reorderMilestonesSchema = z.object({
  projectId: uuid,
  orderedIds: z.array(uuid).min(1).max(500),
});

/** Client visibility of one milestone or task (nothing else changes). */
export const setMilestoneVisibilitySchema = z.object({
  milestoneId: uuid,
  expectedVersion: version,
  visibility: visibilitySchema,
});
export const setTaskVisibilitySchema = z.object({
  taskId: uuid,
  expectedVersion: version,
  visibility: visibilitySchema,
});

/** Client notes of one task (nothing else changes). Empty clears them. */
export const setTaskClientNotesSchema = z.object({
  taskId: uuid,
  expectedVersion: version,
  // Required: a call without the field must not clear the notes.
  clientNotes: nullableMultiline(CLIENT_NOTES_MAX, "Client notes"),
});

export const milestoneIdSchema = uuid;
export const projectIdSchema = uuid;

// ---------------------------------------------------------------- tasks

export const taskNameSchema = z
  .string()
  .trim()
  .min(1, "Enter the task name.")
  .max(200, "Name must be at most 200 characters.")
  .regex(NAME_RE, "Name contains characters that are not allowed.");

const datesInOrder = (d: {
  startDate?: string | null;
  dueDate?: string | null;
}) => !d.startDate || !d.dueDate || d.dueDate >= d.startDate;
const DATES_MESSAGE = {
  message: "The due date cannot be before the start date.",
  path: ["dueDate"],
};

/** Task properties a form may send (in form order). */
export const taskFieldShape = {
  name: taskNameSchema,
  description: optionalMultiline(TASK_DESCRIPTION_MAX, "Description"),
  clientNotes: optionalMultiline(CLIENT_NOTES_MAX, "Client notes"),
  parentTaskId: optionalId,
  milestoneId: optionalId,
  ownerUserId: optionalId,
  priority: z.enum(PRIORITIES, { message: "Choose a priority." }),
  startDate: optionalDateSchema,
  dueDate: optionalDateSchema,
  visibility: visibilitySchema,
};
export type TaskField = keyof typeof taskFieldShape;
export const TASK_FIELDS = [
  "name",
  "description",
  "clientNotes",
  "parentTaskId",
  "milestoneId",
  "ownerUserId",
  "priority",
  "startDate",
  "dueDate",
  "visibility",
] as const satisfies readonly TaskField[];

export const createTaskSchema = z
  .object({
    projectId: uuid,
    name: taskFieldShape.name,
    description: taskFieldShape.description,
    /** Anything but empty needs tasks.manage_client_notes. */
    clientNotes: taskFieldShape.clientNotes,
    parentTaskId: taskFieldShape.parentTaskId,
    milestoneId: taskFieldShape.milestoneId,
    /** Empty: the creator. Anyone else needs tasks.view at All. */
    ownerUserId: taskFieldShape.ownerUserId,
    priority: taskFieldShape.priority.optional().default("medium"),
    startDate: taskFieldShape.startDate,
    dueDate: taskFieldShape.dueDate,
    visibility: visibilitySchema.optional().default("internal"),
  })
  .refine(datesInOrder, DATES_MESSAGE);

export const updateTaskSchema = z.object({
  taskId: uuid,
  expectedVersion: version,
  name: taskFieldShape.name.optional(),
  description: taskFieldShape.description,
  clientNotes: taskFieldShape.clientNotes,
  parentTaskId: taskFieldShape.parentTaskId,
  milestoneId: taskFieldShape.milestoneId,
  ownerUserId: taskFieldShape.ownerUserId,
  priority: taskFieldShape.priority.optional(),
  startDate: taskFieldShape.startDate,
  dueDate: taskFieldShape.dueDate,
  visibility: visibilitySchema.optional(),
});

export const taskIdSchema = uuid;

// ---------------------------------------------------------------- lists

export const TASK_ARCHIVE_FILTERS = ["current", "archived", "all"] as const;
export const TASK_DUE_FILTERS = ["overdue", "soon", "none"] as const;
export const TASK_LEVEL_FILTERS = ["all", "top"] as const;
export const TASK_SORTS = [
  "updatedAt",
  "createdAt",
  "code",
  "name",
  "dueDate",
  "priority",
  "status",
] as const;
export type TaskSort = (typeof TASK_SORTS)[number];

export const listTasksSchema = z.object({
  search: z.string().trim().max(100).optional(),
  /** Tasks of archived projects are hidden unless asked for. */
  archive: z.enum(TASK_ARCHIVE_FILTERS).optional().default("current"),
  projectId: uuid.optional(),
  statusId: uuid.optional(),
  category: z.enum(STATUS_CATEGORIES).optional(),
  priority: z.enum(PRIORITIES).optional(),
  ownerUserId: uuid.optional(),
  assigneeUserId: uuid.optional(),
  milestoneId: uuid.optional(),
  /** Direct subtasks of one task. */
  parentTaskId: uuid.optional(),
  level: z.enum(TASK_LEVEL_FILTERS).optional().default("all"),
  due: z.enum(TASK_DUE_FILTERS).optional(),
  /** My tasks: tasks I own or am currently assigned to (inside my scope). */
  mine: z.boolean().optional().default(false),
  sort: z.enum(TASK_SORTS).optional().default("updatedAt"),
  dir: z.enum(["asc", "desc"]).optional().default("desc"),
  page: z.number().int().min(1).max(10_000).optional().default(1),
});
export type ListTasksInput = z.input<typeof listTasksSchema>;

// ---------------------------------------------------------------- assignments

export const assignTaskSchema = z.object({
  taskId: uuid,
  userId: uuid,
  /**
   * Also add the employee to the project team when they are not on it
   * (needs projects.manage_assignments as well).
   */
  addToTeam: z.boolean().optional().default(false),
});

export const unassignTaskSchema = z.object({
  taskId: uuid,
  assignmentId: uuid,
});

// ---------------------------------------------------------------- board

/** The Kanban board takes the list filters except paging, sorting and level. */
export const taskBoardSchema = listTasksSchema.omit({
  archive: true,
  sort: true,
  dir: true,
  page: true,
  level: true,
});

// ---------------------------------------------------------------- lifecycle (T8)

export const SUBTASK_CHOICES = ["keep", "cancel"] as const;

export const changeTaskStatusSchema = z.object({
  taskId: uuid,
  expectedVersion: version,
  statusId: uuid,
  /**
   * Cancelling a task with open subtasks: keep them open, or cancel them too
   * (explicit). Without a choice, the service reports the count and changes
   * nothing.
   */
  subtasks: z.enum(SUBTASK_CHOICES).optional(),
  /** The count of open subtasks the user confirmed (cancel only). */
  confirmedOpenSubtasks: z.number().int().min(0).max(100_000).optional(),
});

// ---------------------------------------------------------------- dependencies (T9)

export const addDependencySchema = z.object({
  /** The successor: it cannot be completed while the predecessor is open. */
  taskId: uuid,
  predecessorTaskId: uuid,
});

export const removeDependencySchema = z.object({
  taskId: uuid,
  dependencyId: uuid,
});

export const dependencyOptionsSchema = z.object({
  taskId: uuid,
  search: z.string().trim().max(100).optional(),
});

// ---------------------------------------------------------------- activity (T10)

export const taskActivitySchema = z.object({
  taskId: uuid,
  page: z.number().int().min(1).max(10_000).optional().default(1),
});

export const milestoneActivitySchema = z.object({
  milestoneId: uuid,
  page: z.number().int().min(1).max(10_000).optional().default(1),
});

// ---------------------------------------------------------------- comments (T13)

const commentBody = z
  .string()
  .max(
    COMMENT_BODY_MAX,
    `Comments can be at most ${COMMENT_BODY_MAX} characters.`,
  )
  .refine((v) => v.trim().length > 0, "Write a comment.")
  // Control characters other than line breaks and tabs are refused.
  .refine(
    (v) =>
      ![...v].some((ch) => {
        const c = ch.codePointAt(0) ?? 0;
        return (c < 32 && c !== 9 && c !== 10 && c !== 13) || c === 127;
      }),
    "The comment contains characters that are not allowed.",
  );

export const addCommentSchema = z.object({
  taskId: uuid,
  body: commentBody,
});

export const editCommentSchema = z.object({
  commentId: uuid,
  expectedVersion: version,
  body: commentBody,
});

export const removeCommentSchema = z.object({
  commentId: uuid,
  expectedVersion: version,
});

// ---------------------------------------------------------------- bulk (T14)

/**
 * The selected tasks with the version each one had when the user selected
 * it (optimistic concurrency, checked under lock for every task).
 */
const bulkTasks = z
  .array(z.object({ taskId: uuid, expectedVersion: version }))
  .min(1, "Select at least one task.")
  .max(BULK_TASK_LIMIT, `Select at most ${BULK_TASK_LIMIT} tasks.`)
  .refine(
    (ts) => new Set(ts.map((t) => t.taskId)).size === ts.length,
    "A task is selected twice.",
  );

export const bulkStatusSchema = z.object({
  tasks: bulkTasks,
  statusId: uuid,
});

export const bulkPrioritySchema = z.object({
  tasks: bulkTasks,
  priority: z.enum(PRIORITIES, { message: "Choose a priority." }),
});

export const bulkAssignSchema = z.object({
  tasks: bulkTasks,
  userId: uuid,
});

export const bulkMilestoneSchema = z.object({
  tasks: bulkTasks,
  /** Null or empty removes the milestone link. */
  milestoneId: optionalId,
});
