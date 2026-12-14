import { afterEach, describe, expect, it } from "vitest";
import { requireTestDatabaseUrl } from "./test-database";

const saved = { ...process.env };
afterEach(() => {
  process.env = { ...saved };
});

describe("test database safety", () => {
  it.each([
    ["dev database", "postgresql://u:p@127.0.0.1:5433/chronexa"],
    ["similar name", "postgresql://u:p@127.0.0.1:5433/chronexa_test_old"],
    ["remote host", "postgresql://u:p@db.example.com:5432/chronexa_test"],
    ["not a URL", "chronexa_test"],
  ])("refuses %s", (_n, url) => {
    process.env.DATABASE_URL_TEST = url;
    expect(() => requireTestDatabaseUrl()).toThrow(/Refusing|valid URL/);
  });

  it("refuses when unset", () => {
    delete process.env.DATABASE_URL_TEST;
    expect(() => requireTestDatabaseUrl()).toThrow(/not set/);
  });

  it("refuses NODE_ENV=production", () => {
    process.env.DATABASE_URL_TEST =
      "postgresql://u:p@127.0.0.1:5433/chronexa_test";
    (process.env as Record<string, string>).NODE_ENV = "production";
    expect(() => requireTestDatabaseUrl()).toThrow(/production/);
  });

  it("refuses when DATABASE_URL points at the same database", () => {
    process.env.DATABASE_URL_TEST =
      "postgresql://u:p@127.0.0.1:5433/chronexa_test";
    process.env.DATABASE_URL = "postgresql://u:p@127.0.0.1:5433/chronexa_test";
    expect(() => requireTestDatabaseUrl()).toThrow(/equals DATABASE_URL/);
  });

  it("accepts a local chronexa_test database", () => {
    process.env.DATABASE_URL_TEST =
      "postgresql://u:p@127.0.0.1:5433/chronexa_test";
    process.env.DATABASE_URL = "postgresql://u:p@127.0.0.1:5433/chronexa";
    expect(requireTestDatabaseUrl()).toContain("/chronexa_test");
  });
});
