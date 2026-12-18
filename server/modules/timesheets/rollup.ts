// Pure roll-up rules for actual and planned time (TS5). No database, no
// authorization: callers pass only what the viewer may see. Calculated on
// read and never stored (BUSINESS_RULES "Timesheets", D5).
//
// Callers pass only the tasks the viewer can see. The tree is the viewer's
// tree: a task whose parent is hidden is a top-level task here (its parent
// is shown as null too), so no figure follows a link through a hidden task
// and nothing reveals where hidden tasks sit or that they exist.
//
// Actual time (actual, billable, non-billable) is additive: every entry has
// exactly one target (the project, or one task), so
//   task subtree  = its own entries + entries of its visible subtasks;
//   project total = project-level entries + entries of every task.
// Entries on tasks the viewer cannot see count in the project total in one
// "restricted tasks" bucket (the viewer may see those entries, not the
// task) and in no task's subtree, so nothing is counted twice.
// Voided entries are excluded by the caller; time on cancelled tasks counts.
//
// Planned time (proposed, approved, estimated; each separately), "an
// explicit value higher in the hierarchy wins":
//   - a visible, not cancelled task with its own value: that value;
//   - otherwise the sum of its children's results, marked partial when a
//     not cancelled child (or its subtree) has no value;
//   - no value anywhere below: null (unset, never 0).
// A cancelled task contributes no value of its own, but its not cancelled
// descendants still contribute through it (cancelling a parent may leave
// open subtasks, which are still planned work). A cancelled subtree with no
// value is intentionally excluded and does not make the total partial.
// A hidden task's value is never used. Whether the viewer sees every task
// is a property of their scope (reported by the caller), never of the data.
// Project: its own explicit value wins; the tasks total (top-level tasks by
// the same rule) is always reported next to it.

export interface ActualTotals {
  durationMinutes: number;
  billableMinutes: number;
}

export const ZERO: ActualTotals = { durationMinutes: 0, billableMinutes: 0 };

export function addTotals(a: ActualTotals, b: ActualTotals): ActualTotals {
  return {
    durationMinutes: a.durationMinutes + b.durationMinutes,
    billableMinutes: a.billableMinutes + b.billableMinutes,
  };
}

/** A task the viewer can see. */
export interface TreeNode {
  id: string;
  parentId: string | null;
  cancelled: boolean;
}

function childrenOf(
  nodes: readonly TreeNode[],
): Map<string | null, TreeNode[]> {
  const ids = new Set(nodes.map((n) => n.id));
  const map = new Map<string | null, TreeNode[]>();
  for (const n of nodes) {
    // A parent outside the list (hidden) makes the task top-level.
    const key = n.parentId !== null && ids.has(n.parentId) ? n.parentId : null;
    if (!map.has(key)) map.set(key, []);
    map.get(key)!.push(n);
  }
  return map;
}

export interface ActualRollup {
  /** Per task: its own entries and its subtree. */
  tasks: Map<string, { own: ActualTotals; subtree: ActualTotals }>;
  projectLevel: ActualTotals;
  /** Entries on tasks the viewer cannot see. */
  restrictedTasks: ActualTotals;
  /** projectLevel + every task's own + restrictedTasks. */
  total: ActualTotals;
}

/**
 * `own` maps a task id (null = project level) to the totals of the visible
 * entries recorded directly on it; ids not in `nodes` are hidden tasks.
 */
export function rollUpActual(
  nodes: readonly TreeNode[],
  own: ReadonlyMap<string | null, ActualTotals>,
): ActualRollup {
  const kids = childrenOf(nodes);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const tasks = new Map<string, { own: ActualTotals; subtree: ActualTotals }>();
  let restricted = ZERO;
  let visibleOwn = ZERO;
  const visit = (n: TreeNode, depth: number): ActualTotals => {
    const mine = own.get(n.id) ?? ZERO;
    let sub = mine;
    if (depth < 64) {
      for (const c of kids.get(n.id) ?? [])
        sub = addTotals(sub, visit(c, depth + 1));
    }
    tasks.set(n.id, { own: mine, subtree: sub });
    visibleOwn = addTotals(visibleOwn, mine);
    return sub;
  };
  for (const root of kids.get(null) ?? []) visit(root, 0);
  for (const [id, t] of own) {
    if (id !== null && !byId.has(id)) restricted = addTotals(restricted, t);
  }
  const projectLevel = own.get(null) ?? ZERO;
  return {
    tasks,
    projectLevel,
    restrictedTasks: restricted,
    total: addTotals(addTotals(projectLevel, visibleOwn), restricted),
  };
}

export interface PlannedResult {
  /** null = not set anywhere below (never 0 by default). */
  minutes: number | null;
  /** A not cancelled task below has no value. */
  partial: boolean;
  /** Where the value comes from. */
  source: "own" | "children" | null;
}

const UNSET: PlannedResult = { minutes: null, partial: false, source: null };

function combine(
  children: readonly { node: TreeNode; result: PlannedResult }[],
): PlannedResult {
  let minutes: number | null = null;
  let partial = false;
  for (const { node, result } of children) {
    partial ||= result.partial;
    if (result.minutes !== null) {
      minutes = (minutes ?? 0) + result.minutes;
    } else if (!node.cancelled) {
      partial = true;
    }
  }
  return { minutes, partial, source: minutes === null ? null : "children" };
}

/**
 * Planned roll-up of one hour type. `own` holds the explicit values of the
 * tasks (absent = not set). Returns each task's result and the tasks total
 * of the project (the viewer's top-level tasks).
 */
export function rollUpPlanned(
  nodes: readonly TreeNode[],
  own: ReadonlyMap<string, number | null>,
): { tasks: Map<string, PlannedResult>; tasksTotal: PlannedResult } {
  const kids = childrenOf(nodes);
  const tasks = new Map<string, PlannedResult>();
  const visit = (n: TreeNode, depth: number): PlannedResult => {
    const below =
      depth < 64
        ? combine(
            (kids.get(n.id) ?? []).map((c) => ({
              node: c,
              result: visit(c, depth + 1),
            })),
          )
        : UNSET;
    const value = n.cancelled ? null : (own.get(n.id) ?? null);
    const result: PlannedResult =
      value !== null
        ? { minutes: value, partial: false, source: "own" }
        : below;
    tasks.set(n.id, result);
    return result;
  };
  const tasksTotal = combine(
    (kids.get(null) ?? []).map((n) => ({ node: n, result: visit(n, 0) })),
  );
  return { tasks, tasksTotal };
}

export interface ProjectPlanned {
  /** The project's own explicit value. */
  project: number | null;
  tasksTotal: PlannedResult;
  /** The project value when set, otherwise the tasks total. */
  effective: PlannedResult;
  /** Both are set and differ. */
  mismatch: boolean;
}

export function projectPlanned(
  projectValue: number | null,
  tasksTotal: PlannedResult,
): ProjectPlanned {
  return {
    project: projectValue,
    tasksTotal,
    effective:
      projectValue !== null
        ? { minutes: projectValue, partial: false, source: "own" }
        : tasksTotal,
    mismatch:
      projectValue !== null &&
      tasksTotal.minutes !== null &&
      projectValue !== tasksTotal.minutes,
  };
}

/** Actual − planned (null when planned is unset); positive = over plan. */
export function variance(
  actual: number,
  planned: number | null,
): number | null {
  return planned === null ? null : actual - planned;
}
