import { describe, expect, it } from "vitest";
import {
  diff,
  fieldLevel,
  setAction,
  setFieldLevel,
} from "@/features/access/lib/grant-editing";
import { testRegistry } from "@/test/test-registry";

const view = testRegistry.toView();

describe("role editor selection logic", () => {
  it("granting an action adds its prerequisite at a wide-enough scope", () => {
    expect(setAction(view, {}, "things.edit", "assigned")).toEqual({
      "things.edit": "assigned",
      "things.view": "assigned",
    });
    expect(setAction(view, {}, "roles.create", true)).toEqual({
      "roles.create": null,
      "roles.view": null,
    });
  });

  it("widens an existing narrower prerequisite", () => {
    expect(
      setAction(view, { "things.view": "own" }, "things.edit", "all"),
    ).toEqual({
      "things.view": "all",
      "things.edit": "all",
    });
  });

  it("removing a prerequisite removes dependents", () => {
    const g = {
      "things.view": "all",
      "things.edit": "own",
      "things.export": null,
    } as const;
    expect(setAction(view, g, "things.view", false)).toEqual({});
  });

  it("narrowing a prerequisite narrows dependents", () => {
    const g = { "things.view": "all", "things.edit": "all" } as const;
    expect(setAction(view, g, "things.view", "own")).toEqual({
      "things.view": "own",
      "things.edit": "own",
    });
  });

  it("field levels store a single key; edit includes read", () => {
    const r = "things.fields.financials.read";
    const e = "things.fields.financials.edit";
    const g = setFieldLevel({ [r]: null }, r, e, "edit");
    expect(g).toEqual({ [e]: null });
    expect(fieldLevel(g, r, e)).toBe("edit");
    expect(setFieldLevel(g, r, e, "none")).toEqual({});
  });

  it("diff reports added, removed and changed grants", () => {
    expect(diff({ a: null, b: "own" }, { b: "all", c: null })).toEqual({
      added: [{ key: "c", scope: null }],
      removed: [{ key: "a", scope: null }],
      changed: [{ key: "b", from: "own", to: "all" }],
    });
  });
});
