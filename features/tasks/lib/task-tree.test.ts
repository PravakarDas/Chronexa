// Pure Tasks UI helpers (T11): tree building with hidden parents, depth-
// first order, selection limits, the comment edit window and page params.
import { describe, expect, it } from "vitest";
import {
  buildTaskTree,
  dateProblem,
  editMinutesLeft,
  flattenTree,
  isOpenStatus,
  pageParam,
  plural,
  togglePage,
  toggleSelection,
} from "./task-tree";

const row = (id: string, parentTaskId: string | null = null) => ({
  id,
  parentTaskId,
});

describe("task tree", () => {
  it("nests children under visible parents, keeping sibling order", () => {
    const roots = buildTaskTree([
      row("a"),
      row("b", "a"),
      row("c", "a"),
      row("d", "b"),
      row("e"),
    ]);
    expect(roots.map((r) => r.id)).toEqual(["a", "e"]);
    expect(flattenTree(roots).map((n) => [n.id, n.depth])).toEqual([
      ["a", 0],
      ["b", 1],
      ["d", 2],
      ["c", 1],
      ["e", 0],
    ]);
  });

  it("shows a task with a hidden or filtered-out parent at the top level", () => {
    const roots = buildTaskTree([row("child", "hidden-parent"), row("x")]);
    expect(roots.map((r) => r.id)).toEqual(["child", "x"]);
  });

  it("survives a corrupt cycle without looping", () => {
    const flat = flattenTree(
      buildTaskTree([row("a", "b"), row("b", "a"), row("c")]),
    );
    expect(flat.map((n) => n.id)).toEqual(["c"]);
  });
});

describe("selection", () => {
  it("never selects more than the limit", () => {
    let s = new Set<string>();
    s = toggleSelection(s, "a", 2);
    s = toggleSelection(s, "b", 2);
    s = toggleSelection(s, "c", 2);
    expect([...s]).toEqual(["a", "b"]);
    s = toggleSelection(s, "a", 2);
    expect([...s]).toEqual(["b"]);
  });

  it("selects or clears a page", () => {
    const page = ["a", "b", "c"];
    const all = togglePage(new Set(), page, 100);
    expect([...all]).toEqual(page);
    expect([...togglePage(all, page, 100)]).toEqual([]);
    expect(togglePage(new Set(["z"]), page, 2).size).toBe(2);
  });
});

describe("small helpers", () => {
  it("open statuses, plurals, page params and the date rule", () => {
    expect(isOpenStatus("open")).toBe(true);
    expect(isOpenStatus("on_hold")).toBe(true);
    expect(isOpenStatus("completed")).toBe(false);
    expect(plural(1, "task")).toBe("1 task");
    expect(plural(3, "task")).toBe("3 tasks");
    expect(pageParam(undefined)).toBe(1);
    expect(pageParam("abc")).toBe(1);
    expect(pageParam("-4")).toBe(1);
    expect(pageParam("99999")).toBe(10_000);
    expect(dateProblem("2026-12-10", "2026-12-09")).not.toBeNull();
    expect(dateProblem("2026-12-10", "2026-12-10")).toBeNull();
    expect(dateProblem("", "2026-12-01")).toBeNull();
  });

  it("counts down the comment edit window", () => {
    const now = new Date("2026-12-17T10:00:00Z");
    expect(editMinutesLeft("2026-12-17T09:50:00Z", now, 15)).toBe(5);
    expect(editMinutesLeft("2026-12-17T09:45:00Z", now, 15)).toBe(0);
    expect(editMinutesLeft("2026-12-17T09:30:00Z", now, 15)).toBe(0);
  });
});
