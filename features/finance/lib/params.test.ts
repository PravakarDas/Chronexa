import { describe, expect, it } from "vitest";
import { notFound, validation } from "@/server/core/authz/errors";
import { attempt, nullIfMissing, readParams } from "./params";

const ID = "0b9f1f2e-6f0a-4d5c-9a1b-2c3d4e5f6a7b";

describe("finance query parameters", () => {
  it("a value that is not valid is absent", () => {
    const q = readParams({
      project: ID,
      client: "1 or 1=1",
      from: "2026-02-28",
      to: "2026-02-30",
      page: "-3",
      kind: "salary",
      many: ["a", "b"],
      empty: "",
    });
    expect(q.id("project")).toBe(ID);
    expect(q.id("client")).toBeUndefined();
    expect(q.date("from")).toBe("2026-02-28");
    expect(q.date("to")).toBeUndefined();
    expect(q.page()).toBe(1);
    expect(q.oneOf("kind", ["payment", "refund"])).toBeUndefined();
    expect(q.text("many")).toBe("a");
    expect(q.text("empty")).toBeUndefined();
  });

  it("only expected refusals become a message; others throw", async () => {
    expect(
      await attempt(() => Promise.reject(validation("Too long."))),
    ).toEqual({ ok: false, message: "Too long." });
    await expect(
      attempt(() => Promise.reject(new Error("boom"))),
    ).rejects.toThrow("boom");
    expect(nullIfMissing(notFound("Gone."))).toBeNull();
    expect(() => nullIfMissing(validation("Bad."))).toThrow("Bad.");
  });
});
