import { describe, expect, it } from "vitest";
import { TAG_WARNINGS } from "@/server/modules/tags/constants";
import { tagStatus } from "@/server/modules/tags/schema";
import {
  TRANSITIONS,
  WARNING_LABELS,
  entryLabel,
  inForceId,
  rateText,
} from "./labels";

describe("tag labels", () => {
  it("every status change and warning has a text", () => {
    for (const s of tagStatus.enumValues)
      expect(TRANSITIONS[s].description, s).toBeTruthy();
    for (const w of Object.values(TAG_WARNINGS))
      expect(WARNING_LABELS[w], w).toBeTruthy();
  });

  it("a missing rate is never zero, a zero rate is never missing", () => {
    expect(rateText(null, true)).toBe("Retired: no default rate");
    expect(rateText(null, false)).toBe("Retired: uses the global default");
    expect(rateText("0.0000", false)).toBe("USD 0.00 (no commission)");
    expect(rateText("0.0100", true)).toBe("USD 0.01");
  });

  it("names both rows of a correction", () => {
    expect(entryLabel("corrected", "reversal")).toContain("reversed");
    expect(entryLabel("corrected", "commission")).toContain("new amount");
  });

  it("the commission in force is the one nothing reverses", () => {
    const first = { id: "a", kind: "commission", reversesId: null };
    const reversal = { id: "b", kind: "reversal", reversesId: "a" };
    const second = { id: "c", kind: "commission", reversesId: null };
    expect(inForceId([first])).toBe("a");
    expect(inForceId([first, reversal, second])).toBe("c");
    expect(inForceId([first, reversal])).toBeNull();
    expect(inForceId([])).toBeNull();
    expect(inForceId(null)).toBeNull();
  });
});
