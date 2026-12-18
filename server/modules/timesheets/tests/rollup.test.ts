// Roll-up rules (rollup.ts). Pure. The real tree:
//
//   A (visible)
//   ├── A1 (visible)
//   │   └── A1a (visible)
//   └── A2 (hidden)
//       └── A2a (visible)
//   B (visible, cancelled)
//   └── B1 (visible)
//   C (hidden)
//
// The caller passes only the viewer's tasks, so A2a (hidden parent) is a
// top-level task of the viewer's tree and A2, C are absent.
import { describe, expect, it } from "vitest";
import {
  type ActualTotals,
  type TreeNode,
  projectPlanned,
  rollUpActual,
  rollUpPlanned,
  variance,
} from "@/server/modules/timesheets/rollup";

const node = (
  id: string,
  parentId: string | null,
  cancelled = false,
): TreeNode => ({ id, parentId, cancelled });

const TREE: TreeNode[] = [
  node("A", null),
  node("A1", "A"),
  node("A1a", "A1"),
  node("A2a", "A2"),
  node("B", null, true),
  node("B1", "B"),
];

const t = (d: number, b = d): ActualTotals => ({
  durationMinutes: d,
  billableMinutes: b,
});

describe("rollUpActual", () => {
  const own = new Map<string | null, ActualTotals>([
    [null, t(10, 0)],
    ["A", t(60)],
    ["A1", t(30, 15)],
    ["A1a", t(15)],
    ["A2", t(100)], // hidden task: restricted bucket only
    ["A2a", t(20)],
    ["B", t(5)], // time on a cancelled task still counts
    ["B1", t(7, 0)],
    ["C", t(1000)], // hidden task
  ]);
  const r = rollUpActual(TREE, own);

  it("sums each task's own entries and subtree, without double counting", () => {
    expect(r.tasks.get("A1a")).toEqual({ own: t(15), subtree: t(15) });
    expect(r.tasks.get("A1")).toEqual({ own: t(30, 15), subtree: t(45, 30) });
    expect(r.tasks.get("B")?.subtree).toEqual(t(12, 5));
  });

  it("never follows a hidden task: its visible subtask counts on its own, not in A", () => {
    // A: 60 + A1 subtree 45. A2a (under hidden A2) is not in A's subtree,
    // which would reveal a hidden task between them.
    expect(r.tasks.get("A")?.subtree).toEqual(t(105, 90));
    expect(r.tasks.get("A2a")).toEqual({ own: t(20), subtree: t(20) });
  });

  it("never reports hidden tasks, and puts their entries in one restricted bucket", () => {
    expect(r.tasks.has("A2")).toBe(false);
    expect(r.tasks.has("C")).toBe(false);
    expect(r.restrictedTasks).toEqual(t(1100));
  });

  it("the project total reconciles: project level + visible tasks + restricted", () => {
    expect(r.projectLevel).toEqual(t(10, 0));
    expect(r.total.durationMinutes).toBe(
      10 + 60 + 30 + 15 + 100 + 20 + 5 + 7 + 1000,
    );
    expect(r.total.billableMinutes).toBe(
      0 + 60 + 15 + 15 + 100 + 20 + 5 + 0 + 1000,
    );
  });

  it("counts entries of a task missing from the tree as restricted", () => {
    const x = rollUpActual([node("A", null)], new Map([["Z", t(9)]]));
    expect(x.restrictedTasks).toEqual(t(9));
    expect(x.total).toEqual(t(9));
  });
});

describe("rollUpPlanned", () => {
  it("an explicit value higher up wins", () => {
    const r = rollUpPlanned(
      TREE,
      new Map([
        ["A", 500],
        ["A1", 100],
        ["A1a", 50],
      ]),
    );
    expect(r.tasks.get("A")).toMatchObject({
      minutes: 500,
      source: "own",
      partial: false,
    });
    expect(r.tasks.get("A1")).toMatchObject({ minutes: 100, source: "own" });
  });

  it("an unset task sums its children, marked partial when a child is unset", () => {
    const r = rollUpPlanned(TREE, new Map([["A1a", 50]]));
    expect(r.tasks.get("A1")).toMatchObject({
      minutes: 50,
      source: "children",
      partial: false,
    });
    expect(r.tasks.get("A")).toMatchObject({ minutes: 50, partial: false });
    // Top level: A = 50; A2a and B1 unset → partial.
    expect(r.tasksTotal).toMatchObject({ minutes: 50, partial: true });
  });

  it("nothing set anywhere is null, never 0", () => {
    const r = rollUpPlanned(TREE, new Map());
    expect(r.tasks.get("A1a")).toMatchObject({ minutes: null, source: null });
    expect(r.tasksTotal.minutes).toBeNull();
  });

  it("an explicit 0 is a value", () => {
    const r = rollUpPlanned(TREE, new Map([["A1a", 0]]));
    expect(r.tasks.get("A1")).toMatchObject({ minutes: 0, partial: false });
  });

  it("ignores a cancelled task's own value but passes its open descendants through", () => {
    const r = rollUpPlanned(
      TREE,
      new Map([
        ["B", 999],
        ["B1", 40],
      ]),
    );
    expect(r.tasks.get("B")).toMatchObject({ minutes: 40, source: "children" });
    // A cancelled subtree with nothing set does not make the total partial.
    const empty = rollUpPlanned([node("B", null, true)], new Map([["B", 999]]));
    expect(empty.tasksTotal).toMatchObject({ minutes: null, partial: false });
  });

  it("never uses a hidden task's value, and no result reveals a hidden task", () => {
    const r = rollUpPlanned(
      TREE,
      new Map([
        ["A2", 300],
        ["A2a", 25],
        ["B1", 10],
      ]),
    );
    expect(r.tasks.has("A2")).toBe(false);
    expect(r.tasks.get("A")).toMatchObject({ minutes: null, partial: true });
    expect(r.tasks.get("A2a")).toMatchObject({ minutes: 25, source: "own" });
    expect(r.tasksTotal).toMatchObject({ minutes: 35, partial: true });
    for (const v of [...r.tasks.values(), r.tasksTotal]) {
      expect(Object.keys(v).sort()).toEqual(["minutes", "partial", "source"]);
    }
  });
});

describe("projectPlanned and variance", () => {
  it("the project's own value wins; a mismatch with the tasks total is flagged", () => {
    const tasksTotal = {
      minutes: 110,
      partial: false,
      source: "children" as const,
    };
    const p = projectPlanned(100, tasksTotal);
    expect(p.effective.minutes).toBe(100);
    expect(p.mismatch).toBe(true);
    expect(projectPlanned(110, tasksTotal).mismatch).toBe(false);
    expect(projectPlanned(null, tasksTotal).effective.minutes).toBe(110);
    expect(projectPlanned(null, tasksTotal).mismatch).toBe(false);
  });

  it("variance is null without a plan", () => {
    expect(variance(120, 100)).toBe(20);
    expect(variance(80, 100)).toBe(-20);
    expect(variance(80, null)).toBeNull();
  });
});
