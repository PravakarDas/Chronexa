import { describe, expect, it } from "vitest";
import { taskReadOnlyReason } from "./read-only";

describe("taskReadOnlyReason", () => {
  it("explains archived and closed projects, otherwise null", () => {
    expect(
      taskReadOnlyReason({ project: { archived: true, closed: true } }),
    ).toMatch(/archived/);
    expect(
      taskReadOnlyReason({ project: { archived: false, closed: true } }),
    ).toMatch(/completed or cancelled/);
    expect(
      taskReadOnlyReason({ project: { archived: false, closed: false } }),
    ).toBeNull();
  });
});
