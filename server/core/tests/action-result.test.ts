// Unexpected errors of Server Actions: a generic answer, and no values of the
// failed query in the server log.
import { sql } from "drizzle-orm";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("@/server/core/authz/current-actor", () => ({ getActor: vi.fn() }));

import { db } from "@/db";
import { runAction } from "@/server/core/action-result";
import type { Actor } from "@/server/core/authz/actor";
import { getActor } from "@/server/core/authz/current-actor";

afterEach(() => vi.restoreAllMocks());

it("logs the database's message without the query's values", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(getActor).mockResolvedValue({} as Actor);
  const email = "private-person@client.test";
  const result = await runAction(() =>
    db.execute(sql`select ${email}::text from table_that_does_not_exist`),
  );
  expect(result).toEqual({
    ok: false,
    code: "INTERNAL",
    message: "Something went wrong. Please try again.",
  });
  const logged = JSON.stringify(log.mock.calls);
  expect(logged).toContain("table_that_does_not_exist");
  expect(logged).not.toContain(email);
});
