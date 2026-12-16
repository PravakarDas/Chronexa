// Input shapes for the project lifecycle (no database). Regression for the
// completion-date pipeline: required in completionDateSchema, optional in
// changeStatusSchema, both built on the shared optionalDateSchema.
import { describe, expect, it } from "vitest";
import {
  changeStatusSchema,
  completionDateSchema,
} from "@/server/modules/projects/validation";

const ids = {
  projectId: "00000000-0000-4000-8000-000000000001",
  statusId: "00000000-0000-4000-8000-000000000002",
  expectedVersion: 1,
};

describe("completionDateSchema", () => {
  it("accepts a valid calendar date and trims it", () => {
    const r = completionDateSchema.safeParse({
      ...ids,
      completionDate: " 2024-02-29 ",
    });
    expect(r.success).toBe(true);
    // The output type is string (not string | null).
    if (r.success) expect(r.data.completionDate.length).toBe(10);
    expect(r.data?.completionDate).toBe("2024-02-29");
  });

  it.each([undefined, null, "", "   "])(
    "requires a date (%j)",
    (completionDate) => {
      const r = completionDateSchema.safeParse({ ...ids, completionDate });
      expect(r.success).toBe(false);
      expect(r.error?.issues).toEqual([
        expect.objectContaining({
          path: ["completionDate"],
          message: "Enter the completion date.",
        }),
      ]);
    },
  );

  it.each([
    "2023-02-29",
    "2024-13-01",
    "2024-1-1",
    "01/03/2024",
    "1949-12-31",
    "2101-01-01",
    "x",
  ])("refuses invalid dates (%s)", (completionDate) => {
    const r = completionDateSchema.safeParse({ ...ids, completionDate });
    expect(r.success).toBe(false);
    expect(r.error?.issues[0]).toMatchObject({
      path: ["completionDate"],
      message: "Enter a valid date (YYYY-MM-DD).",
    });
  });

  it("refuses non-string input", () => {
    expect(
      completionDateSchema.safeParse({ ...ids, completionDate: 20240229 })
        .success,
    ).toBe(false);
  });
});

describe("changeStatusSchema completionDate", () => {
  it.each([undefined, null, "", "  "])(
    "is optional: %j becomes null (today is applied by the service)",
    (completionDate) => {
      const r = changeStatusSchema.safeParse({ ...ids, completionDate });
      expect(r.success).toBe(true);
      expect(r.data?.completionDate).toBeNull();
    },
  );

  it("keeps a valid date and refuses an invalid one", () => {
    expect(
      changeStatusSchema.safeParse({ ...ids, completionDate: "2024-02-29" })
        .data?.completionDate,
    ).toBe("2024-02-29");
    expect(
      changeStatusSchema.safeParse({ ...ids, completionDate: "2024-02-30" })
        .success,
    ).toBe(false);
  });
});
